import https from 'https'
import fs from 'fs'
import path from 'path'
import { dataDir } from '../utils/dirs'
import { getAppConfig } from '../config/app'
import { getProfileConfig, getProfileStr } from '../config/profile'
import {
  mihomoGroups,
  mihomoProxies,
  mihomoProxyProviders,
  mihomoProxyDelay,
  mihomoChangeProxy,
  mihomoCloseAllConnections
} from '../core/mihomoApi'
import { getRuntimeConfig } from '../core/factory'
import { getCoreState } from '../core/status'
import { parseYaml } from '../utils/yaml'
import { mainWindow } from '..'

// Timers
let autoSelectTimer: NodeJS.Timeout | null = null
let watchdogTimer: NodeJS.Timeout | null = null

const SPECIAL_PROXIES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'REJECTDROP',
  'GLOBAL',
  'COMPATIBLE',
  'PASS',
  'DNS'
])

const GROUP_PROXY_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay'])

// Tracks manual user selections per Selector group (groupName -> proxyName)
// so periodic background auto-select never overrides an excluded server chosen manually by the user.
const manuallySelectedProxies = new Map<string, string>()

export function markManualProxySelection(group: string, proxy: string): void {
  if (group && proxy) {
    manuallySelectedProxies.set(group, proxy)
  }
}

export function clearManualProxySelection(group?: string): void {
  if (group) {
    manuallySelectedProxies.delete(group)
  } else {
    manuallySelectedProxies.clear()
  }
}

export function clearManualProxySelectionForServers(servers: string[]): void {
  if (!servers || servers.length === 0) return
  const normalizedTargets = new Set(
    servers
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim().normalize('NFC'))
  )
  if (normalizedTargets.size === 0) return

  for (const [group, proxy] of manuallySelectedProxies.entries()) {
    if (normalizedTargets.has(proxy.trim().normalize('NFC'))) {
      manuallySelectedProxies.delete(group)
    }
  }
}

// --- 1. Server Quality & Reliability Store (In-Memory) ---
export interface ServerMetric {
  name: string
  emaDelay: number
  lastDelay: number
  successCount: number
  failCount: number
  consecutiveWins: number
  reliability: number // 0 to 100%
  lastTested: number
}

const serverMetricsMap = new Map<string, ServerMetric>()

let metricsLoaded = false
let saveMetricsTimer: NodeJS.Timeout | null = null

export function loadServerMetricsFromDisk(): void {
  try {
    const file = path.join(dataDir(), 'server-metrics.json')
    if (fs.existsSync(file)) {
      const data = fs.readFileSync(file, 'utf-8')
      const parsed = JSON.parse(data)
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object' && typeof (v as any).reliability === 'number') {
            serverMetricsMap.set(k, v as ServerMetric)
          }
        }
      }
    }
  } catch {
    // ignore
  } finally {
    metricsLoaded = true
  }
}

export async function persistServerMetricsToDisk(): Promise<void> {
  try {
    const dir = dataDir()
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    const file = path.join(dir, 'server-metrics.json')
    const obj: Record<string, ServerMetric> = {}
    for (const [k, v] of serverMetricsMap.entries()) {
      obj[k] = v
    }
    const tempFile = `${file}.tmp`
    await fs.promises.writeFile(tempFile, JSON.stringify(obj, null, 2), 'utf-8')
    if (process.platform === 'win32' && fs.existsSync(file)) {
      try {
        await fs.promises.unlink(file)
      } catch {
        // ignore
      }
    }
    await fs.promises.rename(tempFile, file)
  } catch {
    // ignore
  }
}

function scheduleSaveMetrics(): void {
  if (saveMetricsTimer) return
  saveMetricsTimer = setTimeout(() => {
    saveMetricsTimer = null
    void persistServerMetricsToDisk()
  }, 1000)
}

export async function getServerMetrics(): Promise<Record<string, ServerMetric>> {
  if (!metricsLoaded) {
    loadServerMetricsFromDisk()
  }
  const result: Record<string, ServerMetric> = {}
  for (const [key, value] of serverMetricsMap.entries()) {
    result[key] = { ...value }
  }
  return result
}

