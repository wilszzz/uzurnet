import { ChildProcess, execFile, spawn } from 'child_process'
import { promisify } from 'util'
import path from 'path'
import { existsSync, readdirSync } from 'fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { createHash, randomBytes } from 'crypto'
import net from 'net'
import { clipboard, shell } from 'electron'
import axios, { AxiosRequestConfig, AxiosResponse } from 'axios'
import { tgWsProxyDir } from '../utils/dirs'
import { getAppConfig, patchAppConfig } from '../config/app'
import { getRuntimeConfig } from '../core/factory'
import { getCoreState } from '../core/status'
import { safeSend } from '../utils/safeSend'
import { mainWindow } from '..'

const execFilePromise = promisify(execFile)

const GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/Flowseal/tg-ws-proxy/releases/latest'
const UPDATE_COOLDOWN_MS = 3 * 60 * 60 * 1000 // 3 hours cooldown for GitHub API rate-limit safety
const STARTUP_CHECK_DELAY_MS = 15_000
const PERIODIC_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6 hours
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 1443

interface TgWsProxyMeta {
  version?: string
  sha256?: string
  assetName?: string
  installedAt?: number
  lastCheckedAt?: number
  latestKnownVersion?: string
  tgConfiguredOnce?: boolean
}

interface TgWsProxyTrayConfig {
  host: string
  port: number
  secret: string
  dc_ip: string[]
  verbose: boolean
  buf_kb: number
  pool_size: number
  log_max_mb: number
  check_updates: boolean
  cfproxy: boolean
  h2: boolean
  cfproxy_user_domain_enabled?: boolean
  cfproxy_user_domain?: string[]
  cfproxy_worker_enabled?: boolean
  cfproxy_worker_domain?: string[]
  force_test_dc?: boolean
  no_secure?: boolean
  appearance?: string
  language?: string
  autostart?: boolean
  [key: string]: unknown
}

interface GithubReleaseAsset {
  name: string
  size: number
  digest?: string
  browser_download_url: string
}

interface ResolvedReleaseAsset {
  version: string
  assetName: string
  downloadUrl: string
  size: number
  sha256: string | null
}

let child: ChildProcess | null = null
let intentionalStop = false
let isDownloading = false
let isUpdating = false
let currentProgress: number | null = null
let inFlightUpdatePromise: Promise<{ updated: boolean; version: string | null; hasUpdate: boolean }> | null = null
let inFlightInstallPromise: Promise<{ success: boolean; version: string }> | null = null
let initialized = false
let periodicTimer: NodeJS.Timeout | null = null

const isSupportedPlatform = (): boolean =>
  process.platform === 'win32' || process.platform === 'darwin'

function getAppBundlePath(): string {
  return path.join(tgWsProxyDir(), 'TgWsProxy.app')
}

function getExePath(): string {
  if (process.platform === 'darwin') {
    return path.join(getAppBundlePath(), 'Contents', 'MacOS', 'TgWsProxy')
  }
  return path.join(tgWsProxyDir(), 'TgWsProxy.exe')
}

function getPortableDataDir(): string {
  return path.join(tgWsProxyDir(), 'TgWsProxy_data')
}

function getConfigPath(): string {
  return path.join(getPortableDataDir(), 'config.json')
}

function getMetaPath(): string {
  return path.join(tgWsProxyDir(), 'version.json')
}

function normalizeVersion(ver?: string | null): string {
  return (ver || '').trim().replace(/^v/i, '')
}

function parseVersionTuple(ver?: string | null): number[] {
  const cleaned = normalizeVersion(ver)
  if (!cleaned) return []
  return cleaned.split('.').map((part) => {
    const m = part.match(/^\d+/)
    return m ? parseInt(m[0], 10) : 0
  })
}

function isVersionNewer(candidate?: string | null, current?: string | null): boolean {
  const candNorm = normalizeVersion(candidate)
  const currNorm = normalizeVersion(current)
  if (!candNorm) return false
  if (!currNorm) return true

  const a = parseVersionTuple(candNorm)
  const b = parseVersionTuple(currNorm)
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return false
}

