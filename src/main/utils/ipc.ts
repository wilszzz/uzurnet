import { app, ipcMain } from 'electron'
import {
  runAutoSelect,
  restartAutoSelectTimer,
  getServerMetrics,
  updateServerSample,
  recordBatchServerSamples,
  markManualProxySelection,
  clearManualProxySelection,
  handleAutoSelectExclusionsChanged,
  getSelectableProxyNodes
} from '../resolve/autoSelector'
import {
  mihomoChangeProxy,
  mihomoCloseAllConnections,
  mihomoCloseConnection,
  mihomoGroupDelay,
  mihomoGroups,
  mihomoProxies,
  mihomoProxyDelay,
  mihomoProxyProviders,
  mihomoRuleProviders,
  mihomoRules,
  mihomoUnfixedProxy,
  mihomoUpdateProxyProviders,
  mihomoUpdateRuleProviders,
  mihomoUpgrade,
  mihomoUpgradeUI,
  mihomoUpgradeGeo,
  mihomoHotReloadConfig,
  mihomoApplyLogLevel,
  mihomoVersion,
  mihomoConfig,
  patchMihomoConfig,
  restartMihomoConnections
} from '../core/mihomoApi'
import { checkAutoRun, disableAutoRun, enableAutoRun } from '../sys/autoRun'
import {
  getAppConfig,
  patchAppConfig,
  getControledMihomoConfig,
  patchControledMihomoConfig,
  getProfileConfig,
  getCurrentProfileItem,
  getProfileItem,
  addProfileItem,
  removeProfileItem,
  changeCurrentProfile,
  getProfileStr,
  getProfileParseStr,
  getFileStr,
  setFileStr,
  getRuleStr,
  setRuleStr,
  setProfileStr,
  updateProfileItem,
  setProfileConfig,
  convertMrsRuleset
} from '../config'
import {
  manualGrantCorePermition,
  quitWithoutCore,
  restartCore,
  startNetworkDetection,
  stopNetworkDetection,
  revokeCorePermission,
  checkCorePermission
} from '../core/manager'
import { getCoreState } from '../core/status'
import { triggerSysProxy } from '../sys/sysproxy'
import { checkUpdate, downloadAndInstallUpdate, cancelUpdate } from '../resolve/autoUpdater'
import {
  getZapretStatus,
  checkZapretRelease,
  downloadAndInstallZapret,
  startZapret,
  stopZapret,
  checkZapretServices,
  checkCustomEndpoints,
  CustomServiceEndpoint,
  applyZapretHosts,
  removeZapretHosts,
  autoSelectZapretStrategy,
  saveSelectedStrategy
} from '../resolve/zapret'
import {
  getTgWsProxyStatus,
  startTgWsProxy,
  stopTgWsProxy,
  checkAndUpdateTgWsProxy,
  openTgWsProxyLink
} from '../resolve/tgWsProxy'
import {
  checkElevateTask,
  deleteElevateTask,
  getFilePath,
  openFile,
  openUWPTool,
  readTextFile,
  resetAppConfig,
  setNativeTheme,
  setupFirewall
} from '../sys/misc'
import {
  serviceStatus,
  installService,
  uninstallService,
  startService,
  stopService,
  initService,
  testServiceConnection,
  restartService
} from '../service/manager'
import { installedCores } from './dirs'
import { downloadAlphaCore } from '../core/alphaCore'
import {
  getRuntimeConfig,
  getRuntimeConfigStr,
  getRawProfileStr,
  getCurrentProfileStr,
  getEffectivePorts,
  getEffectiveLogLevel
} from '../core/factory'
import { getInterfaces } from '../sys/interface'
import { closeTrayIcon, copyEnv, setDockVisible, showTrayIcon, updateTrayIcon } from '../resolve/tray'
import { registerShortcut } from '../resolve/shortcut'
import {
  closeMainWindow,
  mainWindow,
  needsFirstRunAdmin,
  setNeedsFirstRunAdmin,
  setNotQuitDialog,
  showError,
  showMainWindow,
  triggerMainWindow
} from '..'
import {
  applyTheme,
  fetchThemes,
  importThemes,
  readTheme,
  resolveThemes,
  writeTheme
} from '../resolve/theme'
import { declineElevation, ELEVATION_DECLINED_ARG, isRunningAsAdmin } from './elevation'
import { safeSend } from './safeSend'
import { logDir } from './dirs'
import path from 'path'
import { exec } from 'child_process'
import v8 from 'v8'
import { getIconDataURL, getImageDataURL } from './icon'
import { closeFloatingWindow, showContextMenu, showFloatingWindow } from '../resolve/floatingWindow'
import { getAppName } from './appName'
import { getUserAgent } from './userAgent'
import { setLanguage } from './i18n'
import { updateApplicationMenu } from '../resolve/menu'