export function updateServerSample(name: string, delay: number): ServerMetric {
  if (!metricsLoaded) {
    loadServerMetricsFromDisk()
  }
  let m = serverMetricsMap.get(name)
  if (!m) {
    m = {
      name,
      emaDelay: delay > 0 ? delay : 500,
      lastDelay: delay,
      successCount: delay > 0 ? 1 : 0,
      failCount: delay === 0 ? 1 : 0,
      consecutiveWins: 0,
      reliability: delay > 0 ? 100 : 40,
      lastTested: Date.now()
    }
  } else {
    m.lastTested = Date.now()
    m.lastDelay = delay
    if (delay > 0) {
      m.successCount++
      // If delay was an extreme spike (> 1800 ms), down-weight its influence on EMA
      const sample = delay > 1800 && m.emaDelay < 300 ? m.emaDelay * 1.5 : delay
      // EMA formula (alpha = 0.35)
      m.emaDelay = Math.round(0.35 * sample + 0.65 * m.emaDelay)
    } else {
      m.failCount++
      // Timeout penalty on EMA
      m.emaDelay = Math.max(m.emaDelay, 500)
    }

    const total = m.successCount + m.failCount
    if (total > 0) {
      const rawPct = (m.successCount / total) * 100
      // Heavy penalty for recent timeouts
      const recentPenalty = m.failCount * 5
      m.reliability = Math.max(10, Math.min(100, Math.round(rawPct - recentPenalty)))
    }
  }

  serverMetricsMap.set(name, m)
  scheduleSaveMetrics()
  return m
}

export function recordBatchServerSamples(samples: Record<string, number>): void {
  if (!metricsLoaded) {
    loadServerMetricsFromDisk()
  }
  for (const [name, delay] of Object.entries(samples)) {
    if (name && typeof delay === 'number') {
      let m = serverMetricsMap.get(name)
      if (!m) {
        m = {
          name,
          emaDelay: delay > 0 ? delay : 500,
          lastDelay: delay,
          successCount: delay > 0 ? 1 : 0,
          failCount: delay === 0 ? 1 : 0,
          consecutiveWins: 0,
          reliability: delay > 0 ? 100 : 40,
          lastTested: Date.now()
        }
      } else {
        m.lastTested = Date.now()
        m.lastDelay = delay
        if (delay > 0) {
          m.successCount++
          const sample = delay > 1800 && m.emaDelay < 300 ? m.emaDelay * 1.5 : delay
          m.emaDelay = Math.round(0.35 * sample + 0.65 * m.emaDelay)
        } else {
          m.failCount++
          m.emaDelay = Math.max(m.emaDelay, 500)
        }
        const total = m.successCount + m.failCount
        if (total > 0) {
          const rawPct = (m.successCount / total) * 100
          const recentPenalty = m.failCount * 5
          m.reliability = Math.max(10, Math.min(100, Math.round(rawPct - recentPenalty)))
        }
      }
      serverMetricsMap.set(name, m)
    }
  }
  scheduleSaveMetrics()
  if (mainWindow && !mainWindow.isDestroyed()) {
    const result: Record<string, ServerMetric> = {}
    for (const [key, value] of serverMetricsMap.entries()) {
      result[key] = { ...value }
    }
    mainWindow.webContents.send('serverMetricsUpdated', result)
  }
}

// Check local direct internet (Baseline check to differentiate home Wi-Fi drops vs server outages)
async function testDirectInternetBaseline(): Promise<boolean> {
  return new Promise((resolve) => {
    const req = https.get(
      'https://www.gstatic.com/generate_204',
      { timeout: 2500, headers: { 'User-Agent': 'UzurNet-Baseline' } },
      (res) => {
        resolve(res.statusCode === 204 || res.statusCode === 200)
      }
    )
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
  })
}