function buildTgProxyUrl(host: string, port: number, secret: string): string {
  const linkHost = host === '0.0.0.0' || !host ? DEFAULT_HOST : host
  return `tg://proxy?server=${linkHost}&port=${port}&secret=dd${secret.toLowerCase()}`
}

async function getTgWsProxyMeta(): Promise<TgWsProxyMeta> {
  try {
    const metaPath = getMetaPath()
    if (existsSync(metaPath)) {
      const raw = await readFile(metaPath, 'utf-8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        return parsed as TgWsProxyMeta
      }
    }
  } catch (e) {
    console.warn('[TgWsProxy] Read meta error:', e)
  }
  return {}
}

async function saveTgWsProxyMeta(patch: Partial<TgWsProxyMeta>): Promise<TgWsProxyMeta> {
  const dir = tgWsProxyDir()
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true })
  }
  const current = await getTgWsProxyMeta()
  const updated: TgWsProxyMeta = { ...current, ...patch }
  try {
    await writeFile(getMetaPath(), JSON.stringify(updated, null, 2), 'utf-8')
  } catch (e) {
    console.warn('[TgWsProxy] Save meta error:', e)
  }
  return updated
}

async function readCurrentTrayConfig(): Promise<{ host: string; port: number; secret: string } | null> {
  try {
    const cfgPath = getConfigPath()
    if (!existsSync(cfgPath)) return null
    const raw = await readFile(cfgPath, 'utf-8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const host = typeof parsed.host === 'string' && parsed.host.trim() ? parsed.host.trim() : DEFAULT_HOST
    const port =
      typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535
        ? parsed.port
        : DEFAULT_PORT
    const secret =
      typeof parsed.secret === 'string' && /^[0-9a-f]{32}$/i.test(parsed.secret.trim())
        ? parsed.secret.trim().toLowerCase()
        : ''
    if (!secret) return null
    return { host, port, secret }
  } catch {
    return null
  }
}

async function ensureTgWsProxyConfig(): Promise<TgWsProxyTrayConfig> {
  const dataPath = getPortableDataDir()
  if (!existsSync(dataPath)) {
    await mkdir(dataPath, { recursive: true })
  }

  // Suppress foreign CustomTkinter First-Run and IPv6 popup dialogs in TgWsProxy.exe
  const firstRunMarker = path.join(dataPath, '.first_run_done_mtproto')
  const ipv6WarnMarker = path.join(dataPath, '.ipv6_warned')
  if (!existsSync(firstRunMarker)) {
    await writeFile(firstRunMarker, '', 'utf-8').catch(() => {})
  }
  if (!existsSync(ipv6WarnMarker)) {
    await writeFile(ipv6WarnMarker, '', 'utf-8').catch(() => {})
  }

  let existing: Record<string, unknown> = {}
  const cfgPath = getConfigPath()
  if (existsSync(cfgPath)) {
    try {
      const raw = await readFile(cfgPath, 'utf-8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        existing = parsed as Record<string, unknown>
      }
    } catch {
      existing = {}
    }
  }

  const host =
    typeof existing.host === 'string' && existing.host.trim() ? existing.host.trim() : DEFAULT_HOST
  const port =
    typeof existing.port === 'number' &&
    Number.isInteger(existing.port) &&
    existing.port >= 1 &&
    existing.port <= 65535
      ? existing.port
      : DEFAULT_PORT
  const secret =
    typeof existing.secret === 'string' && /^[0-9a-f]{32}$/i.test(existing.secret.trim())
      ? existing.secret.trim().toLowerCase()
      : randomBytes(16).toString('hex')

  const defaults = {
    dc_ip: ['2:149.154.167.220', '4:149.154.167.220'],
    verbose: false,
    buf_kb: 256,
    pool_size: 4,
    log_max_mb: 5,
    cfproxy: true,
    h2: true,
    cfproxy_user_domain_enabled: false,
    cfproxy_user_domain: [] as string[],
    cfproxy_worker_enabled: false,
    cfproxy_worker_domain: [] as string[],
    force_test_dc: false,
    no_secure: false,
    appearance: 'auto',
    language: 'ru',
    ...(process.platform === 'win32' ? { autostart: false } : {})
  }

  const merged: TgWsProxyTrayConfig = {
    ...defaults,
    ...existing,
    host,
    port,
    secret,
    // Always disable TgWsProxy's internal Tk update prompt; UzurNet manages auto-updates seamlessly
    check_updates: false
  }

  await writeFile(cfgPath, JSON.stringify(merged, null, 2), 'utf-8')
  return merged
}

async function githubGet<T = unknown>(
  url: string,
  config: AxiosRequestConfig = {}
): Promise<AxiosResponse<T>> {
  const headers = {
    'User-Agent':
      process.platform === 'darwin'
        ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) UzurNet'
        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UzurNet',
    Accept: 'application/vnd.github+json',
    ...(config.headers || {})
  }

  let mixedPort = 0
  try {
    if (getCoreState().status === 'running') {
      const runtimeCfg = await getRuntimeConfig()
      mixedPort = runtimeCfg?.['mixed-port'] ?? 0
    }
  } catch {
    mixedPort = 0
  }

  if (mixedPort > 0) {
    try {
      return await axios.get<T>(url, {
        timeout: 15_000,
        ...config,
        headers,
        proxy: {
          protocol: 'http',
          host: '127.0.0.1',
          port: mixedPort
        }
      })
    } catch {
      // Fallback to direct connection if Mihomo proxy is unreachable or fails
    }
  }

  return await axios.get<T>(url, {
    timeout: 15_000,
    ...config,
    headers,
    proxy: false
  })
}

