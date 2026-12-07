import { ChildProcess, execFile, spawn } from 'child_process'
import { promisify } from 'util'
import path from 'path'
import net from 'net'
import { existsSync, readdirSync } from 'fs'
import { readFile, writeFile, mkdir, rm, cp, chmod } from 'fs/promises'
import axios, { AxiosRequestConfig, AxiosResponse } from 'axios'
import { dataDir, resourcesFilesDir } from '../utils/dirs'
import { execWithElevation } from '../utils/elevation'
import { getRuntimeConfig } from '../core/factory'
import { getCoreState } from '../core/status'
import { mainWindow } from '../index'

const execFilePromise = promisify(execFile)

export interface ZapretStatus {
  installed: boolean
  version: string | null
  installedAt?: number
  running: boolean
  activeStrategy: string | null
  selectedStrategy?: string
  strategies: string[]
  hostsInstalled: boolean
}

export interface ZapretServiceCheckResult {
  youtube: boolean
  discord: boolean
  details: {
    youtubeWeb: boolean
    youtubeVideo: boolean
    discordWeb: boolean
    discordGateway: boolean
  }
  timestamp: number
}

export interface ZapretReleaseInfo {
  version: string
  downloadUrl: string
  size: number
  name: string
  hasUpdate: boolean
}

export function getZapretDir(): string {
  return path.join(dataDir(), 'zapret')
}

export function getZapretBinDir(): string {
  return path.join(getZapretDir(), 'bin')
}

export function getZapretWinws(): string {
  return path.join(getZapretBinDir(), 'winws.exe')
}

export function getSpoofDpiDir(): string {
  return path.join(dataDir(), 'spoofdpi')
}

export function getSpoofDpiBin(): string {
  return path.join(getSpoofDpiDir(), 'spoofdpi')
}

function getDpiDataDir(): string {
  return process.platform === 'darwin' ? getSpoofDpiDir() : getZapretDir()
}

const HOSTS_PATH =
  process.platform === 'win32' ? 'C:\\Windows\\System32\\drivers\\etc\\hosts' : '/etc/hosts'
const HOSTS_START_TAG = '# === UZURNET ZAPRET START ==='
const HOSTS_END_TAG = '# === UZURNET ZAPRET END ==='

const SPOOFDPI_LISTEN_HOST = '127.0.0.1'
const SPOOFDPI_LISTEN_PORT = 18080
const SPOOFDPI_LISTEN_ADDR = `${SPOOFDPI_LISTEN_HOST}:${SPOOFDPI_LISTEN_PORT}`
const SPOOFDPI_TEST_PORT = 18081
const SPOOFDPI_TEST_ADDR = `${SPOOFDPI_LISTEN_HOST}:${SPOOFDPI_TEST_PORT}`

const SPOOFDPI_STRATEGIES: { id: string; args: string[] }[] = [
  { id: 'general-sni-doh', args: ['--dns-mode', 'https', '--desync-tls-split-mode', 'sni'] },
  { id: 'chunk-1-doh', args: ['--dns-mode', 'https', '--desync-tls-split-mode', 'chunk:1'] },
  {
    id: 'disorder-sni-doh',
    args: ['--dns-mode', 'https', '--desync-tls-split-mode', 'sni', '--desync-tls-disorder']
  },
  {
    id: 'chunk-2-disorder',
    args: ['--dns-mode', 'https', '--desync-tls-split-mode', 'chunk:2', '--desync-tls-disorder']
  },
  {
    id: 'stutter-sni-doh',
    args: ['--dns-mode', 'https', '--desync-tls-split-mode', 'sni', '--desync-tls-fake-stutter', '2']
  },
  {
    id: 'sni-cloudflare-doh',
    args: [
      '--dns-mode',
      'https',
      '--dns-https-url',
      'https://cloudflare-dns.com/dns-query',
      '--desync-tls-split-mode',
      'sni'
    ]
  }
]

let spoofDpiChild: ChildProcess | null = null