export function createExcludeMatcher(patternStr?: string): (name: string) => boolean {
  if (!patternStr || !patternStr.trim()) return () => false
  const patterns = patternStr
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (patterns.length === 0) return () => false

  const regexes = patterns.map((p) => {
    try {
      return new RegExp(p, 'i')
    } catch {
      return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    }
  })

  return (name: string) => regexes.some((re) => re.test(name))
}

export function createServerExclusionChecker(
  patternStr?: string,
  excludedServers?: string[]
): (name: string) => boolean {
  const patternMatcher = createExcludeMatcher(patternStr)
  const exactSet = new Set<string>()
  const normalizedSet = new Set<string>()

  if (Array.isArray(excludedServers)) {
    for (const item of excludedServers) {
      if (typeof item === 'string') {
        const trimmed = item.trim()
        if (trimmed) {
          exactSet.add(trimmed)
          normalizedSet.add(trimmed.normalize('NFC'))
        }
      }
    }
  }

  if (exactSet.size === 0) {
    return patternMatcher
  }

  return (name: string) => {
    if (!name) return false
    const trimmed = name.trim()
    if (exactSet.has(trimmed) || normalizedSet.has(trimmed.normalize('NFC'))) {
      return true
    }
    return patternMatcher(name)
  }
}

function isSubgroupOrSpecialProxy(
  proxy: ControllerProxiesDetail | ControllerGroupDetail
): boolean {
  if (!proxy || !proxy.name) return true
  if (SPECIAL_PROXIES.has(proxy.name.toUpperCase())) return true
  if ('all' in proxy) return true
  if (proxy.type && GROUP_PROXY_TYPES.has(proxy.type)) return true
  return false
}

function extractGroupCandidates(
  all: (ControllerProxiesDetail | ControllerGroupDetail)[]
): (ControllerProxiesDetail | ControllerGroupDetail)[] {
  const nonSpecial = all.filter(
    (proxy) => proxy && proxy.name && !SPECIAL_PROXIES.has(proxy.name.toUpperCase())
  )
  // Prefer concrete leaf proxy servers over nested URLTest/Fallback/LoadBalance sub-groups
  // so Mihomo internal groups cannot route around user-configured server exclusions.
  const leafServers = nonSpecial.filter((proxy) => !isSubgroupOrSpecialProxy(proxy))
  return leafServers.length > 0 ? leafServers : nonSpecial
}