function getPlatformAssetCandidates(): string[] {
  if (process.platform === 'darwin') {
    return ['TgWsProxy_macos_universal.dmg', 'TgWsProxy_macos_arm64.dmg', 'TgWsProxy_macos.dmg']
  }
  if (process.arch === 'arm64') {
    return ['TgWsProxy_windows_arm64.exe']
  }
  if (process.arch === 'ia32') {
    return ['TgWsProxy_windows_7_32bit.exe']
  }
  return ['TgWsProxy_windows.exe', 'TgWsProxy_windows_7_64bit.exe']
}

async function fetchLatestReleaseInfo(): Promise<ResolvedReleaseAsset> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await githubGet<any>(GITHUB_LATEST_RELEASE_URL)
  const data = res.data
  const rawTag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : ''
  const version = normalizeVersion(rawTag)
  if (!version) {
    throw new Error('Некорректный ответ GitHub Releases для tg-ws-proxy.')
  }

  const assets: GithubReleaseAsset[] = Array.isArray(data?.assets) ? data.assets : []
  const candidates = getPlatformAssetCandidates()
  let matched: GithubReleaseAsset | undefined
  for (const name of candidates) {
    matched = assets.find((a) => a && a.name === name && a.browser_download_url)
    if (matched) break
  }

  if (!matched) {
    throw new Error(`Не найден исполняемый файл tg-ws-proxy для архитектуры ${process.arch}.`)
  }

  let sha256: string | null = null
  if (typeof matched.digest === 'string') {
    const digestMatch = matched.digest.match(/^sha256:([0-9a-f]{64})$/i)
    if (digestMatch) {
      sha256 = digestMatch[1].toLowerCase()
    }
  }

  return {
    version,
    assetName: matched.name,
    downloadUrl: matched.browser_download_url,
    size: matched.size || 0,
    sha256
  }
}

async function isProcessInSystem(): Promise<boolean> {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFilePromise('pgrep', [
        '-f',
        'TgWsProxy.app/Contents/MacOS/TgWsProxy'
      ])
      return stdout.trim().length > 0
    } catch {
      return false
    }
  }
  if (process.platform !== 'win32') return false
  try {
    const { stdout } = await execFilePromise('tasklist', ['/FI', 'IMAGENAME eq TgWsProxy.exe', '/NH'], {
      windowsHide: true
    })
    return stdout.toLowerCase().includes('tgwsproxy.exe')
  } catch {
    return false
  }
}