function ipcErrorWrapper<T>( // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: (...args: any[]) => Promise<T> // eslint-disable-next-line @typescript-eslint/no-explicit-any
): (...args: any[]) => Promise<T | { invokeError: unknown }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (...args: any[]) => {
    try {
      return await fn(...args)
    } catch (e) {
      if (e && typeof e === 'object') {
        if ('message' in e) {
          return { invokeError: e.message }
        } else {
          return { invokeError: JSON.stringify(e) }
        }
      }
      if (e instanceof Error || typeof e === 'string') {
        return { invokeError: e }
      }
      return { invokeError: 'Unknown Error' }
    }
  }
}
export async function getRunningProcesses(): Promise<Array<{ processName: string; processPath: string }>> {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const cmd = `powershell -NoProfile -NonInteractive -Command "Get-Process | Where-Object { $_.Path -and ($_.MainWindowTitle -or $_.SessionId -gt 0) } | Select-Object -Unique Path, ProcessName | ConvertTo-Json -Compress"`
      exec(cmd, { windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve([])
          return
        }
        try {
          const parsed = JSON.parse(stdout.trim())
          const list = Array.isArray(parsed) ? parsed : [parsed]
          const seen = new Set<string>()
          const result: Array<{ processName: string; processPath: string }> = []
          for (const p of list) {
            if (p && p.Path) {
              const procName = path.basename(p.Path)
              const key = procName.toLowerCase()
              if (!seen.has(key)) {
                seen.add(key)
                result.push({
                  processName: procName,
                  processPath: p.Path
                })
              }
            }
          }
          resolve(result)
        } catch {
          resolve([])
        }
      })
    })
  } else if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      exec(`ps -axo comm | grep '\\.app/'`, { maxBuffer: 5 * 1024 * 1024 }, (_err, stdout) => {
        const lines = (stdout || '').split('\n').filter(Boolean)
        const seen = new Set<string>()
        const result: Array<{ processName: string; processPath: string }> = []
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const procName = path.basename(trimmed)
          if (!seen.has(procName.toLowerCase())) {
            seen.add(procName.toLowerCase())
            result.push({ processName: procName, processPath: trimmed })
          }
        }
        resolve(result)
      })
    })
  }
  return []
}