export async function getSelectableProxyNodes(): Promise<SelectableProxyNode[]> {
  if (!metricsLoaded) {
    loadServerMetricsFromDisk()
  }

  const nodeMap = new Map<
    string,
    {
      name: string
      type: string
      groups: Set<string>
      delay?: number
      serverDescription?: string
    }
  >()

  if (getCoreState().status === 'running') {
    try {
      const [proxiesRes, providersRes, runtime] = await Promise.all([
        mihomoProxies(),
        mihomoProxyProviders().catch(() => ({ providers: {} as Record<string, ControllerProxyProviderDetail> })),
        getRuntimeConfig().catch(() => null)
      ])

      const serverDescMap = new Map<string, string>()
      if (Array.isArray(runtime?.proxies)) {
        for (const p of runtime.proxies as { name?: string; serverDescription?: string }[]) {
          if (p?.name && p.serverDescription) {
            serverDescMap.set(p.name, p.serverDescription)
          }
        }
      }

      const registerNode = (proxy: ControllerProxiesDetail): void => {
        if (!proxy || !proxy.name) return
        if (SPECIAL_PROXIES.has(proxy.name.toUpperCase())) return
        if ('all' in proxy) return
        if (proxy.type && GROUP_PROXY_TYPES.has(proxy.type)) return
        if (SPECIAL_PROXIES.has(String(proxy.type || '').toUpperCase())) return

        const existing = nodeMap.get(proxy.name)
        if (existing) return

        const histDelay =
          Array.isArray(proxy.history) && proxy.history.length > 0
            ? proxy.history[proxy.history.length - 1].delay
            : undefined
        const metricDelay = serverMetricsMap.get(proxy.name)?.lastDelay
        const effectiveDelay = histDelay !== undefined ? histDelay : metricDelay

        nodeMap.set(proxy.name, {
          name: proxy.name,
          type: proxy.type || 'Proxy',
          groups: new Set<string>(),
          delay: effectiveDelay,
          serverDescription: proxy.serverDescription || serverDescMap.get(proxy.name)
        })
      }

      // Preserve order declared in runtime proxies first
      if (Array.isArray(runtime?.proxies)) {
        for (const rawProxy of runtime.proxies as { name?: string }[]) {
          if (rawProxy?.name && proxiesRes?.proxies?.[rawProxy.name]) {
            const detail = proxiesRes.proxies[rawProxy.name]
            if (!('all' in detail)) {
              registerNode(detail)
            }
          }
        }
      }

      for (const detail of Object.values(proxiesRes?.proxies || {})) {
        if (detail && !('all' in detail)) {
          registerNode(detail)
        }
      }

      for (const provider of Object.values(providersRes?.providers || {})) {
        for (const proxy of provider?.proxies || []) {
          registerNode(proxy)
        }
      }

      // Attach Selector group memberships
      for (const detail of Object.values(proxiesRes?.proxies || {})) {
        if (
          detail &&
          'all' in detail &&
          detail.type === 'Selector' &&
          !detail.hidden &&
          detail.name !== 'GLOBAL'
        ) {
          for (const memberName of detail.all || []) {
            const node = nodeMap.get(memberName)
            if (node) {
              node.groups.add(detail.name)
            }
          }
        }
      }

      if (nodeMap.size > 0) {
        return Array.from(nodeMap.values()).map((n) => ({
          name: n.name,
          type: n.type,
          groups: Array.from(n.groups),
          delay: n.delay,
          serverDescription: n.serverDescription
        }))
      }
    } catch {
      // Fall through to profile file parsing on disk
    }
  }

  // Fallback when core is stopped or unreachable: parse active profile YAML from disk
  try {
    const { current } = await getProfileConfig()
    const rawProfile = await getProfileStr(current)
    const parsed = parseYaml<Partial<MihomoConfig>>(rawProfile) || {}

    if (Array.isArray(parsed.proxies)) {
      for (const raw of parsed.proxies as {
        name?: string
        type?: string
        serverDescription?: string
      }[]) {
        if (!raw || !raw.name) continue
        if (SPECIAL_PROXIES.has(raw.name.toUpperCase())) continue
        if (nodeMap.has(raw.name)) continue

        nodeMap.set(raw.name, {
          name: raw.name,
          type: raw.type ? String(raw.type).toUpperCase() : 'PROXY',
          groups: new Set<string>(),
          delay: serverMetricsMap.get(raw.name)?.lastDelay,
          serverDescription: raw.serverDescription
        })
      }
    }

    if (Array.isArray(parsed['proxy-groups'])) {
      for (const group of parsed['proxy-groups'] as {
        name?: string
        type?: string
        proxies?: string[]
        hidden?: boolean
      }[]) {
        if (!group || !group.name || group.name === 'GLOBAL' || group.hidden) continue
        if (group.type && group.type.toLowerCase() !== 'select') continue
        for (const memberName of group.proxies || []) {
          const node = nodeMap.get(memberName)
          if (node) {
            node.groups.add(group.name)
          }
        }
      }
    }
  } catch {
    // ignore
  }

  return Array.from(nodeMap.values()).map((n) => ({
    name: n.name,
    type: n.type,
    groups: Array.from(n.groups),
    delay: n.delay,
    serverDescription: n.serverDescription
  }))
}

interface AutoSelectGroupResult {
  group: string
  switched: boolean
  previous: string
  current: string
  delay: number
  testedCount: number
  excludedCount: number
  reason?:
    | 'switched'
    | 'optimal'
    | 'hysteresis'
    | 'manual_excluded_keep'
    | 'all_excluded'
    | 'all_dead'
}

export interface AutoSelectResult {
  success: boolean
  results: AutoSelectGroupResult[]
  message?: string
}