async function isTgWsProxyRunning(): Promise<boolean> {
  if (!isSupportedPlatform()) return false
  if (child && !child.killed && child.exitCode === null) {
    return true
  }
  return isProcessInSystem()
}

function isTcpPortOpen(host: string, port: number, timeoutMs = 350): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    socket.connect(port, host)
  })
}

function isTcpPortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => {
      resolve(false)
    })
    server.once('listening', () => {
      server.close(() => resolve(true))
    })
    server.listen(port, host)
  })
}

async function emitStatusChange(): Promise<TgWsProxyStatus> {
  const st = await getTgWsProxyStatus()
  safeSend(mainWindow, 'tg-ws-proxy-status-change', st)
  return st
}

async function downloadBinaryToTemp(
  release: ResolvedReleaseAsset,
  mode: 'downloading' | 'updating'
): Promise<string> {
  const dir = tgWsProxyDir()
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true })
  }

  const tmpPath = path.join(
    dir,
    process.platform === 'darwin' ? 'TgWsProxy.dmg.tmp' : 'TgWsProxy.exe.tmp'
  )
  if (existsSync(tmpPath)) {
    await rm(tmpPath, { force: true }).catch(() => {})
  }

  let lastReportedPercent = -1
  const res = await githubGet<ArrayBuffer>(release.downloadUrl, {
    responseType: 'arraybuffer',
    timeout: 120_000,
    headers: {
      Accept: 'application/octet-stream'
    },
    onDownloadProgress: (ev) => {
      const total = ev.total || release.size || 1
      const percent = Math.min(100, Math.max(0, Math.round((ev.loaded * 100) / total)))
      if (percent !== lastReportedPercent) {
        lastReportedPercent = percent
        currentProgress = percent
        safeSend(mainWindow, 'tg-ws-proxy-status-change', {
          downloading: mode === 'downloading',
          updating: mode === 'updating',
          progress: percent
        })
      }
    }
  })

  const buffer = Buffer.from(res.data)
  if (buffer.length < 1024 * 1024) {
    throw new Error('Загруженный файл поврежден или имеет неверный размер.')
  }

  if (release.sha256) {
    const localHash = createHash('sha256').update(buffer).digest('hex').toLowerCase()
    if (localHash !== release.sha256) {
      throw new Error('Ошибка проверки контрольной суммы SHA-256 при загрузке tg-ws-proxy.')
    }
  }

  await writeFile(tmpPath, buffer)
  return tmpPath
}

async function atomicSwapExecutable(tmpPath: string): Promise<void> {
  const exePath = getExePath()
  const bakPath = `${exePath}.bak`

  if (existsSync(bakPath)) {
    await rm(bakPath, { force: true }).catch(() => {})
  }

  if (existsSync(exePath)) {
    let renamedToBak = false
    let lastErr: unknown = null
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        if (existsSync(bakPath)) {
          await rm(bakPath, { force: true }).catch(() => {})
        }
        await rename(exePath, bakPath)
        renamedToBak = true
        break
      } catch (err) {
        lastErr = err
        await new Promise((r) => setTimeout(r, 300))
      }
    }
    if (!renamedToBak) {
      await rm(tmpPath, { force: true }).catch(() => {})
      throw new Error(
        `Не удалось заменить TgWsProxy.exe (файл занят или заблокирован антивирусом): ${
          lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`
      )
    }
  }

  try {
    await rename(tmpPath, exePath)
  } catch (err) {
    if (existsSync(bakPath) && !existsSync(exePath)) {
      await rename(bakPath, exePath).catch(() => {})
    }
    await rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }

  if (existsSync(bakPath)) {
    await rm(bakPath, { force: true }).catch(() => {})
  }
}

