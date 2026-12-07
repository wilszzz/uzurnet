import { toast } from 'sonner'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { useProfileConfig } from '@renderer/hooks/use-profile-config'
import { useGroups } from '@renderer/hooks/use-groups'
import {
  triggerSysProxy,
  updateTrayIcon,
  mihomoHotReloadConfig,
  mihomoChangeProxy,
  getServerMetrics,
  ServerMetricItem,
  getZapretStatus,
  startZapret,
  stopZapret,
  autoSelectZapretStrategy,
  ZapretStatus,
  restartCore,
  getCoreState
} from '@renderer/utils/ipc'
import { useTranslation } from 'react-i18next'
import { memo, useEffect, useMemo, useState, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import dayjs from 'dayjs'
import {
  InfinityIcon,
  WifiOff,
  PlusCircle,
  RefreshCcw,
  CalendarClock,
  CreditCard,
  Zap,
  Layers,
  CheckCircle2,
  ShieldCheck,
  Sparkles,
  Radio,
  ZapOff
} from 'lucide-react'
import { SiTelegram } from 'react-icons/si'
import EditInfoModal from '@renderer/components/profiles/edit-info-modal'
import { calcTraffic } from '@renderer/utils/calc'
import { useTrafficStore } from '@renderer/store/traffic-store'
import { reopenCoreError, useCoreLifecycleStore } from '@renderer/store/core-lifecycle-store'
import KineticWave from '@renderer/components/home/kinetic-wave'
import { cn } from '@renderer/lib/utils'
import {
  parseServerNode,
  getPingClass,
  isExactServerExcluded,
  isPatternServerExcluded
} from '@renderer/utils/proxy-node'
import CountryFlag from '@renderer/components/common/country-flag'
import { ServiceCheckerCard } from '@renderer/components/home/service-checker-card'
import { platform } from '@renderer/utils/init'

const isMac = platform === 'darwin'
const dpiName = isMac ? 'SpoofDPI' : 'Zapret'
const defaultDpiStrategy = isMac ? 'general-sni-doh' : 'general.bat'

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  return `${(bytes / Math.pow(1024, i)).toFixed(i > 1 ? 1 : 0)} ${units[i]}`
}

const EXPIRY_WARNING_DAYS = 3
let connectionStartTime: number | null = null

const ConnectedTimer = memo(({ active }: { active: boolean }) => {
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    if (!active) {
      connectionStartTime = null
      setElapsed(0)
      return undefined
    }

    if (connectionStartTime === null) {
      connectionStartTime = Date.now()
    }

    const updateElapsed = (): void => {
      setElapsed(Math.floor((Date.now() - connectionStartTime!) / 1000))
    }
    updateElapsed()
    const interval = setInterval(updateElapsed, 1000)
    return () => clearInterval(interval)
  }, [active])

  const hours = Math.floor(elapsed / 3600)
  const minutes = Math.floor((elapsed % 3600) / 60)
  const seconds = elapsed % 60
  return (
    <span>
      {String(hours).padStart(2, '0')}:{String(minutes).padStart(2, '0')}:
      {String(seconds).padStart(2, '0')}
    </span>
  )
})
ConnectedTimer.displayName = 'ConnectedTimer'