async function testWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let currentIndex = 0

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (currentIndex < items.length) {
      const idx = currentIndex++
      try {
        results[idx] = await fn(items[idx])
      } catch (e) {
        results[idx] = e as R
      }
    }
  })

  await Promise.all(workers)
  return results
}

// --- 2. Smart Auto-Select Logic with Hysteresis & Scoring ---
export async function runAutoSelect(manual = false): Promise<AutoSelectResult> {
  if (getCoreState().status !== 'running') {
    return { success: false, results: [], message: 'Core is not running' }
  }

  const config = await getAppConfig()
  const {
    autoSelectTolerance = 30,
    autoSelectExcludePatterns = '',
    autoSelectExcludedServers = [],
    autoCloseConnection = true,
    delayTestConcurrency = 25,
    autoSelectNotify = true
  } = config

  const isExcluded = createServerExclusionChecker(
    autoSelectExcludePatterns,
    autoSelectExcludedServers
  )
  const groups = await mihomoGroups()

  const selectorGroups = groups.filter((g) => g.type === 'Selector' && g.all && g.all.length > 0)
  if (selectorGroups.length === 0) {
    return { success: false, results: [], message: 'No selector groups found' }
  }

  const finalResults: AutoSelectGroupResult[] = []

  for (const group of selectorGroups) {
    const currentName = group.now
    const rawCandidates = extractGroupCandidates(group.all)

    const excludedCount = rawCandidates.filter((p) => isExcluded(p.name)).length

    // Respect user's manual selection of an excluded server during background checks
    if (
      !manual &&
      currentName &&
      isExcluded(currentName) &&
      manuallySelectedProxies.get(group.name) === currentName
    ) {
      finalResults.push({
        group: group.name,
        switched: false,
        previous: currentName,
        current: currentName,
        delay: -1,
        testedCount: 0,
        excludedCount,
        reason: 'manual_excluded_keep'
      })
      continue
    }

    const candidates = rawCandidates.filter((p) => !isExcluded(p.name))

    if (candidates.length === 0) {
      if (rawCandidates.length > 0) {
        console.warn(
          `[AutoSelector] Group "${group.name}": all ${rawCandidates.length} candidates are excluded, skipping switch.`
        )
        finalResults.push({
          group: group.name,
          switched: false,
          previous: currentName,
          current: currentName,
          delay: -1,
          testedCount: 0,
          excludedCount,
          reason: 'all_excluded'
        })
      }
      continue
    }

    // Run delay test concurrently
    const delays = await testWithConcurrency(candidates, delayTestConcurrency, async (proxy) => {
      const providerName = 'provider-name' in proxy ? proxy['provider-name'] : undefined
      try {
        const res = await mihomoProxyDelay(proxy.name, undefined, providerName)
        const d = res.delay || 0
        updateServerSample(proxy.name, d)
        return { name: proxy.name, delay: d }
      } catch {
        updateServerSample(proxy.name, 0)
        return { name: proxy.name, delay: 0 }
      }
    })

    // Send updated metrics to UI
    const currentMetrics = await getServerMetrics()
    mainWindow?.webContents.send('serverMetricsUpdated', currentMetrics)

    const working = delays.filter((d) => d && d.delay > 0)

    if (working.length === 0) {
      finalResults.push({
        group: group.name,
        switched: false,
        previous: currentName,
        current: currentName,
        delay: 0,
        testedCount: candidates.length,
        excludedCount,
        reason: 'all_dead'
      })
      continue
    }

    // Sort by Effective Weighted Score: EMA delay penalised by unreliability
    const scored = working.map((w) => {
      const metric = serverMetricsMap.get(w.name)
      const reliability = metric?.reliability ?? 80
      const ema = metric?.emaDelay ?? w.delay
      // Score formula: low score = better
      const penalty = (100 - reliability) * 1.5
      const effectiveScore = ema + penalty
      return {
        ...w,
        ema,
        effectiveScore,
        metric
      }
    })

    scored.sort((a, b) => a.effectiveScore - b.effectiveScore)
    const best = scored[0]

    const currentProxyResult = scored.find((p) => p.name === currentName)

    let shouldSwitch = false

    if (!currentProxyResult || currentProxyResult.delay === 0) {
      // CURRENT NODE IS DEAD OR NEWLY EXCLUDED! Immediate switch!
      shouldSwitch = true
    } else {
      // Current node is alive. Evaluate dynamic tolerance & 2-round stability
      const dynamicTolerance = Math.max(
        autoSelectTolerance,
        Math.round(currentProxyResult.ema * 0.25)
      )

      if (currentProxyResult.effectiveScore > best.effectiveScore + dynamicTolerance) {
        if (best.metric) {
          best.metric.consecutiveWins = (best.metric.consecutiveWins || 0) + 1
        }
        // Manual trigger skips hysteresis; periodic auto-select requires 2 stable rounds
        if (manual || (best.metric && best.metric.consecutiveWins >= 2)) {
          shouldSwitch = true
        }
      } else {
        if (best.metric) {
          best.metric.consecutiveWins = 0
        }
      }
    }

    if (shouldSwitch && best.name !== currentName) {
      await mihomoChangeProxy(group.name, best.name)
      manuallySelectedProxies.delete(group.name)
      // Reset win counter after successful switch
      if (best.metric) best.metric.consecutiveWins = 0

      // Always close stale connections to prevent dead socket stalls!
      if (autoCloseConnection) {
        await mihomoCloseAllConnections(group.name).catch(() => {})
      }

      finalResults.push({
        group: group.name,
        switched: true,
        previous: currentName,
        current: best.name,
        delay: best.delay,
        testedCount: candidates.length,
        excludedCount,
        reason: 'switched'
      })
    } else {
      finalResults.push({
        group: group.name,
        switched: false,
        previous: currentName,
        current: currentName,
        delay: currentProxyResult ? currentProxyResult.delay : best.delay,
        testedCount: candidates.length,
        excludedCount,
        reason: best.name === currentName ? 'optimal' : 'hysteresis'
      })
    }
  }

  if (finalResults.some((r) => r.switched)) {
    mainWindow?.webContents.send('groupsUpdated')
  }

  mainWindow?.webContents.send('autoSelectCompleted', {
    manual,
    notify: autoSelectNotify !== false,
    results: finalResults
  })

  return { success: true, results: finalResults }
}