async function installMacDmgBundle(tmpPath: string): Promise<void> {
  const dir = tgWsProxyDir()
  const mountDir = path.join(dir, '.dmg_mount')
  const targetApp = getAppBundlePath()
  const tmpApp = path.join(dir, 'TgWsProxy.app.tmp')
  const bakApp = path.join(dir, 'TgWsProxy.app.bak')

  await rm(mountDir, { recursive: true, force: true }).catch(() => {})
  await rm(tmpApp, { recursive: true, force: true }).catch(() => {})
  await rm(bakApp, { recursive: true, force: true }).catch(() => {})
  await mkdir(mountDir, { recursive: true })

  try {
    await execFilePromise('hdiutil', [
      'attach',
      tmpPath,
      '-nobrowse',
      '-readonly',
      '-mountpoint',
      mountDir
    ])

    const entries = readdirSync(mountDir)
    const appEntry =
      entries.find((e) => e === 'TgWsProxy.app') || entries.find((e) => e.endsWith('.app'))
    if (!appEntry) {
      throw new Error('В образе TgWsProxy DMG не найден пакет приложения (.app).')
    }

    const sourceApp = path.join(mountDir, appEntry)
    await execFilePromise('/bin/cp', ['-R', sourceApp, tmpApp])

    if (existsSync(targetApp)) {
      await rename(targetApp, bakApp)
    }

    try {
      await rename(tmpApp, targetApp)
    } catch (err) {
      if (existsSync(bakApp) && !existsSync(targetApp)) {
        await rename(bakApp, targetApp).catch(() => {})
      }
      throw err
    }

    if (existsSync(bakApp)) {
      await rm(bakApp, { recursive: true, force: true }).catch(() => {})
    }

    await execFilePromise('xattr', ['-cr', targetApp]).catch(() => {})
    const exePath = getExePath()
    if (!existsSync(exePath)) {
      throw new Error('Внутри TgWsProxy.app не найден исполняемый файл Contents/MacOS/TgWsProxy.')
    }
    await execFilePromise('xattr', ['-cr', exePath]).catch(() => {})
    await chmod(exePath, 0o755)
  } finally {
    await execFilePromise('hdiutil', ['detach', mountDir, '-force']).catch(() => {})
    await rm(mountDir, { recursive: true, force: true }).catch(() => {})
    await rm(tmpApp, { recursive: true, force: true }).catch(() => {})
    await rm(tmpPath, { force: true }).catch(() => {})
  }
}

async function installDownloadedAsset(tmpPath: string): Promise<void> {
  if (process.platform === 'darwin') {
    await installMacDmgBundle(tmpPath)
    return
  }
  await atomicSwapExecutable(tmpPath)
}

export async function getTgWsProxyStatus(): Promise<TgWsProxyStatus> {
  const exePath = getExePath()
  const installed = existsSync(exePath)
  const [meta, running, appConfig, trayCfg] = await Promise.all([
    getTgWsProxyMeta(),
    isTgWsProxyRunning(),
    getAppConfig(),
    readCurrentTrayConfig()
  ])

  const host = trayCfg?.host || DEFAULT_HOST
  const port = trayCfg?.port || DEFAULT_PORT
  const proxyUrl = trayCfg?.secret ? buildTgProxyUrl(host, port, trayCfg.secret) : null
  const installedVersion = meta.version ? normalizeVersion(meta.version) : installed ? 'installed' : null
  const latestVersion = meta.latestKnownVersion ? normalizeVersion(meta.latestKnownVersion) : null
  const hasUpdate = Boolean(
    installed &&
      latestVersion &&
      installedVersion &&
      installedVersion !== 'installed' &&
      isVersionNewer(latestVersion, installedVersion)
  )

  return {
    installed,
    running,
    updating: isUpdating,
    downloading: isDownloading,
    progress: currentProgress,
    version: installed ? installedVersion : null,
    latestVersion,
    hasUpdate,
    host,
    port,
    proxyUrl,
    autoUpdate: appConfig.tgWsProxyAutoUpdate !== false
  }
}