export function registerIpcMainHandlers(): void {
  ipcMain.handle('mihomoVersion', ipcErrorWrapper(mihomoVersion))
  ipcMain.handle('mihomoConfig', ipcErrorWrapper(mihomoConfig))
  ipcMain.handle('mihomoCloseConnection', (_e, id) => ipcErrorWrapper(mihomoCloseConnection)(id))
  ipcMain.handle('mihomoCloseAllConnections', (_e, name) =>
    ipcErrorWrapper(mihomoCloseAllConnections)(name)
  )
  ipcMain.handle('mihomoRules', ipcErrorWrapper(mihomoRules))
  ipcMain.handle('mihomoProxies', ipcErrorWrapper(mihomoProxies))
  ipcMain.handle('mihomoGroups', ipcErrorWrapper(mihomoGroups))
  ipcMain.handle('mihomoProxyProviders', ipcErrorWrapper(mihomoProxyProviders))
  ipcMain.handle('mihomoUpdateProxyProviders', (_e, name) =>
    ipcErrorWrapper(mihomoUpdateProxyProviders)(name)
  )
  ipcMain.handle('mihomoRuleProviders', ipcErrorWrapper(mihomoRuleProviders))
  ipcMain.handle('mihomoUpdateRuleProviders', (_e, name) =>
    ipcErrorWrapper(mihomoUpdateRuleProviders)(name)
  )
  ipcMain.handle('mihomoChangeProxy', async (_e, group, proxy) => {
    const res = await ipcErrorWrapper(mihomoChangeProxy)(group, proxy)
    if (!res || typeof res !== 'object' || !('invokeError' in res)) {
      markManualProxySelection(group, proxy)
    }
    return res
  })
  ipcMain.handle('mihomoUnfixedProxy', (_e, group) => ipcErrorWrapper(mihomoUnfixedProxy)(group))
  ipcMain.handle('mihomoUpgradeGeo', ipcErrorWrapper(mihomoUpgradeGeo))
  ipcMain.handle('mihomoUpgradeUI', ipcErrorWrapper(mihomoUpgradeUI))
  ipcMain.handle('mihomoUpgrade', ipcErrorWrapper(mihomoUpgrade))
  ipcMain.handle('mihomoHotReloadConfig', ipcErrorWrapper(mihomoHotReloadConfig))
  ipcMain.handle('mihomoApplyLogLevel', ipcErrorWrapper(mihomoApplyLogLevel))
  ipcMain.handle('mihomoProxyDelay', async (_e, proxy, url, provider) => {
    const res = await ipcErrorWrapper(mihomoProxyDelay)(proxy, url, provider)
    if (res && typeof res === 'object' && !('invokeError' in res)) {
      const delay = (res as any)?.delay ?? 0
      updateServerSample(proxy, delay)
      if (mainWindow && !mainWindow.isDestroyed()) {
        const metrics = await getServerMetrics()
        mainWindow.webContents.send('serverMetricsUpdated', metrics)
      }
    }
    return res
  })
  ipcMain.handle('mihomoGroupDelay', async (_e, group, url) => {
    const res = await ipcErrorWrapper(mihomoGroupDelay)(group, url)
    if (res && typeof res === 'object' && !('invokeError' in res)) {
      recordBatchServerSamples(res as Record<string, number>)
    }
    return res
  })
  ipcMain.handle('patchMihomoConfig', (_e, patch) => ipcErrorWrapper(patchMihomoConfig)(patch))
  ipcMain.handle('checkAutoRun', ipcErrorWrapper(checkAutoRun))
  ipcMain.handle('enableAutoRun', ipcErrorWrapper(enableAutoRun))
  ipcMain.handle('disableAutoRun', ipcErrorWrapper(disableAutoRun))
  ipcMain.handle('getAppConfig', (_e, force) => ipcErrorWrapper(getAppConfig)(force))
  ipcMain.handle('patchAppConfig', async (_e, config) => {
    const prevAppCfg = await getAppConfig()
    const prevExcluded = prevAppCfg.autoSelectExcludedServers || []
    const res = await ipcErrorWrapper(patchAppConfig)(config)
    safeSend(mainWindow, 'appConfigUpdated')
    restartAutoSelectTimer()
    if (
      config &&
      typeof config === 'object' &&
      ('autoSelectExcludedServers' in config || 'autoSelectExcludePatterns' in config)
    ) {
      const nextExcluded = Array.isArray(config.autoSelectExcludedServers)
        ? config.autoSelectExcludedServers
        : prevExcluded
      const newlyAdded = nextExcluded.filter((s: string) => !prevExcluded.includes(s))
      void handleAutoSelectExclusionsChanged(newlyAdded)
    }
    return res
  })
  ipcMain.handle('runAutoSelectProxy', () => ipcErrorWrapper(runAutoSelect)(true))
  ipcMain.handle('getServerMetrics', () => ipcErrorWrapper(getServerMetrics)())
  ipcMain.handle('getSelectableProxyNodes', () => ipcErrorWrapper(getSelectableProxyNodes)())
  ipcMain.handle('getControledMihomoConfig', (_e, force) =>
    ipcErrorWrapper(getControledMihomoConfig)(force)
  )
  ipcMain.handle('patchControledMihomoConfig', (_e, config) =>
    ipcErrorWrapper(patchControledMihomoConfig)(config)
  )
  ipcMain.handle('getProfileConfig', (_e, force) => ipcErrorWrapper(getProfileConfig)(force))
  ipcMain.handle('setProfileConfig', (_e, config) => ipcErrorWrapper(setProfileConfig)(config))
  ipcMain.handle('getCurrentProfileItem', ipcErrorWrapper(getCurrentProfileItem))
  ipcMain.handle('getProfileItem', (_e, id) => ipcErrorWrapper(getProfileItem)(id))
  ipcMain.handle('getProfileStr', (_e, id) => ipcErrorWrapper(getProfileStr)(id))
  ipcMain.handle('getProfileParseStr', (_e, id) => ipcErrorWrapper(getProfileParseStr)(id))
  ipcMain.handle('getFileStr', (_e, path) => ipcErrorWrapper(getFileStr)(path))
  ipcMain.handle('setFileStr', (_e, path, str) => ipcErrorWrapper(setFileStr)(path, str))
  ipcMain.handle('getRuleStr', (_e, path) => ipcErrorWrapper(getRuleStr)(path))
  ipcMain.handle('setRuleStr', (_e, path, str) => ipcErrorWrapper(setRuleStr)(path, str))
  ipcMain.handle('convertMrsRuleset', (_e, path, behavior) =>
    ipcErrorWrapper(convertMrsRuleset)(path, behavior)
  )
  ipcMain.handle('setProfileStr', (_e, id, str) => ipcErrorWrapper(setProfileStr)(id, str))
  ipcMain.handle('updateProfileItem', (_e, item) => ipcErrorWrapper(updateProfileItem)(item))
  ipcMain.handle('changeCurrentProfile', async (_e, id) => {
    const res = await ipcErrorWrapper(changeCurrentProfile)(id)
    if (!res || typeof res !== 'object' || !('invokeError' in res)) {
      clearManualProxySelection()
    }
    return res
  })
  ipcMain.handle('addProfileItem', (_e, item) => ipcErrorWrapper(addProfileItem)(item))
  ipcMain.handle('removeProfileItem', (_e, id) => ipcErrorWrapper(removeProfileItem)(id))
  ipcMain.handle('restartCore', ipcErrorWrapper(restartCore))
  ipcMain.handle('getCoreState', () => getCoreState())
  ipcMain.handle('restartMihomoConnections', ipcErrorWrapper(restartMihomoConnections))
  ipcMain.handle('triggerSysProxy', (_e, enable, onlyActiveDevice) =>
    ipcErrorWrapper(triggerSysProxy)(enable, onlyActiveDevice)
  )
  ipcMain.handle('manualGrantCorePermition', (_e, cores?: ('mihomo' | 'mihomo-alpha')[]) =>
    ipcErrorWrapper(manualGrantCorePermition)(cores)
  )
  ipcMain.handle('checkCorePermission', () => ipcErrorWrapper(checkCorePermission)())
  ipcMain.handle('revokeCorePermission', (_e, cores?: ('mihomo' | 'mihomo-alpha')[]) =>
    ipcErrorWrapper(revokeCorePermission)(cores)
  )
  ipcMain.handle('checkElevateTask', () => ipcErrorWrapper(checkElevateTask)())
  ipcMain.handle('deleteElevateTask', () => ipcErrorWrapper(deleteElevateTask)())
  ipcMain.handle('serviceStatus', () => ipcErrorWrapper(serviceStatus)())
  ipcMain.handle('testServiceConnection', () => ipcErrorWrapper(testServiceConnection)())
  ipcMain.handle('initService', () => ipcErrorWrapper(initService)())
  ipcMain.handle('installService', () => ipcErrorWrapper(installService)())
  ipcMain.handle('uninstallService', () => ipcErrorWrapper(uninstallService)())
  ipcMain.handle('startService', () => ipcErrorWrapper(startService)())
  ipcMain.handle('restartService', () => ipcErrorWrapper(restartService)())
  ipcMain.handle('stopService', () => ipcErrorWrapper(stopService)())
  ipcMain.handle('installedCores', () => installedCores())
  ipcMain.handle('downloadAlphaCore', () => ipcErrorWrapper(downloadAlphaCore)())
  ipcMain.handle('getFilePath', (_e, ext) => getFilePath(ext))
  ipcMain.handle('readTextFile', (_e, filePath) => ipcErrorWrapper(readTextFile)(filePath))
  ipcMain.handle('getRuntimeConfigStr', ipcErrorWrapper(getRuntimeConfigStr))
  ipcMain.handle('getRawProfileStr', ipcErrorWrapper(getRawProfileStr))
  ipcMain.handle('getCurrentProfileStr', ipcErrorWrapper(getCurrentProfileStr))
  ipcMain.handle('getRuntimeConfig', ipcErrorWrapper(getRuntimeConfig))
  ipcMain.handle('getEffectivePorts', ipcErrorWrapper(getEffectivePorts))
  ipcMain.handle('getEffectiveLogLevel', ipcErrorWrapper(getEffectiveLogLevel))
  ipcMain.handle('downloadAndInstallUpdate', (_e, version) =>
    ipcErrorWrapper(downloadAndInstallUpdate)(version)
  )
  ipcMain.handle('checkUpdate', ipcErrorWrapper(checkUpdate))
  ipcMain.handle('cancelUpdate', ipcErrorWrapper(cancelUpdate))
  ipcMain.handle('getVersion', () => app.getVersion())
  ipcMain.handle('platform', () => process.platform)
  ipcMain.handle('openUWPTool', ipcErrorWrapper(openUWPTool))
  ipcMain.handle('setupFirewall', ipcErrorWrapper(setupFirewall))
  ipcMain.handle('getInterfaces', getInterfaces)
  ipcMain.handle('registerShortcut', (_e, oldShortcut, newShortcut, action) =>
    ipcErrorWrapper(registerShortcut)(oldShortcut, newShortcut, action)
  )
  ipcMain.handle('setNativeTheme', (_e, theme) => {
    setNativeTheme(theme)
  })
  ipcMain.handle('setTitleBarOverlay', (_e, overlay) =>
    ipcErrorWrapper(async (overlay): Promise<void> => {
      if (typeof mainWindow?.setTitleBarOverlay === 'function') {
        mainWindow.setTitleBarOverlay(overlay)
      }
    })(overlay)
  )
  ipcMain.handle('setAlwaysOnTop', (_e, alwaysOnTop) => {
    mainWindow?.setAlwaysOnTop(alwaysOnTop)
  })
  ipcMain.handle('isAlwaysOnTop', () => {
    return mainWindow?.isAlwaysOnTop()
  })
  ipcMain.handle('showTrayIcon', () => ipcErrorWrapper(showTrayIcon)())
  ipcMain.handle('closeTrayIcon', () => ipcErrorWrapper(closeTrayIcon)())
  ipcMain.handle('updateTrayIcon', () => ipcErrorWrapper(updateTrayIcon)())
  ipcMain.handle('setDockVisible', (_e, visible: boolean) => setDockVisible(visible))
  ipcMain.handle('showMainWindow', showMainWindow)
  ipcMain.handle('closeMainWindow', closeMainWindow)
  ipcMain.handle('triggerMainWindow', triggerMainWindow)
  ipcMain.handle('showFloatingWindow', () => ipcErrorWrapper(showFloatingWindow)())
  ipcMain.handle('closeFloatingWindow', () => ipcErrorWrapper(closeFloatingWindow)())
  ipcMain.handle('showContextMenu', () => ipcErrorWrapper(showContextMenu)())
  ipcMain.handle('openFile', (_e, id) => openFile(id))
  ipcMain.handle('openDevTools', () => {
    mainWindow?.webContents.openDevTools()
  })
  ipcMain.handle('createHeapSnapshot', () => {
    v8.writeHeapSnapshot(path.join(logDir(), `${Date.now()}.heapsnapshot`))
  })
  ipcMain.handle('getUserAgent', () => ipcErrorWrapper(getUserAgent)())
  ipcMain.handle('getAppName', (_e, appPath) => ipcErrorWrapper(getAppName)(appPath))
  ipcMain.handle('getImageDataURL', (_e, url) => ipcErrorWrapper(getImageDataURL)(url))
  ipcMain.handle('getIconDataURL', (_e, appPath) => ipcErrorWrapper(getIconDataURL)(appPath))
  ipcMain.handle('getRunningProcesses', () => ipcErrorWrapper(getRunningProcesses)())
  ipcMain.handle('resolveThemes', () => ipcErrorWrapper(resolveThemes)())
  ipcMain.handle('fetchThemes', () => ipcErrorWrapper(fetchThemes)())
  ipcMain.handle('importThemes', (_e, file) => ipcErrorWrapper(importThemes)(file))
  ipcMain.handle('readTheme', (_e, theme) => ipcErrorWrapper(readTheme)(theme))
  ipcMain.handle('writeTheme', (_e, theme, css) => ipcErrorWrapper(writeTheme)(theme, css))
  ipcMain.handle('applyTheme', (_e, theme) => ipcErrorWrapper(applyTheme)(theme))
  ipcMain.handle('copyEnv', (_e, type) => ipcErrorWrapper(copyEnv)(type))
  ipcMain.handle('alert', (_e, msg) => {
    showError('UzurNet', msg)
  })
  ipcMain.handle('resetAppConfig', resetAppConfig)
  ipcMain.handle('relaunchApp', () => {
    setNotQuitDialog()
    app.relaunch()
    app.quit()
  })
  ipcMain.handle('quitWithoutCore', ipcErrorWrapper(quitWithoutCore))
  ipcMain.handle('startNetworkDetection', ipcErrorWrapper(startNetworkDetection))
  ipcMain.handle('stopNetworkDetection', ipcErrorWrapper(stopNetworkDetection))
  ipcMain.handle('quitApp', () => app.quit())
  ipcMain.handle('notDialogQuit', () => {
    setNotQuitDialog()
    app.quit()
  })
  ipcMain.handle('setLanguage', async (_e, lang: string) => {
    setLanguage(lang)
    ipcMain.emit('updateTrayMenu')
    await updateApplicationMenu()
  })
  ipcMain.handle('windowMinimize', () => {
    mainWindow?.minimize()
  })
  ipcMain.handle('windowMaximize', () => {
    if (!mainWindow) return
    if (process.platform === 'darwin') {
      mainWindow.setFullScreen(!mainWindow.isFullScreen())
    } else if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
  })
  ipcMain.handle('windowClose', () => {
    mainWindow?.close()
  })
  ipcMain.handle('windowIsMaximized', () => {
    if (!mainWindow) return false
    if (process.platform === 'darwin') {
      return mainWindow.isFullScreen() || mainWindow.isMaximized()
    }
    return mainWindow.isMaximized()
  })
  ipcMain.handle('needsFirstRunAdmin', () => needsFirstRunAdmin)
  ipcMain.handle('declineElevation', () =>
    ipcErrorWrapper(async () => {
      await declineElevation()
      setNeedsFirstRunAdmin(false)
      safeSend(mainWindow, 'appConfigUpdated')
    })()
  )
  ipcMain.handle('restartAsAdmin', async () => {
    if (process.platform !== 'win32') return
    const { spawn } = await import('child_process')
    const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`
    const exePath = quote(process.execPath)
    const args = process.argv.slice(1).filter((arg) => arg !== ELEVATION_DECLINED_ARG)
    const argList = args.length > 0 ? ` -ArgumentList ${args.map(quote).join(',')}` : ''
    // Relaunching only after this instance is gone keeps the elevated one from losing the
    // single-instance lock to it. If the UAC prompt is dismissed (users without admin rights
    // get a credential prompt they cannot answer), come back unelevated instead of vanishing.
    const script = [
      `Wait-Process -Id ${process.pid} -Timeout 30 -ErrorAction SilentlyContinue`,
      `try { Start-Process -FilePath ${exePath}${argList} -Verb RunAs -ErrorAction Stop }`,
      `catch { Start-Process -FilePath ${exePath} -ArgumentList ${quote(ELEVATION_DECLINED_ARG)} }`
    ].join('; ')
    // The attempt itself clears a previous refusal; a dismissed prompt records it again.
    await patchAppConfig({ elevationDeclined: false }).catch(() => {})
    spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    }).unref()
    setNotQuitDialog()
    app.quit()
  })

  // Zapret Handlers
  ipcMain.handle('getZapretStatus', () => ipcErrorWrapper(getZapretStatus)())
  ipcMain.handle('checkZapretRelease', () => ipcErrorWrapper(checkZapretRelease)())
  ipcMain.handle('downloadAndInstallZapret', () => ipcErrorWrapper(downloadAndInstallZapret)())
  ipcMain.handle('startZapret', (_e, strategy?: string) =>
    ipcErrorWrapper(async () => startZapret(strategy))()
  )
  ipcMain.handle('stopZapret', () => ipcErrorWrapper(stopZapret)())
  ipcMain.handle('checkZapretServices', () => ipcErrorWrapper(checkZapretServices)())
  ipcMain.handle('checkIsAdmin', () => ipcErrorWrapper(isRunningAsAdmin)())
  ipcMain.handle('checkCustomEndpoints', (_e, endpoints: CustomServiceEndpoint[], timeout?: number) =>
    ipcErrorWrapper(async () => checkCustomEndpoints(endpoints, timeout))()
  )
  ipcMain.handle('applyZapretHosts', () => ipcErrorWrapper(applyZapretHosts)())
  ipcMain.handle('removeZapretHosts', () => ipcErrorWrapper(removeZapretHosts)())
  ipcMain.handle('autoSelectZapretStrategy', () => ipcErrorWrapper(autoSelectZapretStrategy)())
  ipcMain.handle('saveZapretStrategy', (_e, strategy: string) =>
    ipcErrorWrapper(async () => saveSelectedStrategy(strategy))()
  )

  // TG WS Proxy Handlers
  ipcMain.handle('getTgWsProxyStatus', () => ipcErrorWrapper(getTgWsProxyStatus)())
  ipcMain.handle('startTgWsProxy', () => ipcErrorWrapper(startTgWsProxy)())
  ipcMain.handle('stopTgWsProxy', () => ipcErrorWrapper(stopTgWsProxy)())
  ipcMain.handle('checkAndUpdateTgWsProxy', (_e, force?: boolean) =>
    ipcErrorWrapper(async () => checkAndUpdateTgWsProxy(force))()
  )
  ipcMain.handle('openTgWsProxyLink', () => ipcErrorWrapper(openTgWsProxyLink)())
}