export async function handleAutoSelectExclusionsChanged(
  newlyExcludedServers: string[] = []
): Promise<void> {
  clearManualProxySelectionForServers(newlyExcludedServers)

  if (getCoreState().status !== 'running') return

  const config = await getAppConfig()
  if (!config.autoSelectLowestDelay) return

  const isExcluded = createServerExclusionChecker(
    config.autoSelectExcludePatterns,
    config.autoSelectExcludedServers
  )

  try {
    const groups = await mihomoGroups()
    const selectorGroups = groups.filter((g) => g.type === 'Selector' && g.now)

    const needsImmediateSwitch = selectorGroups.some((group) => {
      const currentName = group.now
      if (!currentName || SPECIAL_PROXIES.has(currentName.toUpperCase())) return false
      if (!isExcluded(currentName)) return false
      // Keep only if user explicitly selected an already-excluded server manually
      return manuallySelectedProxies.get(group.name) !== currentName
    })

    if (needsImmediateSwitch) {
      await runAutoSelect(false)
    }
  } catch {
    // ignore
  }
}

// --- 3. Emergency Watchdog (Monitors ONLY active server every 4 seconds) ---
let isWatchdogChecking = false

async function runWatchdogCheck(): Promise<void> {
  if (isWatchdogChecking || getCoreState().status !== 'running') return
  isWatchdogChecking = true

  try {
    const [config, groups] = await Promise.all([
      getAppConfig(),
      mihomoGroups().catch(() => [] as ControllerMixedGroup[])
    ])
    const isExcluded = createServerExclusionChecker(
      config.autoSelectExcludePatterns,
      config.autoSelectExcludedServers
    )
    const selectorGroups = groups.filter((g) => g.type === 'Selector' && g.now)

    for (const group of selectorGroups) {
      const activeName = group.now
      if (!activeName || SPECIAL_PROXIES.has(activeName.toUpperCase())) continue

      let isTimeout = false
      try {
        const res = await mihomoProxyDelay(activeName, undefined, undefined)
        if (!res || !res.delay) {
          isTimeout = true
        } else {
          updateServerSample(activeName, res.delay)
        }
      } catch {
        isTimeout = true
      }

      if (isTimeout) {
        // Quick 1-second retry to confirm failure before panic switching
        await new Promise((r) => setTimeout(r, 1000))
        let confirmedDead = false
        try {
          const retryRes = await mihomoProxyDelay(activeName, undefined, undefined)
          if (!retryRes || !retryRes.delay) {
            confirmedDead = true
          } else {
            updateServerSample(activeName, retryRes.delay)
          }
        } catch {
          confirmedDead = true
        }

        if (confirmedDead) {
          // Check if user's own home network / Wi-Fi is down
          const homeInternetAlive = await testDirectInternetBaseline()
          if (!homeInternetAlive) {
            // Local internet glitch, do NOT flap proxies!
            continue
          }

          // Active server died! Switch immediately to top reliable non-excluded candidate
          updateServerSample(activeName, 0)
          const baseCandidates = extractGroupCandidates(group.all || [])
          const allCandidates = baseCandidates.filter(
            (p) => p.name !== activeName && !isExcluded(p.name)
          )

          // Pick candidate with best reliability score
          const ranked = allCandidates.map((c) => {
            const m = serverMetricsMap.get(c.name)
            return {
              name: c.name,
              score: m ? m.reliability : 50,
              delay: m?.emaDelay || 150
            }
          })
          ranked.sort((a, b) => b.score - a.score || a.delay - b.delay)

          const emergencyNode = ranked[0]
          if (emergencyNode) {
            console.log(
              `[Watchdog] Active server ${activeName} dead. Emergency switch to ${emergencyNode.name}`
            )
            await mihomoChangeProxy(group.name, emergencyNode.name)
            manuallySelectedProxies.delete(group.name)
            // Immediately terminate all lingering dead sockets!
            await mihomoCloseAllConnections(group.name).catch(() => {})

            mainWindow?.webContents.send('groupsUpdated')
            mainWindow?.webContents.send('serverWatchdogEmergencySwitch', {
              group: group.name,
              deadServer: activeName,
              newServer: emergencyNode.name
            })
          } else {
            console.warn(
              `[Watchdog] Active server ${activeName} dead in "${group.name}", but all other candidates are excluded.`
            )
          }
        }
      }
    }
  } catch {
    // ignore
  } finally {
    isWatchdogChecking = false
  }
}