export async function stopTgWsProxyProcess(): Promise<void> {
  if (!isSupportedPlatform()) return
  intentionalStop = true

  if (process.platform === 'darwin') {
    if (child && !child.killed && child.exitCode === null) {
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }
    await execFilePromise('pkill', [
      '-TERM',
      '-f',
      'TgWsProxy.app/Contents/MacOS/TgWsProxy'
    ]).catch(() => {})

    for (let i = 0; i < 10; i++) {
      if (!(await isProcessInSystem())) break
      await new Promise((r) => setTimeout(r, 200))
    }

    if (await isProcessInSystem()) {
      if (child && !child.killed && child.exitCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
      await execFilePromise('pkill', [
        '-KILL',
        '-f',
        'TgWsProxy.app/Contents/MacOS/TgWsProxy'
      ]).catch(() => {})
      for (let i = 0; i < 5; i++) {
        if (!(await isProcessInSystem())) break
        await new Promise((r) => setTimeout(r, 200))
      }
    }

    child = null
    return
  }

  const wasRunning = await isTgWsProxyRunning()
  if (wasRunning) {
    // 1. Gentle close so pystray removes its tray icon cleanly without leaving a ghost icon
    try {
      await execFilePromise('taskkill', ['/IM', 'TgWsProxy.exe'], { windowsHide: true }).catch(() => {})
    } catch {
      /* ignore */
    }

    for (let i = 0; i < 3; i++) {
      if (!(await isProcessInSystem())) break
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  // 2. Force kill child & any stray TgWsProxy processes holding Local\TgWsProxy_SingleInstance
  if (child && !child.killed) {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  child = null

  try {
    await execFilePromise('taskkill', ['/F', '/IM', 'TgWsProxy.exe', '/T'], {
      windowsHide: true
    }).catch(() => {})
    await execFilePromise('taskkill', ['/F', '/IM', 'TgWsProxy_windows.exe', '/T'], {
      windowsHide: true
    }).catch(() => {})
  } catch {
    /* ignore */
  }

  for (let i = 0; i < 12; i++) {
    if (!(await isProcessInSystem())) break
    await new Promise((r) => setTimeout(r, 200))
  }
}

async function launchTgWsProxyInternal(openTelegramOnFirstRun: boolean): Promise<boolean> {
  if (!isSupportedPlatform()) {
    throw new Error('TG WS Proxy поддерживается только на Windows и macOS.')
  }

  const exePath = getExePath()
  if (!existsSync(exePath)) {
    throw new Error('TG WS Proxy не установлен.')
  }

  await stopTgWsProxyProcess()
  const cfg = await ensureTgWsProxyConfig()
  const bindHost = cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host

  const portFree = await isTcpPortAvailable(bindHost, cfg.port)
  if (!portFree) {
    throw new Error(`Порт ${bindHost}:${cfg.port} уже занят другим приложением.`)
  }

  intentionalStop = false
  const spawned = spawn(exePath, ['--portable'], {
    cwd: tgWsProxyDir(),
    windowsHide: true,
    detached: false,
    stdio: 'ignore'
  })
  child = spawned

  spawned.on('error', (err) => {
    console.warn('[TgWsProxy] Spawn error:', err)
  })

  spawned.once('exit', () => {
    if (child === spawned) {
      child = null
    }
    if (!intentionalStop) {
      emitStatusChange().catch(() => {})
    }
  })

  // Wait up to 3.5s for local MTProto WebSocket bridge TCP listener to become ready
  let ready = false
  for (let i = 0; i < 24; i++) {
    if (spawned.exitCode !== null) {
      break
    }
    if (await isTcpPortOpen(bindHost, cfg.port, 250)) {
      ready = true
      break
    }
    await new Promise((r) => setTimeout(r, 150))
  }

  const running = ready || (await isTgWsProxyRunning())
  if (running && openTelegramOnFirstRun) {
    const meta = await getTgWsProxyMeta()
    if (!meta.tgConfiguredOnce) {
      await saveTgWsProxyMeta({ tgConfiguredOnce: true })
      const proxyUrl = buildTgProxyUrl(cfg.host, cfg.port, cfg.secret)
      try {
        clipboard.writeText(proxyUrl)
      } catch {
        /* ignore */
      }
      shell.openExternal(proxyUrl).catch(() => {})
    }
  }

  return running
}

export async function downloadAndInstallTgWsProxy(): Promise<{ success: boolean; version: string }> {
  if (inFlightInstallPromise) {
    return inFlightInstallPromise
  }

  inFlightInstallPromise = (async () => {
    isDownloading = true
    currentProgress = 0
    await emitStatusChange().catch(() => {})

    try {
      const release = await fetchLatestReleaseInfo()
      const tmpPath = await downloadBinaryToTemp(release, 'downloading')

      await stopTgWsProxyProcess()
      await installDownloadedAsset(tmpPath)
      await ensureTgWsProxyConfig()

      await saveTgWsProxyMeta({
        version: release.version,
        sha256: release.sha256 ?? undefined,
        assetName: release.assetName,
        installedAt: Date.now(),
        lastCheckedAt: Date.now(),
        latestKnownVersion: release.version
      })

      return { success: true, version: release.version }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (/EACCES|EPERM|EBUSY|virus|quarantin/i.test(msg)) {
        throw new Error(
          process.platform === 'darwin'
            ? `Не удалось установить TG WS Proxy (${msg}). Проверьте права доступа к папке данных UzurNet или настройки безопасности macOS.`
            : `Загрузка заблокирована системой или антивирусом (${msg}). Добавьте папку данных UzurNet в исключения Защитника Windows.`
        )
      }
      throw e
    } finally {
      isDownloading = false
      currentProgress = null
      inFlightInstallPromise = null
      await emitStatusChange().catch(() => {})
    }
  })()

  return inFlightInstallPromise
}

export async function startTgWsProxy(): Promise<{ success: boolean; status: TgWsProxyStatus }> {
  if (!isSupportedPlatform()) {
    throw new Error('TG WS Proxy поддерживается только на Windows и macOS.')
  }

  if (!existsSync(getExePath())) {
    await downloadAndInstallTgWsProxy()
  }

  const running = await launchTgWsProxyInternal(true)
  if (running) {
    await patchAppConfig({ tgWsProxyEnabled: true })

    // Trigger non-blocking background auto-update check if cooldown has elapsed
    getAppConfig()
      .then((cfg) => {
        if (cfg.tgWsProxyAutoUpdate !== false) {
          setTimeout(() => {
            checkAndUpdateTgWsProxy(false).catch(() => {})
          }, 3000)
        }
      })
      .catch(() => {})
  }

  const status = await emitStatusChange()
  return { success: running, status }
}

export async function stopTgWsProxy(): Promise<{ success: boolean; status: TgWsProxyStatus }> {
  await patchAppConfig({ tgWsProxyEnabled: false })
  await stopTgWsProxyProcess()
  const status = await emitStatusChange()
  return { success: !status.running, status }
}

export async function openTgWsProxyLink(): Promise<{ success: boolean; proxyUrl: string }> {
  const cfg = await ensureTgWsProxyConfig()
  const proxyUrl = buildTgProxyUrl(cfg.host, cfg.port, cfg.secret)
  await saveTgWsProxyMeta({ tgConfiguredOnce: true })

  try {
    clipboard.writeText(proxyUrl)
  } catch {
    /* ignore */
  }

  try {
    await shell.openExternal(proxyUrl)
  } catch {
    // Link is already copied to clipboard as fallback
  }

  return { success: true, proxyUrl }
}

export async function checkAndUpdateTgWsProxy(
  force = false
): Promise<{ updated: boolean; version: string | null; hasUpdate: boolean }> {
  if (!isSupportedPlatform()) {
    return { updated: false, version: null, hasUpdate: false }
  }

  if (inFlightUpdatePromise) {
    return inFlightUpdatePromise
  }

  inFlightUpdatePromise = (async () => {
    try {
      const installed = existsSync(getExePath())
      const [meta, appConfig] = await Promise.all([getTgWsProxyMeta(), getAppConfig()])

      if (!force) {
        if (!installed) {
          return { updated: false, version: null, hasUpdate: false }
        }
        if (appConfig.tgWsProxyAutoUpdate === false) {
          return {
            updated: false,
            version: meta.version ? normalizeVersion(meta.version) : null,
            hasUpdate: false
          }
        }
        const elapsed = Date.now() - (meta.lastCheckedAt || 0)
        if (elapsed < UPDATE_COOLDOWN_MS) {
          return {
            updated: false,
            version: meta.version ? normalizeVersion(meta.version) : null,
            hasUpdate: false
          }
        }
      }

      const release = await fetchLatestReleaseInfo()
      const currentVer = installed ? normalizeVersion(meta.version) : null
      const needsUpdate = !installed || isVersionNewer(release.version, currentVer)

      await saveTgWsProxyMeta({
        lastCheckedAt: Date.now(),
        latestKnownVersion: release.version
      })

      if (!needsUpdate) {
        await emitStatusChange().catch(() => {})
        return {
          updated: false,
          version: currentVer || release.version,
          hasUpdate: false
        }
      }

      if (!installed && !force) {
        return {
          updated: false,
          version: release.version,
          hasUpdate: true
        }
      }

      // Zero-downtime download: keep current TgWsProxy running while downloading & verifying .tmp
      isUpdating = true
      currentProgress = 0
      await emitStatusChange().catch(() => {})

      const tmpPath = await downloadBinaryToTemp(release, 'updating')
      const wasRunning = await isTgWsProxyRunning()

      if (wasRunning) {
        await stopTgWsProxyProcess()
      }

      await installDownloadedAsset(tmpPath)
      await ensureTgWsProxyConfig()

      await saveTgWsProxyMeta({
        version: release.version,
        sha256: release.sha256 ?? undefined,
        assetName: release.assetName,
        installedAt: Date.now(),
        lastCheckedAt: Date.now(),
        latestKnownVersion: release.version
      })

      isUpdating = false
      currentProgress = null

      if (wasRunning) {
        await launchTgWsProxyInternal(false).catch((err) => {
          console.warn('[TgWsProxy] Restart after auto-update failed:', err)
        })
      }

      await emitStatusChange().catch(() => {})
      safeSend(mainWindow, 'tg-ws-proxy-updated', { version: release.version })

      return {
        updated: true,
        version: release.version,
        hasUpdate: false
      }
    } catch (e) {
      console.warn('[TgWsProxy] Auto-update check error:', e)
      if (force) {
        throw e
      }
      return { updated: false, version: null, hasUpdate: false }
    } finally {
      isUpdating = false
      currentProgress = null
      inFlightUpdatePromise = null
      await emitStatusChange().catch(() => {})
    }
  })()

  return inFlightUpdatePromise
}

export async function initTgWsProxy(): Promise<void> {
  if (initialized || !isSupportedPlatform()) return
  initialized = true

  try {
    const appConfig = await getAppConfig()
    if (appConfig.tgWsProxyEnabled && existsSync(getExePath())) {
      launchTgWsProxyInternal(false)
        .then(() => emitStatusChange())
        .catch((err) => {
          console.warn('[TgWsProxy] Auto-start on launch failed:', err)
        })
    }
  } catch (e) {
    console.warn('[TgWsProxy] Init config read error:', e)
  }

  const runBackgroundUpdateTick = async (): Promise<void> => {
    try {
      const cfg = await getAppConfig()
      if (cfg.tgWsProxyAutoUpdate !== false && existsSync(getExePath())) {
        await checkAndUpdateTgWsProxy(false)
      }
    } catch {
      // background ticker must never crash
    }
  }

  setTimeout(() => {
    runBackgroundUpdateTick().catch(() => {})
  }, STARTUP_CHECK_DELAY_MS)

  if (periodicTimer) {
    clearInterval(periodicTimer)
  }
  periodicTimer = setInterval(() => {
    runBackgroundUpdateTick().catch(() => {})
  }, PERIODIC_CHECK_INTERVAL_MS)
}