async function githubGet<T = unknown>(
  url: string,
  config: AxiosRequestConfig = {}
): Promise<AxiosResponse<T>> {
  const userAgent =
    process.platform === 'darwin'
      ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) UzurNet'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UzurNet'

  const headers = {
    'User-Agent': userAgent,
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

function isTcpPortOpen(host: string, port: number, timeoutMs = 250): Promise<boolean> {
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

async function waitForTcpPort(
  host: string,
  port: number,
  timeoutMs = 3000,
  proc?: ChildProcess | null
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      return false
    }
    if (await isTcpPortOpen(host, port, 200)) {
      return true
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

function findFileRecursive(dir: string, targetName: string): string | null {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isFile() && entry.name === targetName) {
        return fullPath
      }
      if (entry.isDirectory()) {
        const found = findFileRecursive(fullPath, targetName)
        if (found) return found
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

async function isSpoofDpiProcessRunning(): Promise<boolean> {
  if (spoofDpiChild && !spoofDpiChild.killed && spoofDpiChild.exitCode === null) {
    return true
  }
  try {
    const { stdout } = await execFilePromise('pgrep', ['-x', 'spoofdpi'])
    return stdout.trim().length > 0
  } catch {
    return false
  }
}

async function cleanupDarwinProxySafetyNet(): Promise<void> {
  if (process.platform !== 'darwin') return
  try {
    const { stdout } = await execFilePromise('networksetup', ['-listallnetworkservices'])
    const services = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('An asterisk') && !line.startsWith('*'))

    for (const service of services) {
      try {
        const { stdout: webOut } = await execFilePromise('networksetup', ['-getwebproxy', service])
        if (
          /Enabled:\s*Yes/i.test(webOut) &&
          /Server:\s*127\.0\.0\.1/i.test(webOut) &&
          new RegExp(`Port:\\s*${SPOOFDPI_LISTEN_PORT}\\b`).test(webOut)
        ) {
          await execFilePromise('networksetup', ['-setwebproxystate', service, 'off']).catch(() => {})
        }
      } catch {
        /* ignore */
      }

      try {
        const { stdout: secOut } = await execFilePromise('networksetup', [
          '-getsecurewebproxy',
          service
        ])
        if (
          /Enabled:\s*Yes/i.test(secOut) &&
          /Server:\s*127\.0\.0\.1/i.test(secOut) &&
          new RegExp(`Port:\\s*${SPOOFDPI_LISTEN_PORT}\\b`).test(secOut)
        ) {
          await execFilePromise('networksetup', ['-setsecurewebproxystate', service, 'off']).catch(
            () => {}
          )
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

async function stopDarwinChild(proc: ChildProcess | null, waitMs = 1500): Promise<void> {
  if (!proc || proc.killed || proc.exitCode !== null) return
  try {
    proc.kill('SIGTERM')
  } catch {
    /* ignore */
  }

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) return
    await new Promise((r) => setTimeout(r, 100))
  }

  if (proc.exitCode === null) {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
}

async function curlViaProxy(
  proxyUrl: string,
  targetUrl: string,
  maxTimeSec = 5
): Promise<{ ok: boolean; status?: number; latencyMs: number }> {
  const startTime = Date.now()
  try {
    const { stdout } = await execFilePromise(
      'curl',
      [
        '-x',
        proxyUrl,
        '-s',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        '--max-time',
        String(maxTimeSec),
        targetUrl
      ],
      { timeout: (maxTimeSec + 2) * 1000 }
    )
    const code = parseInt(stdout.trim(), 10)
    const ok = Number.isInteger(code) && code >= 200 && code < 500
    return {
      ok,
      status: Number.isInteger(code) && code > 0 ? code : undefined,
      latencyMs: Date.now() - startTime
    }
  } catch {
    return { ok: false, latencyMs: Date.now() - startTime }
  }
}

async function disableVpnForDpiBypass(): Promise<void> {
  try {
    const { patchControledMihomoConfig } = await import('../config/controledMihomo')
    const { patchAppConfig } = await import('../config/app')
    await patchControledMihomoConfig({ tun: { enable: false } }).catch(() => {})
    await patchAppConfig({ proxyMode: false }).catch(() => {})
  } catch {
    /* ignore */
  }
  try {
    const { triggerSysProxy } = await import('../sys/sysproxy')
    await triggerSysProxy(false, false).catch(() => {})
  } catch (e) {
    console.warn('[Zapret] Disable sysproxy warning:', e)
  }
  try {
    const { stopCore } = await import('../core/manager')
    await stopCore().catch(() => {})
  } catch (e) {
    console.warn('[Zapret] Stop core warning:', e)
  }
  try {
    const { safeSend } = await import('../utils/safeSend')
    safeSend(mainWindow, 'controledMihomoConfigUpdated')
    safeSend(mainWindow, 'appConfigUpdated')
  } catch {
    /* ignore */
  }
}

async function getZapretMeta(): Promise<{
  version?: string
  installedAt?: number
  activeStrategy?: string
  selectedStrategy?: string
}> {
  try {
    const metaPath = path.join(getDpiDataDir(), 'version.json')
    if (existsSync(metaPath)) {
      const data = await readFile(metaPath, 'utf-8')
      return JSON.parse(data)
    }
  } catch (e) {
    console.warn('[Zapret] Read meta error:', e)
  }
  return {}
}

export async function saveZapretMeta(patch: {
  version?: string
  installedAt?: number
  activeStrategy?: string
  selectedStrategy?: string
}): Promise<void> {
  try {
    const dir = getDpiDataDir()
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true })
    }
    const current = await getZapretMeta()
    const updated = { ...current, ...patch }
    await writeFile(path.join(dir, 'version.json'), JSON.stringify(updated, null, 2), 'utf-8')
  } catch (e) {
    console.warn('[Zapret] Save meta error:', e)
  }
}

export async function saveSelectedStrategy(strategy: string): Promise<void> {
  await saveZapretMeta({ selectedStrategy: strategy })
}

export async function isZapretRunning(): Promise<boolean> {
  if (process.platform === 'darwin') {
    return isSpoofDpiProcessRunning()
  }
  if (process.platform !== 'win32') return false
  try {
    const { stdout } = await execFilePromise('tasklist', ['/FI', 'IMAGENAME eq winws.exe', '/NH'])
    return stdout.toLowerCase().includes('winws.exe')
  } catch {
    return false
  }
}

export function getAvailableStrategies(): string[] {
  if (process.platform === 'darwin') {
    if (!existsSync(getSpoofDpiBin())) return []
    return SPOOFDPI_STRATEGIES.map((s) => s.id)
  }

  const zapretDir = getZapretDir()
  if (!existsSync(zapretDir)) return []
  try {
    const files = readdirSync(zapretDir)
    const batFiles = files.filter(
      (f) =>
        f.toLowerCase().endsWith('.bat') &&
        !f.toLowerCase().startsWith('service') &&
        !f.toLowerCase().includes('runner')
    )

    // Sort order: general.bat first, then general (ALT*), then others
    batFiles.sort((a, b) => {
      const aLower = a.toLowerCase()
      const bLower = b.toLowerCase()
      if (aLower === 'general.bat') return -1
      if (bLower === 'general.bat') return 1
      return aLower.localeCompare(bLower)
    })

    return batFiles
  } catch {
    return []
  }
}

export async function checkHostsInstalled(): Promise<boolean> {
  try {
    if (!existsSync(HOSTS_PATH)) return false
    const content = await readFile(HOSTS_PATH, 'utf-8')
    return content.includes(HOSTS_START_TAG)
  } catch {
    return false
  }
}

export async function getZapretStatus(): Promise<ZapretStatus> {
  const isDarwin = process.platform === 'darwin'
  const installed = isDarwin ? existsSync(getSpoofDpiBin()) : existsSync(getZapretWinws())
  const meta = await getZapretMeta()
  const running = await isZapretRunning()
  const strategies = getAvailableStrategies()
  const hostsInstalled = await checkHostsInstalled()
  const defaultStrat = isDarwin ? 'general-sni-doh' : 'general.bat'

  const rawSaved = meta.selectedStrategy || meta.activeStrategy
  const savedStrategy =
    rawSaved && (strategies.length === 0 || strategies.includes(rawSaved))
      ? rawSaved
      : strategies[0] ?? defaultStrat

  const rawActive = running ? meta.activeStrategy || savedStrategy : null
  const activeStrategy =
    rawActive && (strategies.length === 0 || strategies.includes(rawActive))
      ? rawActive
      : running
        ? savedStrategy
        : null

  return {
    installed,
    version: meta.version || (installed ? 'Installed' : null),
    installedAt: meta.installedAt,
    running,
    activeStrategy,
    selectedStrategy: savedStrategy,
    strategies,
    hostsInstalled
  }
}

export async function checkZapretRelease(): Promise<ZapretReleaseInfo> {
  if (process.platform === 'darwin') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await githubGet<any>('https://api.github.com/repos/xvzc/SpoofDPI/releases/latest')
    const release = res.data
    const tag = release.tag_name || ''
    const archSuffix = process.arch === 'arm64' ? 'darwin_arm64.tar.gz' : 'darwin_x86_64.tar.gz'
    const tarAsset = release.assets?.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (a: any) => typeof a?.name === 'string' && a.name.endsWith(archSuffix)
    )

    if (!tarAsset) {
      throw new Error(`Архив релиза SpoofDPI (${archSuffix}) не найден в репозитории xvzc/SpoofDPI.`)
    }

    const meta = await getZapretMeta()
    const hasUpdate = !meta.version || meta.version !== tag

    return {
      version: tag,
      downloadUrl: tarAsset.browser_download_url,
      size: tarAsset.size,
      name: tarAsset.name,
      hasUpdate
    }
  }

  const res = await axios.get('https://api.github.com/repos/Flowseal/zapret-discord-youtube/releases/latest', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UzurNet'
    },
    timeout: 10000
  })

  const release = res.data
  const tag = release.tag_name || ''
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const zipAsset = release.assets?.find((a: any) => a.name.endsWith('.zip'))

  if (!zipAsset) {
    throw new Error('ZIP архив релиза Zapret не найден в репозитории Flowseal.')
  }

  const meta = await getZapretMeta()
  const hasUpdate = !meta.version || meta.version !== tag

  return {
    version: tag,
    downloadUrl: zipAsset.browser_download_url,
    size: zipAsset.size,
    name: zipAsset.name,
    hasUpdate
  }
}

