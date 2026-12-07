import React, { useEffect, useMemo, useState, useCallback } from 'react'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@renderer/components/ui/dialog'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useGroups } from '@renderer/hooks/use-groups'
import { getSelectableProxyNodes, getServerMetrics, ServerMetricItem } from '@renderer/utils/ipc'
import {
  parseServerNode,
  getPingClass,
  isExactServerExcluded,
  isPatternServerExcluded
} from '@renderer/utils/proxy-node'
import { includesIgnoreCase } from '@renderer/utils/includes'
import CountryFlag from '@renderer/components/common/country-flag'
import { cn } from '@renderer/lib/utils'
import { useTranslation } from 'react-i18next'
import {
  Search,
  X,
  ZapOff,
  AlertTriangle,
  Trash2,
  ListChecks
} from 'lucide-react'

const SPECIAL_NAMES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'REJECTDROP',
  'GLOBAL',
  'COMPATIBLE',
  'PASS',
  'DNS'
])

const GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay'])

interface Props {
  open: boolean
  onClose: () => void
}

export const ExcludedServersModal: React.FC<Props> = ({ open, onClose }) => {
  const { t } = useTranslation()
  const { appConfig, patchAppConfig } = useAppConfig()
  const { groups = [] } = useGroups()

  const {
    autoSelectExcludedServers = [],
    autoSelectExcludePatterns = ''
  } = appConfig || {}

  const [localExcluded, setLocalExcluded] = useState<string[]>(autoSelectExcludedServers)
  const [backendNodes, setBackendNodes] = useState<SelectableProxyNode[]>([])
  const [serverMetrics, setServerMetrics] = useState<Record<string, ServerMetricItem>>({})
  const [search, setSearch] = useState('')
  const [tab, setTab] = useState<'all' | 'excluded'>('all')
  const [selectedGroup, setSelectedGroup] = useState<string>('__all__')

  useEffect(() => {
    setLocalExcluded(autoSelectExcludedServers)
  }, [autoSelectExcludedServers])

  useEffect(() => {
    if (!open) return
    getSelectableProxyNodes()
      .then((nodes) => {
        if (Array.isArray(nodes)) setBackendNodes(nodes)
      })
      .catch(() => {})
    getServerMetrics()
      .then((m) => {
        if (m) setServerMetrics(m)
      })
      .catch(() => {})
  }, [open])

  // Merge live groups and backend nodes so list is always complete even in Direct/Zapret/stopped-core states
  const { allNodes, selectorGroupNames } = useMemo(() => {
    const map = new Map<string, SelectableProxyNode>()
    const groupSet = new Set<string>()

    for (const n of backendNodes) {
      if (!n?.name || SPECIAL_NAMES.has(n.name.toUpperCase())) continue
      if (n.type && GROUP_TYPES.has(n.type)) continue
      map.set(n.name, {
        ...n,
        groups: [...(n.groups || [])]
      })
      n.groups?.forEach((g) => groupSet.add(g))
    }

    for (const g of groups) {
      if (!g || g.name === 'GLOBAL') continue
      const isSelector = g.type === 'Selector'
      if (isSelector) groupSet.add(g.name)

      for (const p of g.all || []) {
        if (!p || !p.name || SPECIAL_NAMES.has(p.name.toUpperCase())) continue
        if ('all' in p || (p.type && GROUP_TYPES.has(p.type))) continue

        const histDelay =
          Array.isArray(p.history) && p.history.length > 0
            ? p.history[p.history.length - 1].delay
            : undefined
        const metricDelay = serverMetrics[p.name]?.lastDelay
        const effectiveDelay = histDelay !== undefined ? histDelay : metricDelay

        const existing = map.get(p.name)
        if (existing) {
          if (isSelector && !existing.groups.includes(g.name)) {
            existing.groups.push(g.name)
          }
          if (effectiveDelay !== undefined) {
            existing.delay = effectiveDelay
          }
          if (!('all' in p) && p.serverDescription && !existing.serverDescription) {
            existing.serverDescription = p.serverDescription
          }
        } else {
          map.set(p.name, {
            name: p.name,
            type: p.type || 'Proxy',
            groups: isSelector ? [g.name] : [],
            delay: effectiveDelay,
            serverDescription: !('all' in p) ? p.serverDescription : undefined
          })
        }
      }
    }

    return {
      allNodes: Array.from(map.values()),
      selectorGroupNames: Array.from(groupSet)
    }
  }, [backendNodes, groups, serverMetrics])

  const saveExclusions = useCallback(
    (next: string[]) => {
      const deduped: string[] = []
      const seen = new Set<string>()
      for (const item of next) {
        const trimmed = item.trim()
        if (!trimmed) continue
        const norm = trimmed.normalize('NFC')
        if (!seen.has(norm)) {
          seen.add(norm)
          deduped.push(trimmed)
        }
      }
      setLocalExcluded(deduped)
      void patchAppConfig({ autoSelectExcludedServers: deduped })
    },
    [patchAppConfig]
  )

  const toggleServer = useCallback(
    (serverName: string) => {
      const normTarget = serverName.trim().normalize('NFC')
      const exists = localExcluded.some((s) => s.trim().normalize('NFC') === normTarget)
      if (exists) {
        saveExclusions(localExcluded.filter((s) => s.trim().normalize('NFC') !== normTarget))
      } else {
        saveExclusions([...localExcluded, serverName])
      }
    },
    [localExcluded, saveExclusions]
  )

  const activeNormalizedSet = useMemo(() => {
    return new Set(allNodes.map((n) => n.name.trim().normalize('NFC')))
  }, [allNodes])

  const orphanedServers = useMemo(() => {
    return localExcluded.filter((s) => !activeNormalizedSet.has(s.trim().normalize('NFC')))
  }, [localExcluded, activeNormalizedSet])

  const activeExcludedCount = useMemo(() => {
    return allNodes.filter((n) => isExactServerExcluded(n.name, localExcluded)).length
  }, [allNodes, localExcluded])

  const filteredNodes = useMemo(() => {
    return allNodes.filter((node) => {
      if (selectedGroup !== '__all__' && !node.groups.includes(selectedGroup)) {
        return false
      }
      const exactExcluded = isExactServerExcluded(node.name, localExcluded)
      if (tab === 'excluded' && !exactExcluded) {
        return false
      }
      if (search.trim()) {
        const { displayName, countryCode } = parseServerNode(node.name)
        const q = search.trim()
        return (
          includesIgnoreCase(node.name, q) ||
          includesIgnoreCase(displayName, q) ||
          includesIgnoreCase(countryCode, q) ||
          includesIgnoreCase(node.serverDescription || node.type, q)
        )
      }
      return true
    })
  }, [allNodes, selectedGroup, tab, localExcluded, search])

  // Detect any Selector group where 100% of available servers are excluded
  const exhaustedGroups = useMemo(() => {
    if (allNodes.length === 0) return []
    const bad: string[] = []
    for (const gName of selectorGroupNames) {
      const groupMembers = allNodes.filter((n) => n.groups.includes(gName))
      if (groupMembers.length === 0) continue
      const allBlocked = groupMembers.every(
        (n) =>
          isExactServerExcluded(n.name, localExcluded) ||
          isPatternServerExcluded(n.name, autoSelectExcludePatterns)
      )
      if (allBlocked) {
        bad.push(gName)
      }
    }
    return bad
  }, [allNodes, selectorGroupNames, localExcluded, autoSelectExcludePatterns])

  const unexcludedInFilteredCount = useMemo(() => {
    return filteredNodes.filter((n) => !isExactServerExcluded(n.name, localExcluded)).length
  }, [filteredNodes, localExcluded])

  const handleExcludeFiltered = (): void => {
    const additions = filteredNodes.map((n) => n.name)
    saveExclusions([...localExcluded, ...additions])
  }

  const handleClearAll = (): void => {
    saveExclusions([])
  }

  const handleClearOrphaned = (): void => {
    saveExclusions(localExcluded.filter((s) => activeNormalizedSet.has(s.trim().normalize('NFC'))))
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
    >
      <DialogContent className="flag-emoji sm:max-w-2xl max-h-[calc(100vh-80px)] flex flex-col min-h-0 gap-3.5">
        <DialogHeader className="pb-0">
          <DialogTitle className="flex items-center gap-2">
            <ZapOff className="size-4.5 text-rose-400" />
            <span>{t('autoSelect.modalTitle', 'Исключение серверов из автоподбора')}</span>
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {t(
              'autoSelect.modalDesc',
              'Отмеченные серверы никогда не будут выбраны автоматически или аварийным сторожем, но вы всегда можете подключиться к ним вручную.'
            )}
          </DialogDescription>
        </DialogHeader>

        {/* Search + Filter Controls */}
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="size-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('autoSelect.searchPlaceholder', 'Поиск по названию или стране...')}
                className="w-full pl-8 pr-8 py-1.5 text-xs rounded-lg bg-black/[0.03] dark:bg-white/[0.04] border border-border/70 dark:border-white/[0.08] text-foreground focus:outline-none focus:border-emerald-500/60 transition-colors"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center rounded-lg p-0.5 bg-black/[0.04] dark:bg-white/[0.04] border border-border/60 dark:border-white/[0.08]">
              <button
                type="button"
                onClick={() => setTab('all')}
                className={cn(
                  'px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer',
                  tab === 'all'
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t('autoSelect.tabAll', {
                  count: allNodes.length,
                  defaultValue: `Все (${allNodes.length})`
                })}
              </button>
              <button
                type="button"
                onClick={() => setTab('excluded')}
                className={cn(
                  'px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer',
                  tab === 'excluded'
                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t('autoSelect.tabExcluded', {
                  count: activeExcludedCount,
                  defaultValue: `Исключённые (${activeExcludedCount})`
                })}
              </button>
            </div>
          </div>

          {/* Group filter bar if multiple Selector groups exist */}
          {selectorGroupNames.length > 1 && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 custom-scrollbar">
              <button
                type="button"
                onClick={() => setSelectedGroup('__all__')}
                className={cn(
                  'px-2.5 py-1 rounded-md text-[11px] font-medium border whitespace-nowrap cursor-pointer transition-colors',
                  selectedGroup === '__all__'
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-600 dark:text-emerald-400'
                    : 'bg-black/[0.02] dark:bg-white/[0.03] border-border/50 dark:border-white/[0.06] text-muted-foreground hover:text-foreground'
                )}
              >
                {t('autoSelect.allGroupsFilter', 'Все группы')}
              </button>
              {selectorGroupNames.map((gName) => (
                <button
                  key={gName}
                  type="button"
                  onClick={() => setSelectedGroup(gName)}
                  className={cn(
                    'px-2.5 py-1 rounded-md text-[11px] font-medium border whitespace-nowrap cursor-pointer transition-colors',
                    selectedGroup === gName
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-600 dark:text-emerald-400'
                      : 'bg-black/[0.02] dark:bg-white/[0.03] border-border/50 dark:border-white/[0.06] text-muted-foreground hover:text-foreground'
                  )}
                >
                  {gName}
                </button>
              ))}
            </div>
          )}

          {/* Quick batch actions */}
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-[11px] text-muted-foreground">
              {t('autoSelect.selectedCount', {
                count: localExcluded.length,
                defaultValue: `Выбрано: ${localExcluded.length}`
              })}
            </span>
            <div className="flex items-center gap-2">
              {search.trim().length > 0 && unexcludedInFilteredCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-[11px] gap-1.5"
                  onClick={handleExcludeFiltered}
                >
                  <ListChecks className="size-3.5" />
                  {t('autoSelect.excludeFiltered', 'Исключить найденные')}
                </Button>
              )}
              {localExcluded.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2.5 text-[11px] gap-1 text-rose-500 hover:text-rose-400 hover:bg-rose-500/10"
                  onClick={handleClearAll}
                >
                  <Trash2 className="size-3" />
                  {t('autoSelect.clearAll', 'Очистить все')}
                </Button>
              )}
            </div>
          </div>
        </div>

        {/* Exhausted group warning */}
        {exhaustedGroups.length > 0 && (
          <div className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <AlertTriangle className="size-4 shrink-0 mt-0.5 text-amber-500" />
            <span>
              {t('autoSelect.allGroupExcludedWarn', {
                group: exhaustedGroups.join(', '),
                defaultValue: `Внимание: в группе [${exhaustedGroups.join(', ')}] исключены все серверы — автоподбор не сможет переключать узлы.`
              })}
            </span>
          </div>
        )}

        {/* Scrollable Server List */}
        <div className="flex-1 overflow-y-auto min-h-[200px] max-h-[340px] pr-1 flex flex-col gap-1 custom-scrollbar">
          {filteredNodes.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 text-center text-xs text-muted-foreground border border-dashed border-border/60 dark:border-white/[0.08] rounded-xl">
              {t('autoSelect.noServersFound', 'Серверы не найдены')}
            </div>
          ) : (
            filteredNodes.map((node) => {
              const isExact = isExactServerExcluded(node.name, localExcluded)
              const isByPattern = isPatternServerExcluded(node.name, autoSelectExcludePatterns)
              const { countryCode, displayName } = parseServerNode(node.name)
              const delay = node.delay !== undefined ? node.delay : -1

              return (
                <div
                  key={node.name}
                  onClick={() => toggleServer(node.name)}
                  className={cn(
                    'flex items-center justify-between gap-3 px-3 py-2 rounded-xl border cursor-pointer transition-all select-none',
                    isExact
                      ? 'bg-rose-500/[0.08] border-rose-500/30 hover:bg-rose-500/[0.12]'
                      : 'bg-black/[0.015] dark:bg-white/[0.02] border-border/50 dark:border-white/[0.06] hover:bg-black/[0.04] dark:hover:bg-white/[0.05]'
                  )}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Checkbox
                      checked={isExact}
                      onCheckedChange={() => toggleServer(node.name)}
                      onClick={(e) => e.stopPropagation()}
                      className={cn(
                        isExact &&
                          'data-[state=checked]:bg-rose-500 data-[state=checked]:border-rose-500 data-[state=checked]:text-white'
                      )}
                    />
                    <CountryFlag countryCode={countryCode} />
                    <div className="flex flex-col min-w-0">
                      <span className="text-xs font-medium text-foreground truncate" title={node.name}>
                        {displayName}
                      </span>
                      {displayName !== node.name && (
                        <span className="text-[10px] text-muted-foreground truncate">
                          {node.name}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {isByPattern && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-400">
                        {t('autoSelect.matchedByPattern', 'по слову')}
                      </span>
                    )}
                    <span className="srv-badge font-mono text-[10px]">
                      {node.serverDescription || node.type}
                    </span>
                    {delay >= 0 && (
                      <span
                        className={cn(
                          'ping-tag font-mono text-[10px] px-2 py-0.5',
                          getPingClass(delay)
                        )}
                      >
                        {delay === 0 ? 'Timeout' : `${delay} ms`}
                      </span>
                    )}
                  </div>
                </div>
              )
            })
          )}

          {/* Saved servers not present in the active profile */}
          {orphanedServers.length > 0 && (
            <div className="mt-3 pt-2.5 border-t border-border/60 dark:border-white/[0.08] flex flex-col gap-1.5">
              <div className="flex items-center justify-between px-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t('autoSelect.orphanedSection', {
                    count: orphanedServers.length,
                    defaultValue: `Сохранённые из других подписок / недоступные (${orphanedServers.length})`
                  })}
                </span>
                <button
                  type="button"
                  onClick={handleClearOrphaned}
                  className="text-[11px] text-rose-500 hover:text-rose-400 cursor-pointer"
                >
                  {t('autoSelect.clearOrphaned', 'Удалить неактивные')}
                </button>
              </div>
              {orphanedServers.map((savedName) => {
                const { countryCode, displayName } = parseServerNode(savedName)
                return (
                  <div
                    key={savedName}
                    onClick={() => toggleServer(savedName)}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg border border-dashed border-rose-500/25 bg-rose-500/[0.04] opacity-80 hover:opacity-100 cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Checkbox
                        checked={true}
                        onCheckedChange={() => toggleServer(savedName)}
                        onClick={(e) => e.stopPropagation()}
                        className="data-[state=checked]:bg-rose-500 data-[state=checked]:border-rose-500 data-[state=checked]:text-white"
                      />
                      <CountryFlag countryCode={countryCode} />
                      <span className="text-xs truncate text-muted-foreground" title={savedName}>
                        {displayName}
                      </span>
                    </div>
                    <X className="size-3.5 text-muted-foreground hover:text-rose-400 shrink-0" />
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <DialogFooter className="pt-1">
          <DialogClose asChild>
            <Button size="sm" variant="outline">
              {t('common.close', 'Закрыть')}
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default ExcludedServersModal