export function restartAutoSelectTimer(intervalMinutes?: number, enabled?: boolean): void {
  if (autoSelectTimer) {
    clearInterval(autoSelectTimer)
    autoSelectTimer = null
  }
  if (watchdogTimer) {
    clearInterval(watchdogTimer)
    watchdogTimer = null
  }

  getAppConfig().then((config) => {
    const isEnabled = enabled !== undefined ? enabled : config.autoSelectLowestDelay
    const minutes = intervalMinutes !== undefined ? intervalMinutes : config.autoSelectInterval || 10

    if (isEnabled) {
      // 1. Optimization cycle (every N minutes)
      const intervalMs = Math.max(1, minutes) * 60 * 1000
      autoSelectTimer = setInterval(() => {
        void runAutoSelect(false).catch((err) => {
          console.error('[AutoSelector] Background check error:', err)
        })
      }, intervalMs)

      // 2. Emergency Watchdog (every 4 seconds)
      watchdogTimer = setInterval(() => {
        void runWatchdogCheck()
      }, 4000)
    }
  })
}

export function stopAutoSelectTimer(): void {
  if (autoSelectTimer) {
    clearInterval(autoSelectTimer)
    autoSelectTimer = null
  }
  if (watchdogTimer) {
    clearInterval(watchdogTimer)
    watchdogTimer = null
  }
}