async function downloadAndInstallSpoofDpi(): Promise<{ success: boolean; version: string }> {
  await stopZapretProcess()

  const releaseInfo = await checkZapretRelease()
  const spoofDpiDir = getSpoofDpiDir()
  const targetBin = getSpoofDpiBin()
  const tempTarPath = path.join(dataDir(), 'spoofdpi_download.tar.gz')
  const tempExtractDir = path.join(dataDir(), 'spoofdpi_extract_tmp')

  mainWindow?.webContents.send('zapret-status-change', {
    status: 'downloading',
    progress: 0
  })

  try {
    const response = await githubGet<ArrayBuffer>(releaseInfo.downloadUrl, {
      responseType: 'arraybuffer',
      timeout: 120_000,
      headers: {
        Accept: 'application/octet-stream'
      },
      onDownloadProgress: (progressEvent) => {
        const total = progressEvent.total || releaseInfo.size || 1
        const percent = Math.min(100, Math.max(0, Math.round((progressEvent.loaded * 100) / total)))
        mainWindow?.webContents.send('zapret-status-change', {
          status: 'downloading',
          progress: percent
        })
      }
    })

    await writeFile(tempTarPath, Buffer.from(response.data))

    mainWindow?.webContents.send('zapret-status-change', {
      status: 'extracting',
      progress: 100
    })

    if (existsSync(tempExtractDir)) {
      await rm(tempExtractDir, { recursive: true, force: true })
    }
    await mkdir(tempExtractDir, { recursive: true })

    await execFilePromise('/usr/bin/tar', ['-xzf', tempTarPath, '-C', tempExtractDir])

    const extractedBin = findFileRecursive(tempExtractDir, 'spoofdpi')
    if (!extractedBin) {
      throw new Error('Бинарный файл spoofdpi не найден в распакованном архиве.')
    }

    if (!existsSync(spoofDpiDir)) {
      await mkdir(spoofDpiDir, { recursive: true })
    }

    await cp(extractedBin, targetBin, { force: true })
    await chmod(targetBin, 0o755)
    await execFilePromise('xattr', ['-cr', targetBin]).catch(() => {})

    await saveZapretMeta({
      version: releaseInfo.version,
      installedAt: Date.now()
    })

    mainWindow?.webContents.send('zapret-status-change', {
      status: 'installed',
      progress: 100
    })

    return { success: true, version: releaseInfo.version }
  } finally {
    try {
      if (existsSync(tempTarPath)) await rm(tempTarPath, { force: true })
      if (existsSync(tempExtractDir)) await rm(tempExtractDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

export async function downloadAndInstallZapret(): Promise<{ success: boolean; version: string }> {
  if (process.platform === 'darwin') {
    return downloadAndInstallSpoofDpi()
  }

  // 1. Stop any currently running Zapret
  await stopZapretProcess()

  const releaseInfo = await checkZapretRelease()
  const zapretDir = getZapretDir()
  const tempZipPath = path.join(dataDir(), 'zapret_download.zip')
  const tempExtractDir = path.join(dataDir(), 'zapret_extract_tmp')

  mainWindow?.webContents.send('zapret-status-change', {
    status: 'downloading',
    progress: 0
  })

  try {
    // 2. Download zip archive
    const response = await axios.get(releaseInfo.downloadUrl, {
      responseType: 'arraybuffer',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UzurNet'
      },
      onDownloadProgress: (progressEvent) => {
        const percent = Math.round((progressEvent.loaded * 100) / (progressEvent.total || 1))
        mainWindow?.webContents.send('zapret-status-change', {
          status: 'downloading',
          progress: percent
        })
      }
    })

    await writeFile(tempZipPath, Buffer.from(response.data))

    mainWindow?.webContents.send('zapret-status-change', {
      status: 'extracting',
      progress: 100
    })

    // 3. Extract using 7za.exe
    const sevenZip = path.join(resourcesFilesDir(), '7za.exe')
    if (existsSync(tempExtractDir)) {
      await rm(tempExtractDir, { recursive: true, force: true })
    }
    await mkdir(tempExtractDir, { recursive: true })

    await execFilePromise(sevenZip, ['x', tempZipPath, `-o${tempExtractDir}`, '-y'])

    // 4. Find root directory inside extract
    const extractedItems = readdirSync(tempExtractDir)
    let sourceContentDir = tempExtractDir
    if (
      extractedItems.length === 1 &&
      existsSync(path.join(tempExtractDir, extractedItems[0], 'bin'))
    ) {
      sourceContentDir = path.join(tempExtractDir, extractedItems[0])
    }

    if (!existsSync(zapretDir)) {
      await mkdir(zapretDir, { recursive: true })
    }

    // 5. Copy extracted files into zapretDir
    await cp(sourceContentDir, zapretDir, { recursive: true })

    // 6. Ensure user lists exist so winws doesn't fail
    const listsDir = path.join(zapretDir, 'lists')
    if (!existsSync(listsDir)) {
      await mkdir(listsDir, { recursive: true })
    }
    const ipsetExclude = path.join(listsDir, 'ipset-exclude-user.txt')
    if (!existsSync(ipsetExclude)) {
      await writeFile(ipsetExclude, '203.0.113.113/32\r\n', 'utf-8')
    }
    const generalUser = path.join(listsDir, 'list-general-user.txt')
    if (!existsSync(generalUser)) {
      await writeFile(generalUser, '# Never leave this file empty\r\ndomain.example.abc\r\n', 'utf-8')
    }
    const excludeUser = path.join(listsDir, 'list-exclude-user.txt')
    if (!existsSync(excludeUser)) {
      await writeFile(excludeUser, 'domain.example.abc\r\n', 'utf-8')
    }

    // 7. Enable TCP timestamps for optimal DPI bypass
    try {
      await execFilePromise('netsh', ['interface', 'tcp', 'set', 'global', 'timestamps=enabled']).catch(() => {})
    } catch {
      /* ignore */
    }

    // 8. Save version metadata
    await saveZapretMeta({
      version: releaseInfo.version,
      installedAt: Date.now()
    })

    mainWindow?.webContents.send('zapret-status-change', {
      status: 'installed',
      progress: 100
    })

    return { success: true, version: releaseInfo.version }
  } finally {
    // Cleanup temporary files
    try {
      if (existsSync(tempZipPath)) await rm(tempZipPath, { force: true })
      if (existsSync(tempExtractDir)) await rm(tempExtractDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

function extractWinwsArgs(batContent: string, zapretDir: string): string | null {
  // Join lines split with ^
  const joined = batContent.replace(/\^\r?\n/g, ' ')
  const lines = joined.split(/\r?\n/)

  for (const line of lines) {
    const match = line.match(/(?:start[^\n]*?)?"%BIN%winws\.exe"\s+(.*)/i) || line.match(/winws\.exe"\s+(.*)/i)
    if (match) {
      let rawArgs = match[1].trim()
      const binDir = path.join(zapretDir, 'bin') + '\\'
      const listsDir = path.join(zapretDir, 'lists') + '\\'
      rawArgs = rawArgs.replace(/%BIN%/gi, binDir)
      rawArgs = rawArgs.replace(/%LISTS%/gi, listsDir)
      rawArgs = rawArgs.replace(/%GameFilterTCP%/gi, '12')
      rawArgs = rawArgs.replace(/%GameFilterUDP%/gi, '12')
      rawArgs = rawArgs.replace(/%GameFilter%/gi, '12')
      return rawArgs
    }
  }
  return null
}

export async function stopZapretProcess(): Promise<void> {
  if (process.platform === 'darwin') {
    // 1. Send SIGTERM so SpoofDPI restores macOS networksetup proxy settings cleanly
    if (spoofDpiChild && !spoofDpiChild.killed && spoofDpiChild.exitCode === null) {
      try {
        spoofDpiChild.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }
    await execFilePromise('pkill', ['-TERM', '-x', 'spoofdpi']).catch(() => {})

    // 2. Wait up to 2s for clean exit
    let running = await isSpoofDpiProcessRunning()
    for (let i = 0; i < 10 && running; i++) {
      await new Promise((r) => setTimeout(r, 200))
      running = await isSpoofDpiProcessRunning()
    }

    // 3. SIGKILL only if still alive
    if (running) {
      if (spoofDpiChild && !spoofDpiChild.killed && spoofDpiChild.exitCode === null) {
        try {
          spoofDpiChild.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
      await execFilePromise('pkill', ['-KILL', '-x', 'spoofdpi']).catch(() => {})
      for (let i = 0; i < 5; i++) {
        running = await isSpoofDpiProcessRunning()
        if (!running) break
        await new Promise((r) => setTimeout(r, 200))
      }
    }

    spoofDpiChild = null

    // 4. Safety net: restore networksetup webproxy/securewebproxy if left pointing to 127.0.0.1:18080
    await cleanupDarwinProxySafetyNet()
    return
  }

  if (process.platform !== 'win32') return

  // 1. First attempt: standard taskkill (works if app itself is elevated)
  try {
    await execFilePromise('taskkill', ['/F', '/IM', 'winws.exe', '/T']).catch(() => {})
  } catch {
    /* ignore */
  }

  // 2. Check if winws.exe is still running (Access Denied for unprivileged caller)
  let running = await isZapretRunning()
  if (running) {
    try {
      // Elevated taskkill + stop WinDivert via RunAs
      await execFilePromise('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Start-Process cmd.exe -ArgumentList '/c', 'taskkill /F /IM winws.exe /T & net stop WinDivert & sc delete WinDivert & net stop WinDivert14 & sc delete WinDivert14' -Verb RunAs -WindowStyle Hidden -Wait`
      ]).catch(() => {})
    } catch (e) {
      console.warn('[Zapret] Elevated stop error:', e)
    }
  }

  // 3. Verify that winws.exe is really gone (polling up to 3 seconds)
  for (let i = 0; i < 15; i++) {
    running = await isZapretRunning()
    if (!running) break
    await new Promise((r) => setTimeout(r, 200))
  }

  // 4. Cleanup WinDivert driver service
  try {
    await execFilePromise('net', ['stop', 'WinDivert']).catch(() => {})
    await execFilePromise('sc', ['delete', 'WinDivert']).catch(() => {})
    await execFilePromise('net', ['stop', 'WinDivert14']).catch(() => {})
    await execFilePromise('sc', ['delete', 'WinDivert14']).catch(() => {})
  } catch {
    /* ignore */
  }
}

export async function stopZapret(): Promise<{ success: boolean }> {
  await stopZapretProcess()
  const stillRunning = await isZapretRunning()
  if (stillRunning) {
    throw new Error(
      process.platform === 'darwin'
        ? 'Не удалось завершить процесс spoofdpi.'
        : 'Не удалось завершить процесс winws.exe. Пожалуйста, подтвердите права администратора.'
    )
  }

  await saveZapretMeta({ activeStrategy: undefined })
  mainWindow?.webContents.send('zapret-status-change', {
    status: 'stopped',
    running: false
  })

  // Restart Mihomo core in the background so it is instantly ready for VPN mode
  try {
    const { restartCore } = await import('../core/manager')
    const { getCoreState } = await import('../core/status')
    const state = getCoreState()
    if (state.status !== 'running') {
      await restartCore().catch(() => {})
    }
  } catch (e) {
    console.warn('[Zapret] Core recovery error on stop:', e)
  }

  return { success: true }
}

async function startSpoofDpi(strategyName?: string): Promise<{ success: boolean; strategy: string }> {
  const binPath = getSpoofDpiBin()
  if (!existsSync(binPath)) {
    throw new Error('SpoofDPI не установлен. Нажмите кнопку "Скачать SpoofDPI".')
  }

  await disableVpnForDpiBypass()
  await stopZapretProcess()

  const strategyObj =
    SPOOFDPI_STRATEGIES.find((s) => s.id === strategyName) || SPOOFDPI_STRATEGIES[0]

  const args = [
    '--no-tui',
    '--clean',
    '--auto-configure-network',
    '--listen-addr',
    SPOOFDPI_LISTEN_ADDR,
    ...strategyObj.args
  ]

  const spawned = spawn(binPath, args, {
    cwd: getSpoofDpiDir(),
    detached: true,
    stdio: 'ignore'
  })

  spoofDpiChild = spawned
  spawned.on('error', (err) => {
    console.warn('[SpoofDPI] Spawn error:', err)
  })
  spawned.once('exit', () => {
    if (spoofDpiChild === spawned) {
      spoofDpiChild = null
    }
  })
  spawned.unref()

  const tcpReady = await waitForTcpPort(SPOOFDPI_LISTEN_HOST, SPOOFDPI_LISTEN_PORT, 3000, spawned)
  const running = tcpReady && (await isSpoofDpiProcessRunning())

  if (!running) {
    await stopZapretProcess().catch(() => {})
  }

  await saveZapretMeta({
    activeStrategy: running ? strategyObj.id : undefined,
    selectedStrategy: strategyObj.id
  })

  mainWindow?.webContents.send('zapret-status-change', {
    status: running ? 'running' : 'failed',
    running,
    strategy: strategyObj.id
  })

  return { success: running, strategy: strategyObj.id }
}

export async function startZapret(strategyName?: string): Promise<{ success: boolean; strategy: string }> {
  if (process.platform === 'darwin') {
    return startSpoofDpi(strategyName)
  }

  const zapretDir = getZapretDir()
  const binDir = getZapretBinDir()
  const winwsExe = getZapretWinws()

  if (!existsSync(winwsExe)) {
    throw new Error('Zapret не установлен. Нажмите кнопку "Скачать Zapret".')
  }

  // 1. Stop Mihomo core & disable system proxy for mutually exclusive operation
  await disableVpnForDpiBypass()

  // 2. Kill existing winws.exe
  await stopZapretProcess()

  // 3. Find strategy file
  const availableStrategies = getAvailableStrategies()
  const strategy = strategyName && availableStrategies.includes(strategyName)
    ? strategyName
    : (availableStrategies.find((s) => s === 'general.bat') || availableStrategies[0] || 'general.bat')

  const batPath = path.join(zapretDir, strategy)
  if (!existsSync(batPath)) {
    throw new Error(`Стратегия ${strategy} не найдена`)
  }

  const batContent = await readFile(batPath, 'utf-8')
  const rawArgs = extractWinwsArgs(batContent, zapretDir)
  if (!rawArgs) {
    throw new Error(`Не удалось прочитать параметры winws.exe из ${strategy}`)
  }

  // 4. Create runner script in zapretDir
  const runnerPath = path.join(zapretDir, 'uzurnet_runner.cmd')
  const runnerScript = `@echo off
chcp 65001 > nul
cd /d "${binDir}"
netsh interface tcp set global timestamps=enabled > nul 2>&1
"${winwsExe}" ${rawArgs}
`
  await writeFile(runnerPath, runnerScript, 'utf-8')

  // 5. Launch with administrator elevation hidden
  await execFilePromise('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `Start-Process -FilePath "cmd.exe" -ArgumentList '/c', "\`"${runnerPath}\`"" -Verb RunAs -WindowStyle Hidden`
  ])

  // Give winws.exe a moment to initialize
  await new Promise((r) => setTimeout(r, 1200))
  const running = await isZapretRunning()

  await saveZapretMeta({ activeStrategy: strategy, selectedStrategy: strategy })

  mainWindow?.webContents.send('zapret-status-change', {
    status: running ? 'running' : 'failed',
    running,
    strategy
  })

  return { success: running, strategy }
}

export interface CustomServiceEndpoint {
  id: string
  name: string
  url: string
}

export interface CustomServiceCheckResult {
  id: string
  name: string
  url: string
  ok: boolean
  status?: number
  latencyMs?: number
  error?: string
}

export async function checkCustomEndpoints(
  endpoints: CustomServiceEndpoint[],
  timeout = 4000
): Promise<CustomServiceCheckResult[]> {
  const useDarwinSpoofProxy = process.platform === 'darwin' && (await isSpoofDpiProcessRunning())
  const maxSec = Math.max(1, Math.ceil(timeout / 1000))

  return Promise.all(
    endpoints.map(async (ep) => {
      const startTime = Date.now()
      try {
        let testUrl = ep.url.trim()
        if (!testUrl.startsWith('http://') && !testUrl.startsWith('https://')) {
          testUrl = `https://${testUrl}`
        }

        if (useDarwinSpoofProxy) {
          const curlRes = await curlViaProxy(`http://${SPOOFDPI_LISTEN_ADDR}`, testUrl, maxSec)
          return {
            id: ep.id,
            name: ep.name,
            url: testUrl,
            ok: curlRes.ok,
            status: curlRes.status,
            latencyMs: curlRes.latencyMs
          }
        }

        const res = await axios.get(testUrl, {
          timeout,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          },
          maxRedirects: 5,
          validateStatus: (status) => status >= 200 && status < 500
        })
        const latencyMs = Date.now() - startTime
        return {
          id: ep.id,
          name: ep.name,
          url: testUrl,
          ok: res.status >= 200 && res.status < 500,
          status: res.status,
          latencyMs
        }
      } catch (e) {
        return {
          id: ep.id,
          name: ep.name,
          url: ep.url,
          ok: false,
          latencyMs: Date.now() - startTime,
          error: e instanceof Error ? e.message : String(e)
        }
      }
    })
  )
}

export async function checkZapretServices(timeout = 4000): Promise<ZapretServiceCheckResult> {
  const useDarwinSpoofProxy = process.platform === 'darwin' && (await isSpoofDpiProcessRunning())
  const maxSec = Math.max(1, Math.ceil(timeout / 1000))

  const checkEndpoint = async (url: string, to = timeout): Promise<boolean> => {
    if (useDarwinSpoofProxy) {
      const res = await curlViaProxy(`http://${SPOOFDPI_LISTEN_ADDR}`, url, maxSec)
      return res.ok
    }
    try {
      const res = await axios.get(url, {
        timeout: to,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        maxRedirects: 5,
        validateStatus: (status) => status >= 200 && status < 500
      })
      return res.status >= 200 && res.status < 500
    } catch {
      return false
    }
  }

  const [youtubeWeb, youtubeVideo, discordWeb, discordGateway] = await Promise.all([
    checkEndpoint('https://www.youtube.com'),
    checkEndpoint('https://redirector.googlevideo.com/report_mapping'),
    checkEndpoint('https://discord.com'),
    checkEndpoint('https://gateway.discord.gg')
  ])

  return {
    youtube: youtubeWeb || youtubeVideo,
    discord: discordWeb || discordGateway,
    details: {
      youtubeWeb,
      youtubeVideo,
      discordWeb,
      discordGateway
    },
    timestamp: Date.now()
  }
}

async function autoSelectSpoofDpiStrategy(): Promise<{
  success: boolean
  strategy?: string
  score?: number
  details?: ZapretServiceCheckResult
  message?: string
}> {
  const binPath = getSpoofDpiBin()
  if (!existsSync(binPath)) {
    throw new Error('SpoofDPI не установлен. Сначала скачайте его.')
  }

  await stopZapretProcess()

  let bestStrategy = ''
  let bestScore = -1
  let bestResult: ZapretServiceCheckResult | null = null

  for (let i = 0; i < SPOOFDPI_STRATEGIES.length; i++) {
    const strat = SPOOFDPI_STRATEGIES[i]
    mainWindow?.webContents.send('zapret-autoselect-progress', {
      strategy: strat.id,
      index: i + 1,
      total: SPOOFDPI_STRATEGIES.length
    })

    let testChild: ChildProcess | null = null
    try {
      testChild = spawn(
        binPath,
        ['--no-tui', '--clean', '--listen-addr', SPOOFDPI_TEST_ADDR, ...strat.args],
        {
          cwd: getSpoofDpiDir(),
          stdio: 'ignore'
        }
      )

      const ready = await waitForTcpPort(SPOOFDPI_LISTEN_HOST, SPOOFDPI_TEST_PORT, 3000, testChild)
      if (!ready) {
        continue
      }

      const testProxyUrl = `http://${SPOOFDPI_TEST_ADDR}`
      const [ytWeb, ytVideo, dcRes] = await Promise.all([
        curlViaProxy(testProxyUrl, 'https://www.youtube.com', 5),
        curlViaProxy(testProxyUrl, 'https://i.ytimg.com/generate_204', 5),
        curlViaProxy(testProxyUrl, 'https://discord.com/api/v9/experiments', 5)
      ])

      const checkRes: ZapretServiceCheckResult = {
        youtube: ytWeb.ok || ytVideo.ok,
        discord: dcRes.ok,
        details: {
          youtubeWeb: ytWeb.ok,
          youtubeVideo: ytVideo.ok,
          discordWeb: dcRes.ok,
          discordGateway: dcRes.ok
        },
        timestamp: Date.now()
      }

      let score = 0
      if (ytVideo.ok) score += 3
      if (ytWeb.ok) score += 1
      if (dcRes.ok) score += 4

      if (score > bestScore) {
        bestScore = score
        bestStrategy = strat.id
        bestResult = checkRes
      }

      if (ytVideo.ok && ytWeb.ok && dcRes.ok) {
        await stopDarwinChild(testChild)
        testChild = null
        await startZapret(strat.id)
        mainWindow?.webContents.send('zapret-autoselect-complete', {
          success: true,
          strategy: strat.id,
          score,
          details: checkRes
        })
        return {
          success: true,
          strategy: strat.id,
          score,
          details: checkRes
        }
      }
    } catch (err) {
      console.warn(`[SpoofDPI AutoSelect] Strategy ${strat.id} failed:`, err)
    } finally {
      if (testChild) {
        await stopDarwinChild(testChild)
      }
    }
  }

  if (bestScore > 0 && bestStrategy) {
    await startZapret(bestStrategy)
    mainWindow?.webContents.send('zapret-autoselect-complete', {
      success: true,
      strategy: bestStrategy,
      score: bestScore,
      details: bestResult ?? undefined
    })
    return {
      success: true,
      strategy: bestStrategy,
      score: bestScore,
      details: bestResult ?? undefined
    }
  }

  const failMessage = 'Не удалось подобрать рабочую стратегию. Попробуйте обновить hosts-файл.'
  mainWindow?.webContents.send('zapret-autoselect-complete', {
    success: false,
    message: failMessage
  })

  return {
    success: false,
    message: failMessage
  }
}

export async function autoSelectZapretStrategy(): Promise<{
  success: boolean
  strategy?: string
  score?: number
  details?: ZapretServiceCheckResult
  message?: string
}> {
  if (process.platform === 'darwin') {
    return autoSelectSpoofDpiStrategy()
  }

  const status = await getZapretStatus()
  if (!status.installed) {
    throw new Error('Zapret не установлен. Сначала скачайте его.')
  }

  const allStrategies = getAvailableStrategies()
  if (allStrategies.length === 0) {
    throw new Error('Стратегии не найдены в папке Zapret.')
  }

  const priorityList = [
    'general.bat',
    'general (ALT).bat',
    'general (ALT2).bat',
    'general (ALT3).bat',
    'general (FAKE TLS AUTO).bat',
    'general (FAKE TLS AUTO ALT).bat',
    'general (ALT4).bat',
    'general (ALT5).bat',
    'general (ALT6).bat',
    'general (ALT7).bat',
    'general (ALT8).bat',
    'general (SIMPLE FAKE).bat'
  ]

  const candidates = [
    ...priorityList.filter((p) => allStrategies.includes(p)),
    ...allStrategies.filter((s) => !priorityList.includes(s))
  ]

  let bestStrategy = ''
  let bestScore = -1
  let bestResult: ZapretServiceCheckResult | null = null

  for (let i = 0; i < candidates.length; i++) {
    const strat = candidates[i]
    mainWindow?.webContents.send('zapret-autoselect-progress', {
      strategy: strat,
      index: i + 1,
      total: candidates.length
    })

    try {
      await startZapret(strat)
      // Wait 1.6s for winws & WinDivert to bind
      await new Promise((r) => setTimeout(r, 1600))
      const checkRes = await checkZapretServices(3500)

      let score = 0
      if (checkRes.details.youtubeVideo) score += 3
      if (checkRes.details.youtubeWeb) score += 1
      if (checkRes.details.discordGateway) score += 3
      if (checkRes.details.discordWeb) score += 1

      if (score > bestScore) {
        bestScore = score
        bestStrategy = strat
        bestResult = checkRes
      }

      // If both YouTube video & Discord gateway pass, we found a perfect strategy!
      if (checkRes.details.youtubeVideo && checkRes.details.discordGateway) {
        mainWindow?.webContents.send('zapret-autoselect-complete', {
          success: true,
          strategy: strat,
          score,
          details: checkRes
        })
        return {
          success: true,
          strategy: strat,
          score,
          details: checkRes
        }
      }
    } catch (err) {
      console.warn(`[Zapret AutoSelect] Strategy ${strat} failed:`, err)
    }
  }

  // If we found a strategy that partially or fully works
  if (bestScore > 0 && bestStrategy) {
    await startZapret(bestStrategy)
    mainWindow?.webContents.send('zapret-autoselect-complete', {
      success: true,
      strategy: bestStrategy,
      score: bestScore,
      details: bestResult ?? undefined
    })
    return {
      success: true,
      strategy: bestStrategy,
      score: bestScore,
      details: bestResult ?? undefined
    }
  }

  mainWindow?.webContents.send('zapret-autoselect-complete', {
    success: false,
    message: 'Не удалось подобрать рабочую стратегию. Попробуйте обновить hosts-файл.'
  })

  return {
    success: false,
    message: 'Не удалось подобрать рабочую стратегию. Попробуйте обновить hosts-файл.'
  }
}

async function writeHostsWithElevation(newHosts: string): Promise<void> {
  const tempFile = path.join(dataDir(), 'temp_zapret_hosts.txt')
  await writeFile(tempFile, newHosts, 'utf-8')

  try {
    if (process.platform === 'win32') {
      await execFilePromise('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `& { $p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "copy /y \`"${tempFile}\`" \`"${HOSTS_PATH}\`" & ipconfig /flushdns" -Verb RunAs -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode }`
      ])
    } else if (process.platform === 'darwin') {
      const quotedTemp = `'${tempFile.replace(/\\/g, '\\\\').replace(/'/g, "'\\\\''").replace(/"/g, '\\"')}'`
      await execWithElevation('/bin/cp', [quotedTemp, '/etc/hosts'])
      await execFilePromise('dscacheutil', ['-flushcache']).catch(() => {})
    } else {
      await execWithElevation('/bin/cp', [tempFile, '/etc/hosts'])
    }
  } finally {
    try {
      if (existsSync(tempFile)) await rm(tempFile, { force: true })
    } catch {
      /* ignore */
    }
  }
}

export async function applyZapretHosts(): Promise<{ success: boolean }> {
  // 1. Fetch latest hosts from Flowseal repo (fallback via Mihomo proxy if needed)
  const res = await githubGet<string>(
    'https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/refs/heads/main/.service/hosts',
    { timeout: 10000, responseType: 'text' }
  )
  const remoteHostsContent = String(res.data).trim()

  // 2. Read existing hosts file
  let currentHosts = ''
  if (existsSync(HOSTS_PATH)) {
    currentHosts = await readFile(HOSTS_PATH, 'utf-8')
  }

  // 3. Strip existing UzurNet Zapret block
  const cleanRegex = new RegExp(`\r?\n?${HOSTS_START_TAG}[\\s\\S]*?${HOSTS_END_TAG}\r?\n?`, 'g')
  const baseHosts = currentHosts.replace(cleanRegex, '').trim()

  // 4. Construct new hosts content (CRLF on Windows, LF on POSIX)
  const eol = process.platform === 'win32' ? '\r\n' : '\n'
  const normalizedBase = baseHosts.replace(/\r\n/g, '\n').split('\n').join(eol)
  const normalizedRemote = remoteHostsContent.replace(/\r\n/g, '\n').split('\n').join(eol)
  const newHosts = `${normalizedBase}${eol}${eol}${HOSTS_START_TAG}${eol}# Flowseal zapret-discord-youtube Discord & YouTube Fix${eol}${normalizedRemote}${eol}${HOSTS_END_TAG}${eol}`

  // 5. Write to temp file and elevated copy
  await writeHostsWithElevation(newHosts)
  return { success: true }
}

export async function removeZapretHosts(): Promise<{ success: boolean }> {
  if (!existsSync(HOSTS_PATH)) return { success: true }

  const currentHosts = await readFile(HOSTS_PATH, 'utf-8')
  const cleanRegex = new RegExp(`\r?\n?${HOSTS_START_TAG}[\\s\\S]*?${HOSTS_END_TAG}\r?\n?`, 'g')
  const eol = process.platform === 'win32' ? '\r\n' : '\n'
  const cleaned = currentHosts.replace(cleanRegex, '').trim().replace(/\r\n/g, '\n').split('\n').join(eol)
  const newHosts = `${cleaned}${eol}`

  await writeHostsWithElevation(newHosts)
  return { success: true }
}