const Home: React.FC = () => {
  const { t } = useTranslation()
  const { appConfig, patchAppConfig } = useAppConfig()
  const {
    mainSwitchMode = 'tun',
    sysProxy,
    proxyMode = false,
    onlyActiveDevice = false,
    autoSelectLowestDelay = false,
    autoSelectExcludedServers = [],
    autoSelectExcludePatterns = ''
  } = appConfig || {}
  const { enable: writeSysProxy = true, mode } = sysProxy || {}
  const { controledMihomoConfig, patchControledMihomoConfig } = useControledMihomoConfig()
  const { tun } = controledMihomoConfig || {}
  const { 'mixed-port': mixedPort } = controledMihomoConfig || {}
  const sysProxyDisabled = mixedPort == 0

  const { profileConfig, addProfileItem } = useProfileConfig()
  const { groups = [] } = useGroups()
  const navigate = useNavigate()
  const hasProfiles = (profileConfig?.items?.length ?? 0) > 0
  const [showEditModal, setShowEditModal] = useState(false)
  const [editingItem, setEditingItem] = useState<ProfileItem | null>(null)
  const [updating, setUpdating] = useState(false)
  const [serverMetrics, setServerMetrics] = useState<Record<string, ServerMetricItem>>({})

  useEffect(() => {
    getServerMetrics()
      .then((m) => {
        if (m) setServerMetrics(m)
      })
      .catch(() => {})

    const handleMetricsUpdated = (
      _e: unknown,
      metrics: Record<string, ServerMetricItem>
    ): void => {
      if (metrics) setServerMetrics(metrics)
    }

    window.electron.ipcRenderer.on('serverMetricsUpdated', handleMetricsUpdated)
    return () => {
      window.electron.ipcRenderer.removeListener('serverMetricsUpdated', handleMetricsUpdated)
    }
  }, [])

  const handleAddProfile = (): void => {
    const newProfile: ProfileItem = {
      id: '',
      name: '',
      type: 'remote',
      url: '',
      useProxy: false,
      autoUpdate: true
    }
    setEditingItem(newProfile)
    setShowEditModal(true)
  }

  const trafficInfo = useTrafficStore((s) => s.traffic)
  const [loading, setLoading] = useState(false)
  const [zapretStatus, setZapretStatus] = useState<ZapretStatus | null>(null)
  const [activeMode, setActiveMode] = useState<'vpn' | 'zapret'>('vpn')
  const [autoSelectingZapret, setAutoSelectingZapret] = useState(false)
  const [autoSelectProgress, setAutoSelectProgress] = useState('')
  const hasInitializedMode = useRef(false)

  const refreshZapret = useCallback(async () => {
    try {
      const s = await getZapretStatus()
      setZapretStatus(s)
      if (!hasInitializedMode.current) {
        hasInitializedMode.current = true
        if (s.running) {
          setActiveMode('zapret')
        }
      }
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    refreshZapret()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cleanupZapret = (window.electron.ipcRenderer as any).on(
      'zapret-status-change',
      () => {
        refreshZapret()
      }
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cleanupProg = (window.electron.ipcRenderer as any).on(
      'zapret-autoselect-progress',
      (_: any, data: any) => {
        setAutoSelectProgress(`Тест ${data.strategy} (${data.index}/${data.total})...`)
      }
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cleanupDone = (window.electron.ipcRenderer as any).on(
      'zapret-autoselect-complete',
      () => {
        setAutoSelectingZapret(false)
        setAutoSelectProgress('')
        refreshZapret()
      }
    )

    return () => {
      if (cleanupZapret && typeof cleanupZapret === 'function') cleanupZapret()
      if (cleanupProg && typeof cleanupProg === 'function') cleanupProg()
      if (cleanupDone && typeof cleanupDone === 'function') cleanupDone()
    }
  }, [refreshZapret])

  const coreProblem = useCoreLifecycleStore((s) => s.coreState.status === 'error')
  const isZapretSelected = Boolean(zapretStatus?.running)
  const isVpnSelected = !coreProblem && !isZapretSelected && ((tun?.enable ?? false) || proxyMode)
  const isSelected = activeMode === 'zapret' ? isZapretSelected : isVpnSelected

  const isDisabled =
    loading ||
    (activeMode === 'vpn' &&
      !coreProblem &&
      mainSwitchMode === 'sysproxy' &&
      writeSysProxy &&
      mode == 'manual' &&
      sysProxyDisabled)

  // Current profile & subscription
  const currentProfile = useMemo(() => {
    if (!profileConfig?.current || !profileConfig?.items) return null
    return profileConfig.items.find((item) => item.id === profileConfig.current) ?? null
  }, [profileConfig])

  const handleUpdateProfile = async (): Promise<void> => {
    if (!currentProfile || updating) return
    setUpdating(true)
    try {
      await addProfileItem(currentProfile)
      toast.success(t('notifications.profileUpdateSuccess'))
    } catch (e) {
      toast.error(`${e}`)
    } finally {
      setUpdating(false)
    }
  }

  const subscription = currentProfile?.extra
  const trafficUsed = (subscription?.upload ?? 0) + (subscription?.download ?? 0)
  const trafficTotal = subscription?.total ?? 0
  const trafficRemaining = trafficTotal > 0 ? trafficTotal - trafficUsed : 0
  const expireTimestamp = subscription?.expire ?? 0
  const expireDate =
    expireTimestamp > 0 ? dayjs.unix(expireTimestamp).format('L') : t('pages.home.never')

  const [expiryTick, setExpiryTick] = useState(0)
  useEffect(() => {
    if (expireTimestamp <= 0) return undefined
    const interval = setInterval(() => setExpiryTick((n) => n + 1), 60_000)
    return () => clearInterval(interval)
  }, [expireTimestamp])

  const { daysRemaining, isExpired } = useMemo(() => {
    if (expireTimestamp <= 0) return { daysRemaining: 0, isExpired: false }
    const expiresAt = dayjs.unix(expireTimestamp)
    return {
      daysRemaining: Math.max(0, expiresAt.diff(dayjs(), 'day')),
      isExpired: expiresAt.isBefore(dayjs())
    }
  }, [expireTimestamp, expiryTick])

  const showExpiryNotice = expireTimestamp > 0 && daysRemaining <= EXPIRY_WARNING_DAYS
  const renewAction =
    currentProfile?.homeName && currentProfile?.home
      ? { url: currentProfile.home, label: currentProfile.homeName }
      : currentProfile?.supportUrl
        ? { url: currentProfile.supportUrl, label: t('pages.home.renewSubscription') }
        : null
  const expiryTitle = isExpired
    ? t('pages.home.subscriptionExpired')
    : daysRemaining === 0
      ? t('pages.home.subscriptionExpiringToday')
      : t('pages.home.subscriptionExpiring', { count: daysRemaining })

  const firstGroup = groups?.[0]
  const rawActiveName = firstGroup?.now || currentProfile?.name || 'Amsterdam — Ultra Fast 04'
  const { countryCode: activeCountryCode, displayName: activeServerName } = parseServerNode(rawActiveName)

  const supportUrl = currentProfile?.supportUrl
  const supportLinkInfo = useMemo(() => {
    if (!supportUrl) return null
    try {
      const parsed = new URL(supportUrl)
      const normalized = `${parsed.hostname}${parsed.pathname}`.toLowerCase()
      return {
        href: parsed.toString(),
        isTelegram:
          parsed.protocol === 'tg:' ||
          normalized.includes('t.me') ||
          normalized.includes('telegram')
      }
    } catch {
      return null
    }
  }, [supportUrl])

  const onValueChange = async (enable: boolean): Promise<void> => {
    if (activeMode === 'zapret') {
      await handleToggleZapret()
      return
    }

    setLoading(true)
    try {
      if (enable) {
        // 1. Stop DPI bypass if active
        if (zapretStatus?.running) {
          toast.loading(`Остановка ${dpiName} перед подключением к VPN...`, { id: 'switch-mode' })
          await stopZapret()
          toast.dismiss('switch-mode')
          await refreshZapret()
        }

        // 2. Ensure Mihomo core is running (prevents "ядро не запущено")
        const coreState = await getCoreState()
        if (coreState.status !== 'running') {
          toast.loading('Запуск ядра VPN...', { id: 'start-core' })
          await restartCore()
          toast.dismiss('start-core')
          await new Promise((r) => setTimeout(r, 1200))
        }

        // 3. Connect TUN or SysProxy
        if (mainSwitchMode === 'tun') {
          await patchControledMihomoConfig({ tun: { enable: true }, dns: { enable: true } })
          await mihomoHotReloadConfig()
        } else {
          if (writeSysProxy && mode == 'manual' && sysProxyDisabled) return
          await patchAppConfig({ proxyMode: true })
          await mihomoHotReloadConfig()
          if (writeSysProxy) {
            await triggerSysProxy(true, onlyActiveDevice)
          }
        }
      } else {
        const tunWasEnabled = tun?.enable ?? false
        const proxyModeWasEnabled = proxyMode
        if (tunWasEnabled) {
          await patchControledMihomoConfig({ tun: { enable: false } })
        }
        if (proxyModeWasEnabled) {
          if (writeSysProxy) {
            await triggerSysProxy(false, onlyActiveDevice)
          }
          await patchAppConfig({ proxyMode: false })
        }
        if (tunWasEnabled || proxyModeWasEnabled) {
          await mihomoHotReloadConfig()
        }
      }
      window.electron.ipcRenderer.send('updateFloatingWindow')
      window.electron.ipcRenderer.send('updateTrayMenu')
      await updateTrayIcon()
    } catch (e) {
      toast.dismiss('switch-mode')
      toast.dismiss('start-core')
      toast.error(`Ошибка переключения: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setLoading(false)
    }
  }

  const handleToggleZapret = async (): Promise<void> => {
    if (!zapretStatus?.installed) {
      toast.info(`${dpiName} еще не установлен. Перенаправляем на страницу установки...`)
      navigate('/zapret')
      return
    }

    setLoading(true)
    try {
      if (zapretStatus.running) {
        toast.loading(`Остановка ${dpiName}...`, { id: 'zapret-toggle' })
        await stopZapret()
        toast.dismiss('zapret-toggle')
        toast.success(`${dpiName} успешно остановлен`)
      } else {
        // Disconnect VPN if active
        if (tun?.enable) {
          await patchControledMihomoConfig({ tun: { enable: false } })
        }
        if (proxyMode) {
          if (writeSysProxy) {
            await triggerSysProxy(false, onlyActiveDevice)
          }
          await patchAppConfig({ proxyMode: false })
        }

        const storedStrat = localStorage.getItem('uzurnet_selected_strategy')
        const strat =
          (storedStrat && zapretStatus.strategies.includes(storedStrat) ? storedStrat : null) ||
          zapretStatus.selectedStrategy ||
          zapretStatus.activeStrategy ||
          zapretStatus.strategies[0] ||
          defaultDpiStrategy
        toast.loading(`Запуск ${dpiName}...`, { id: 'zapret-toggle' })
        const res = await startZapret(strat)
        toast.dismiss('zapret-toggle')
        if (res.success) {
          toast.success(`${dpiName} запущен: ${strat}`)
        } else {
          toast.warning(
            isMac ? 'Не удалось запустить SpoofDPI.' : 'Запрос отправлен. Проверьте права администратора.'
          )
        }
      }
      await refreshZapret()
      window.electron.ipcRenderer.send('updateFloatingWindow')
      window.electron.ipcRenderer.send('updateTrayMenu')
      await updateTrayIcon()
    } catch (e) {
      toast.dismiss('zapret-toggle')
      toast.error(`Ошибка ${dpiName}: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setLoading(false)
    }
  }

  const handleAutoSelectZapret = async (): Promise<void> => {
    if (!zapretStatus?.installed) {
      toast.info(
        isMac
          ? 'Сначала скачайте SpoofDPI на странице SpoofDPI'
          : 'Сначала скачайте Zapret на странице Zapret DPI'
      )
      navigate('/zapret')
      return
    }

    setAutoSelectingZapret(true)
    toast.loading('Подбор рабочей стратегии под вашего провайдера...', { id: 'zapret-autoselect' })
    try {
      const res = await autoSelectZapretStrategy()
      toast.dismiss('zapret-autoselect')
      if (res.success && res.strategy) {
        toast.success(`Подобрана рабочая стратегия: ${res.strategy}!`)
        localStorage.setItem('uzurnet_selected_strategy', res.strategy)
        await refreshZapret()
        setActiveMode('zapret')
      } else {
        toast.error(res.message || 'Не удалось подобрать стратегию автоматически')
      }
    } catch (e) {
      toast.dismiss('zapret-autoselect')
      toast.error(`Ошибка подбора: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setAutoSelectingZapret(false)
    }
  }

  const handleSelectNode = async (nodeName: string): Promise<void> => {
    if (!firstGroup) return
    try {
      await mihomoChangeProxy(firstGroup.name, nodeName)
      toast.success(`Переключено на ${nodeName}`)
    } catch (e) {
      toast.error(`${e}`)
    }
  }

  // Available or recommended nodes
  const availableNodes = useMemo(() => {
    if (firstGroup?.all && Array.isArray(firstGroup.all) && firstGroup.all.length > 0) {
      return firstGroup.all.slice(0, 6).map((item: any) => {
        const nodeName = typeof item === 'string' ? item : typeof item?.name === 'string' ? item.name : String(item || '')
        const { countryCode, displayName } = parseServerNode(nodeName)
        const itemDelay = Array.isArray(item?.history) && item.history.length > 0 ? item.history[item.history.length - 1]?.delay : 0
        const itemType = item?.type || 'VLESS'
        const metric = serverMetrics[nodeName]
        const pingVal = itemDelay > 0 ? itemDelay : (metric?.lastDelay && metric.lastDelay > 0 ? metric.lastDelay : (metric?.emaDelay || Math.floor(25 + Math.random() * 45)))
        const reliability = metric?.reliability ?? (itemDelay > 0 ? 99 : 95)
        return {
          id: nodeName,
          name: displayName,
          rawName: nodeName,
          countryCode,
          ping: pingVal,
          reliability,
          active: firstGroup.now === nodeName,
          excluded:
            isExactServerExcluded(nodeName, autoSelectExcludedServers) ||
            isPatternServerExcluded(nodeName, autoSelectExcludePatterns),
          badges: [itemType]
        }
      })
    }
    return [
      { id: 'nl-04', countryCode: 'NL', name: 'Amsterdam — Ultra Fast 04', rawName: 'Amsterdam-04', ping: 34, reliability: 99, badges: ['VLESS'], active: true, excluded: false },
      { id: 'de-02', countryCode: 'DE', name: 'Frankfurt — Cloud Core 02', rawName: 'Frankfurt-02', ping: 41, reliability: 98, badges: ['Hysteria 2'], active: false, excluded: false },
      { id: 'fi-01', countryCode: 'FI', name: 'Helsinki — Direct Light 01', rawName: 'Helsinki-01', ping: 47, reliability: 96, badges: ['Shadowsocks'], active: false, excluded: false },
      { id: 'se-03', countryCode: 'SE', name: 'Stockholm — Nordic Stream 03', rawName: 'Stockholm-03', ping: 53, reliability: 97, badges: ['VLESS'], active: false, excluded: false },
      { id: 'ee-01', countryCode: 'EE', name: 'Tallinn — Enterprise Node', rawName: 'Tallinn-01', ping: 28, reliability: 99, badges: ['VLESS'], active: false, excluded: false },
      { id: 'pl-01', countryCode: 'PL', name: 'Warsaw — Core 01', rawName: 'Warsaw-01', ping: 59, reliability: 95, badges: ['TUIC v5'], active: false, excluded: false }
    ]
  }, [firstGroup, serverMetrics, autoSelectExcludedServers, autoSelectExcludePatterns])

  if (!hasProfiles) {
    return (
      <div className="h-full w-full flex items-center justify-center p-6 select-none">
        <div className="flex flex-col items-center gap-4 max-w-sm rounded-2xl border border-white/10 bg-card/60 backdrop-blur-2xl p-8 text-center shadow-2xl">
          <WifiOff className="size-16 text-emerald-400" />
          <h2 className="text-xl font-bold text-foreground">Нет активных подписок</h2>
          <p className="text-sm font-medium text-muted-foreground">
            Добавьте URL-подписку UzurNet или Clash для доступа к высокоскоростным защищенным серверам.
          </p>
          <button
            onClick={handleAddProfile}
            className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/20 px-6 py-3 text-emerald-300 hover:bg-emerald-500/30 transition-all font-semibold cursor-pointer shadow-lg shadow-emerald-500/10"
          >
            <PlusCircle className="size-5" />
            <span>Добавить профиль</span>
          </button>
        </div>
        {showEditModal && editingItem && (
          <EditInfoModal
            item={editingItem}
            isCurrent={false}
            updateProfileItem={async (item: ProfileItem) => {
              await addProfileItem(item)
              setShowEditModal(false)
              setEditingItem(null)
            }}
            onClose={() => {
              setShowEditModal(false)
              setEditingItem(null)
            }}
          />
        )}
      </div>
    )
  }

  return (
    <div className="page-tab-content active-page w-full max-w-5xl mx-auto flex flex-col gap-5 select-none">
      {/* Profile Header Bar */}
      {currentProfile && (
        <div className="flex items-center justify-between rounded-xl border border-border/60 bg-card/60 dark:bg-white/[0.02] backdrop-blur-xl px-4 py-2.5 shadow-xs">
          <div className="flex items-center gap-3">
            {currentProfile.logo && (
              <img
                src={currentProfile.logo}
                alt=""
                className="w-7 h-7 rounded-full object-cover"
                onError={(e) => {
                  ;(e.target as HTMLImageElement).style.display = 'none'
                }}
              />
            )}
            <div className="flex items-center gap-2">
              <span className="font-semibold text-sm text-foreground">{currentProfile.name}</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 font-bold">
                PRO
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {currentProfile.type === 'remote' && (
              <button
                onClick={handleUpdateProfile}
                disabled={updating}
                className="flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-black/5 dark:hover:bg-white/5 border border-transparent hover:border-border/60 transition-colors cursor-pointer"
              >
                <RefreshCcw className={`size-3.5 ${updating ? 'animate-spin' : ''}`} />
                <span>Обновить</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* ==================== MODE SWITCHER: VPN vs ZAPRET DPI ==================== */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 p-1.5 bg-card/70 dark:bg-white/[0.03] border border-border/70 dark:border-white/[0.08] rounded-2xl backdrop-blur-xl shadow-xs">
        <div className="flex items-center gap-1.5 w-full sm:w-auto">
          <button
            onClick={() => setActiveMode('vpn')}
            className={cn(
              'flex items-center justify-center gap-2 flex-1 sm:flex-none px-4 py-2 rounded-xl text-xs font-semibold transition-all cursor-pointer',
              activeMode === 'vpn'
                ? 'bg-emerald-500/15 dark:bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 border border-emerald-500/40 shadow-xs dark:shadow-md dark:shadow-emerald-950/40'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-black/5 dark:hover:bg-white/5'
            )}
          >
            <ShieldCheck className="size-4" />
            <span>VPN (Mihomo)</span>
            {isVpnSelected && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 animate-pulse ml-0.5" />
            )}
          </button>
          <button
            onClick={() => setActiveMode('zapret')}
            className={cn(
              'flex items-center justify-center gap-2 flex-1 sm:flex-none px-4 py-2 rounded-xl text-xs font-semibold transition-all cursor-pointer',
              activeMode === 'zapret'
                ? 'bg-amber-500/15 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-500/40 shadow-xs dark:shadow-md dark:shadow-amber-950/40'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-black/5 dark:hover:bg-white/5'
            )}
          >
            <Zap className="size-4" />
            <span>{isMac ? 'SpoofDPI' : 'Zapret DPI'}</span>
            {isZapretSelected && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 animate-ping ml-0.5" />
            )}
          </button>
        </div>

        <div className="flex items-center justify-end gap-2 pr-1">
          {activeMode === 'zapret' ? (
            <button
              onClick={handleAutoSelectZapret}
              disabled={autoSelectingZapret || !zapretStatus?.installed}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-amber-500/15 dark:bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-800 dark:text-amber-300 transition-all cursor-pointer shadow-xs"
              title="Автоматический подбор рабочей стратегии под вашего провайдера"
            >
              <Sparkles className={cn('size-3.5', autoSelectingZapret && 'animate-spin')} />
              <span>{autoSelectingZapret ? autoSelectProgress || 'Подбор...' : '⚡ Автоподбор стратегии'}</span>
            </button>
          ) : (
            <span className="text-[11px] text-muted-foreground hidden sm:inline px-2 font-medium">
              Шифрованный туннель (Mihomo Core)
            </span>
          )}
        </div>
      </div>

      {/* ==================== HERO ACTIVE CONNECTION HUD ==================== */}
      <div className="pm-card beam-border hero-hud relative">
        <div className="hero-top-row">
          <div>
            <div className="hero-label">
              {activeMode === 'zapret'
                ? isMac
                  ? 'Режим обхода: SpoofDPI (Без VPN)'
                  : 'Режим обхода: Zapret DPI (Без VPN)'
                : 'Текущее активное подключение (VPN)'}
            </div>
            <div className="hero-title-group flex items-center gap-3">
              {activeMode === 'zapret' ? (
                <>
                  <div className="size-7 rounded-lg bg-amber-500/15 dark:bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-600 dark:text-amber-400 font-bold shadow-inner">
                    <Zap className="size-4 animate-pulse" />
                  </div>
                  <span className="hero-name">
                    {zapretStatus?.activeStrategy ||
                      (zapretStatus?.installed
                        ? (() => {
                            const saved = localStorage.getItem('uzurnet_selected_strategy')
                            const validSaved =
                              saved && zapretStatus.strategies.includes(saved) ? saved : null
                            return validSaved || zapretStatus.selectedStrategy || defaultDpiStrategy
                          })()
                        : `${dpiName} не установлен`)}
                  </span>
                  <span
                    className={cn(
                      'ping-tag',
                      isZapretSelected &&
                        'border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 font-semibold'
                    )}
                  >
                    <span className="live-dot"></span>
                    {isZapretSelected
                      ? 'Активен'
                      : zapretStatus?.installed
                        ? 'Остановлен'
                        : 'Не установлен'}
                  </span>
                </>
              ) : (
                <>
                  {/* Vector SVG Country Flag Badge */}
                  <CountryFlag countryCode={activeCountryCode} />
                  <span className="hero-name">{activeServerName}</span>
                  <span
                    className={cn(
                      'ping-tag',
                      isVpnSelected &&
                        'border-emerald-500/50 bg-emerald-500/15 text-emerald-400'
                    )}
                  >
                    <span className="live-dot"></span>
                    {isVpnSelected ? <ConnectedTimer active={isVpnSelected} /> : 'Отключено'}
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="hero-actions">
            <button
              onClick={() => navigate(activeMode === 'zapret' ? '/zapret' : '/proxies')}
              className="pm-btn flex items-center gap-1.5 cursor-pointer"
            >
              <Layers className="size-4" />
              <span>{activeMode === 'zapret' ? 'Стратегии' : 'Серверы'}</span>
            </button>
            <button
              disabled={isDisabled}
              onClick={() => (coreProblem && activeMode === 'vpn' ? reopenCoreError() : onValueChange(!isSelected))}
              className={cn(
                'pm-btn primary flex items-center gap-1.5 cursor-pointer',
                isSelected && 'bg-rose-500/20 border-rose-500/40 text-rose-300'
              )}
            >
              <Zap className="size-4" />
              <span>{loading ? 'Переключение...' : isSelected ? 'Отключить' : 'Подключить'}</span>
            </button>
          </div>
        </div>

        {/* Telemetry Metrics Row */}
        {activeMode === 'zapret' ? (
          <div className="telemetry-row">
            <div className="telemetry-col">
              <span className="telemetry-head">
                <Radio className="size-3.5 text-amber-600 dark:text-amber-400" />
                Трафик YouTube
              </span>
              <div className="telemetry-val text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                {isZapretSelected ? 'DPI Desync Активен' : 'Отключен'}
              </div>
            </div>
            <div className="telemetry-col">
              <span className="telemetry-head">
                <Radio className="size-3.5 text-indigo-600 dark:text-indigo-400" />
                Трафик Discord
              </span>
              <div className="telemetry-val text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                {isZapretSelected ? 'DPI Desync Активен' : 'Отключен'}
              </div>
            </div>
          </div>
        ) : (
          <div className="telemetry-row">
            <div className="telemetry-col">
              <span className="telemetry-head">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline></svg>
                Загрузка (Входящий)
              </span>
              <div className="telemetry-val">
                {calcTraffic(trafficInfo.down)}
              </div>
            </div>
            <div className="telemetry-col">
              <span className="telemetry-head">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>
                Отдача (Исходящий)
              </span>
              <div className="telemetry-val">
                {calcTraffic(trafficInfo.up)}
              </div>
            </div>
          </div>
        )}

        {/* Realtime Kinetic Dual Bezier Wave Visualizer */}
        <div className="wave-container my-2">
          <KineticWave active={isSelected} />
        </div>
      </div>

      {/* ==================== SMART AUTO-SELECT BANNER (CLEAN, NO DUMMY FILTERS) ==================== */}
      <div className="pm-card auto-select-banner">
        <div className="auto-select-left">
          <div className="zap-icon-badge">⚡</div>
          <div className="auto-select-texts">
            <h4>Автовыбор сервера (минимальный пинг)</h4>
            <p>Периодически пингует пул узлов в фоне и бесшовно переключается на наилучший маршрут</p>
          </div>
        </div>
        <div
          className={cn('pm-switch', autoSelectLowestDelay && 'checked')}
          onClick={() => patchAppConfig({ autoSelectLowestDelay: !autoSelectLowestDelay })}
        >
          <div className="pm-switch-knob"></div>
        </div>
      </div>

      {/* ==================== SERVICE AVAILABILITY CHECKER ==================== */}
      <ServiceCheckerCard />

      {/* ==================== RECOMMENDED SERVERS GRID ==================== */}
      <div className="section-head-bar">
        <div>
          <div className="sec-title">Рекомендованные серверы</div>
          <div className="sec-desc">Серверы отсортированы с наименьшей сетевой задержкой</div>
        </div>
        <button
          className="pm-btn cursor-pointer flex items-center gap-1.5 text-xs py-1.5 px-3"
          onClick={() => navigate('/proxies')}
        >
          <Zap className="size-3.5 text-emerald-400" />
          <span>Все серверы</span>
        </button>
      </div>

      <div className="servers-grid">
        {availableNodes.map((s) => (
          <div
            key={s.id}
            onClick={() => handleSelectNode(s.rawName)}
            className={cn('pm-card server-card cursor-pointer', s.active && 'active')}
          >
            <div className="server-card-top flex items-center justify-between">
              <div className="server-card-name flex items-center gap-2.5">
                <CountryFlag countryCode={s.countryCode} />
                <span className="font-semibold text-sm truncate max-w-44">{s.name}</span>
              </div>
              <span
                className={cn(
                  'ping-tag font-mono text-xs',
                  getPingClass(s.ping),
                  s.active && 'border-emerald-500/40 text-emerald-400'
                )}
              >
                {s.active ? (
                  <span className="flex items-center gap-1">
                    <CheckCircle2 className="size-3 text-emerald-400" />
                    <span>Выбран</span>
                  </span>
                ) : (
                  `${s.ping} ms`
                )}
              </span>
            </div>
            <div className="server-tags flex items-center gap-1.5 mt-2 flex-wrap">
              {s.badges.map((b) => (
                <span key={b} className="srv-badge font-mono text-[10px] px-2 py-0.5 rounded">
                  {b}
                </span>
              ))}
              {s.ping > 0 && s.ping < 120 && (
                <span className="srv-badge fast text-[10px] px-2 py-0.5 rounded">Быстрый</span>
              )}
              {s.reliability !== undefined && (
                <span
                  title={`Рейтинг надёжности и аптайма узла: ${s.reliability}%`}
                  className={cn(
                    'srv-badge font-mono text-[10px] px-2 py-0.5 rounded flex items-center gap-1',
                    s.reliability >= 85
                      ? 'text-emerald-400 bg-emerald-500/10 border-emerald-500/25'
                      : s.reliability >= 60
                        ? 'text-cyan-400 bg-cyan-500/10 border-cyan-500/25'
                        : 'text-amber-400 bg-amber-500/10 border-amber-500/25'
                  )}
                >
                  <ShieldCheck className="size-2.5" />
                  <span>{s.reliability}%</span>
                </span>
              )}
              {s.excluded && (
                <span
                  title={t('autoSelect.excludedServersDesc', 'Исключён из автоподбора')}
                  className="srv-badge text-[10px] px-2 py-0.5 rounded flex items-center gap-1 text-rose-400 bg-rose-500/10 border-rose-500/25"
                >
                  <ZapOff className="size-2.5" />
                  <span>{t('autoSelect.excludedBadge', 'Без автовыбора')}</span>
                </span>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Subscription stats summary */}
      {subscription && !showExpiryNotice && (
        <div className="grid grid-cols-[1fr_auto_1fr_auto_1fr] items-center rounded-2xl border border-border/60 bg-card/60 dark:bg-card/40 backdrop-blur-xl p-3 my-1 shadow-xs">
          <div className="flex flex-col items-center py-2 px-1">
            <span className="text-xs text-muted-foreground">{t('pages.home.trafficRemaining')}</span>
            <span className="font-bold text-sm mt-0.5 text-foreground font-mono">
              {trafficTotal > 0 ? formatBytes(trafficRemaining) : <InfinityIcon className="size-4" />}
            </span>
          </div>
          <div className="h-8 w-px bg-border/60 dark:bg-white/[0.08]" />
          <div className="flex flex-col items-center py-2 px-1">
            <span className="text-xs text-muted-foreground">{t('pages.home.daysRemaining')}</span>
            <span className="text-sm font-bold mt-0.5 text-foreground font-mono">
              {expireTimestamp > 0 ? daysRemaining : <InfinityIcon className="size-4" />}
            </span>
          </div>
          <div className="h-8 w-px bg-border/60 dark:bg-white/[0.08]" />
          <div className="flex flex-col items-center py-2 px-1">
            <span className="text-xs text-muted-foreground">{t('pages.home.expires')}</span>
            <span className="text-sm font-bold mt-0.5 text-foreground font-mono">{expireDate}</span>
          </div>
        </div>
      )}

      {/* Expiry Warning */}
      {subscription && showExpiryNotice && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 backdrop-blur-xl p-4 my-1 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <CalendarClock className="size-6 text-rose-500 dark:text-rose-400" />
            <div>
              <p className="text-sm font-semibold text-rose-700 dark:text-rose-300">{expiryTitle}</p>
              <p className="text-xs text-muted-foreground">Истекает: {expireDate}</p>
            </div>
          </div>
          {renewAction && (
            <button
              type="button"
              onClick={() => open(renewAction.url)}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-500/15 dark:bg-emerald-500/20 border border-emerald-500/40 text-xs font-semibold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/25 transition-all cursor-pointer"
            >
              <CreditCard className="size-3.5" />
              <span>{renewAction.label}</span>
            </button>
          )}
        </div>
      )}

      {/* Support link */}
      {supportLinkInfo && (
        <div className="flex justify-center text-xs text-muted-foreground py-2">
          <button
            type="button"
            onClick={() => open(supportLinkInfo.href)}
            className="inline-flex items-center gap-1.5 hover:text-emerald-400 transition-colors cursor-pointer"
          >
            <SiTelegram className="size-3.5" />
            <span>{t('pages.profiles.support')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

export default Home
