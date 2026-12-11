import { MANAGED_XRAY_SUBSCRIPTIONS_CHANGED } from '@/lib/xray-subscription-config'
import { XraySubscriptions as ManagedXraySubscriptions } from './components/modals/ManagedXraySubscriptions'
import { readXrayOutbounds, updateOwnedXrayNode, XRAY_SUBSCRIPTION_PREFIX, type SubscriptionResponse } from '@/lib/xray-subscription-config'
import { AnimatePresence, motion } from 'framer-motion'
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { LoginForm } from './components/auth/Login'
import type { CodeMirrorRef } from './components/configuration/CodeMirror'
import { ConfigPanel } from './components/configuration/ConfigPanel'
import { DashboardHeader } from './components/dashboard/DashboardHeader'
import { DashboardHome } from './components/dashboard/DashboardHome'
import { DashboardNavigation } from './components/dashboard/DashboardNavigation'
import { SystemMonitor } from './components/dashboard/SystemMonitor'
import type { DashboardSection, WorkspaceSection } from './components/dashboard/types'
import { ImportModal } from './components/modals/AddOutbound'
import { CommentsWarningModal } from './components/modals/CommentsWarning'
import { CoreManageModal } from './components/modals/CoreManagement'
import { GeoScanModal } from './components/modals/GeoScan'
import { GeoBrowseModal } from './components/modals/GeoBrowse'
import { ImportAmneziaModal } from './components/modals/ImportAmnezia'
import { RouteTesterModal } from './components/modals/RouteTester'
import { SettingsPage } from './components/modals/Settings'
import { TemplateModal } from './components/modals/Templates'
import { XraySubscriptionsModal } from './components/modals/XraySubscriptions'
import { Toaster } from './components/ui/toast'
import { apiCall, capitalize } from './lib/api'
import { resolveAuthState, type AuthState } from './lib/auth-state.mjs'
import { useLazyMount } from './lib/loader'
import { listMihomoTakenNames, replaceMihomoProvider, replaceMihomoProxy } from './lib/mihomoReplace'
import { applyRoutersFromSettings, refreshAllOnline } from './lib/multi-routers/actions'
import { LOCAL_ROUTER_ID, ONLINE_PING_INTERVAL_MS, routerId } from './lib/multi-routers/model'
import { useRoutersStore } from './lib/multi-routers/store'
import {
  fetchClashProxies,
  fetchClashRuleProviders,
  fetchPingHistory,
  getAppState,
  syncClashApiPort,
  useAppActions,
  useCurrentCore,
  useModalContext,
  useSettings,
} from './lib/store'
import { applyEmojiFont, applyTheme, applyThemePreferences, THEME_MEDIA_QUERY } from './lib/theme'
import {
  DEFAULT_PING_TEST_TIMEOUT,
  DEFAULT_PING_TEST_URL,
  type Config,
  type EmojiFont,
  type ThemeAccent,
  type ThemeContrast,
  type ThemeMode,
  type ThemeMotion,
  type ThemeRadius,
  type ThemeScale,
} from './lib/types'
import { parseClashApiCredentials } from './lib/utils'
import { parseXraySubscriptionResponse, planXraySubscription, readSubscriptions, updateXrayOutbounds } from './lib/xray-subscription-config'
import { parse as parseJsonc } from 'jsonc-parser'

const PluginsPage = lazy(() => import('./components/dashboard/PluginsPage').then((module) => ({ default: module.PluginsPage })))

function useThemeMode(theme: ThemeMode) {
  useEffect(() => {
    applyTheme(theme)
    if (theme !== 'auto') return

    const media = window.matchMedia(THEME_MEDIA_QUERY)
    const syncTheme = () => applyTheme('auto')

    media.addEventListener('change', syncTheme)
    return () => media.removeEventListener('change', syncTheme)
  }, [theme])
}

function useEmojiFont(font: EmojiFont) {
  useEffect(() => {
    applyEmojiFont(font)
  }, [font])
}

function useThemePreferences(
  themeAccent: ThemeAccent,
  themeScale: ThemeScale,
  themeRadius: ThemeRadius,
  themeContrast: ThemeContrast,
  themeMotion: ThemeMotion
) {
  useEffect(() => {
    applyThemePreferences({ themeAccent, themeScale, themeRadius, themeContrast, themeMotion })
  }, [themeAccent, themeScale, themeRadius, themeContrast, themeMotion])
}

interface ModalManagerProps {
  onSwitchCore: (core: string) => void
  onGenerate: (uri: string, excludeName?: string) => { content: string; type: string } | null
  onAddToConfig: (content: string, type: string, position: 'start' | 'end') => void
  onReplace: (kind: 'proxy' | 'provider', content: string, oldName: string, renameRefs: boolean) => void
  onImportTemplate: (url: string) => Promise<void>
}

const ModalManager = memo(function ModalManager({
  onSwitchCore,
  onGenerate,
  onAddToConfig,
  onReplace,
  onImportTemplate,
}: ModalManagerProps) {
  const { modals } = useModalContext()

  const mountCommentsWarning = useLazyMount(modals.showCommentsWarningModal)
  const mountCoreManage = useLazyMount(modals.showCoreManageModal)
  const mountImport = useLazyMount(modals.showImportModal)
  const mountXraySubscriptions = useLazyMount(modals.showXraySubscriptionsModal)
  const mountAmneziaImport = useLazyMount(modals.showImportAmneziaModal)
  const mountTemplate = useLazyMount(modals.showTemplateModal)
  const mountGeoScan = useLazyMount(modals.showGeoScanModal)
  const mountGeoBrowse = useLazyMount(modals.showGeoBrowseModal)
  const mountRouteTest = useLazyMount(modals.showRouteTestModal)

  return (
    <>
      {mountCommentsWarning && <CommentsWarningModal />}
      {mountCoreManage && <CoreManageModal onSwitchCore={onSwitchCore} />}
      {mountImport && <ImportModal onGenerate={onGenerate} onAddToConfig={onAddToConfig} onReplace={onReplace} />}
      {mountXraySubscriptions && <XraySubscriptionsModal />}
      {mountAmneziaImport && <ImportAmneziaModal onAddToConfig={onAddToConfig} />}
      {mountTemplate && <TemplateModal onImport={onImportTemplate} />}
      {mountGeoScan && <GeoScanModal />}
      {mountGeoBrowse && <GeoBrowseModal />}
      {mountRouteTest && <RouteTesterModal />}
    </>
  )
})

function AppContent({ onLogout }: { onLogout: () => void }) {
  const { dispatch, showToast } = useAppActions()
  const multiRouter = useSettings((s) => s.multiRouter)
  const guiOutbounds = useSettings((s) => s.guiOutbounds)
  const activeCore = useCurrentCore()
  const [subscriptionsOpen, setSubscriptionsOpen] = useState(false)
  const mountSubscriptions = useLazyMount(subscriptionsOpen)
  const editorRef = useRef<CodeMirrorRef | null>(null)
  const [dashboardPanel, setDashboardPanel] = useState<DashboardSection>('home')
  const configActionsRef = useRef<{ switchTab: (index: number) => void; getActiveIndex: () => number }>({
    switchTab: () => {},
    getActiveIndex: () => 0,
  })

  useEffect(() => {
    document.documentElement.classList.add('app-shell')
    if (window.matchMedia('(max-width: 767px)').matches) window.scrollTo(0, 0)
    return () => document.documentElement.classList.remove('app-shell')
  }, [])

  const checkStatus = useCallback(async () => {
    const data = await apiCall<any>('GET', 'control')
    if (!data.success) return null
    const currentCore = data.currentCore || 'xray'
    dispatch({
      type: 'SET_CORE_INFO',
      currentCore,
      coreVersions: getAppState().coreVersions,
      availableCores: data.cores || [],
    })
    dispatch({ type: 'SET_SERVICE_STATUS', status: data.running ? 'running' : 'stopped' })
    return currentCore
  }, [dispatch])

  const loadConfigs = useCallback(
    async (core?: string, skipProxies = false, silent = false, preserveDrafts = false): Promise<Config[]> => {
      if (!silent) dispatch({ type: 'SET_CONFIGS_LOADING', loading: true })
      try {
        const result = await apiCall<any>('GET', core ? `configs?core=${core}` : 'configs')
        if (result.success && result.configs) {
          if (preserveDrafts) {
            const current = getAppState()
            if (current.currentCore !== core || current.configs.some((config) => config.isDirty)) return []
          }
          const configs: Config[] = result.configs.map((c: any) => ({ ...c, savedContent: c.content, isDirty: false }))
          if (Array.isArray(result.hidden_files)) {
            dispatch({ type: 'SET_SETTINGS', settings: { hiddenConfigFiles: result.hidden_files } })
          }
          dispatch({ type: 'SET_CONFIGS', configs })
          const yamlConfig = configs.find((c: any) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')
          const { port, secret, unix } = yamlConfig
            ? parseClashApiCredentials(yamlConfig.content)
            : { port: null, secret: null, unix: null }
          dispatch({ type: 'SET_DASHBOARD_PORT', port, secret, unix } as any)
          const appState = getAppState()
          const activeCores = core ?? appState.currentCore
          if ((port || unix) && activeCores === 'mihomo' && !skipProxies && appState.serviceStatus === 'running') {
            fetchClashProxies(port ?? '', secret, false, unix)
            fetchClashRuleProviders(port ?? '', secret, unix)
          }
          return configs
        } else {
          if (!silent) dispatch({ type: 'SET_CONFIGS_LOADING', loading: false })
          showToast('Не удалось загрузить конфигурации', 'error')
        }
      } catch (e: any) {
        if (!silent) dispatch({ type: 'SET_CONFIGS_LOADING', loading: false })
        showToast(`${e.message}`, 'error')
      }
      return []
    },
    [dispatch, showToast]
  )

  useEffect(() => {
    const refreshManagedConfigs = () => {
      if (getAppState().currentCore === 'xray' && !getAppState().configs.some((config) => config.isDirty)) {
        void loadConfigs('xray', false, true, true)
      }
    }
    window.addEventListener(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED, refreshManagedConfigs)
    return () => window.removeEventListener(MANAGED_XRAY_SUBSCRIPTIONS_CHANGED, refreshManagedConfigs)
  }, [loadConfigs])

  useEffect(() => {
    const loadSettings = async () => {
      const data = await apiCall<any>('GET', 'settings')
      if (data.success) {
        dispatch({
          type: 'SET_SETTINGS',
          settings: {
            autoApply: data.gui.auto_apply,
            guiRouting: data.gui.routing,
            guiOutbounds: data.gui.outbounds ?? false,
            guiLog: data.gui.log,
            configHistoryMaxSnapshots: data.config_history?.max_snapshots ?? 0,
            pingTestUrl: data.clash_api?.ping_url ?? DEFAULT_PING_TEST_URL,
            pingTestTimeout: data.clash_api?.ping_timeout ?? DEFAULT_PING_TEST_TIMEOUT,
            showSourceName: data.clash_api?.show_source_name ?? false,
            closeConnectionsOnApply: data.clash_api?.close_connections_on_apply ?? false,
            mobileLayout: data.clash_api?.mobile_layout ?? true,
            pingMode: data.clash_api?.ping_mode ?? 'double_keep_alive',
            hideUnavailableProxies: data.clash_api?.hide_unavailable_proxies ?? false,
            hideUnavailableProxiesCounter: data.clash_api?.hide_unavailable_proxies_counter ?? 3,
            proxySortOrder: data.clash_api?.proxy_sort_order ?? 'default',
            autoDns: data.clash_api?.auto_dns ?? 'disabled',
            timezone: data.log.timezone,
            authEnabled: !!data.auth?.enabled,
            multiRouter: data.plugins?.multi_router ?? false,
            appendConfigPathsXray: data.append_config_paths?.xray ?? [],
            appendConfigPathsMihomo: data.append_config_paths?.mihomo ?? [],
            hiddenConfigFiles: data.ui?.hidden_files ?? [],
            rebootScheduleEnabled: data.reboot_schedule?.enabled ?? false,
            rebootScheduleTime: data.reboot_schedule?.time ?? '04:00',
            rebootScheduleWeekdays: data.reboot_schedule?.weekdays ?? [1, 2, 3, 4, 5, 6, 7],
            telegramBotEnabled: data.telegram_bot?.enabled ?? false,
            telegramBotTokenConfigured: data.telegram_bot?.token_configured ?? false,
            telegramBotTokenHint: data.telegram_bot?.token_hint ?? '',
            telegramBotAllowedChatIds: data.telegram_bot?.allowed_chat_ids ?? [],
            telegramBotPanelUrl: data.telegram_bot?.panel_url ?? '',
            telegramBotRouteMode: data.telegram_bot?.route_mode ?? 'direct',
            telegramBotSubscriptionId: data.telegram_bot?.subscription_id ?? '',
            telegramBotServerTag: data.telegram_bot?.server_tag ?? '',
            telegramBotNotifyServiceEvents: data.telegram_bot?.notify_service_events ?? true,
          },
        })
        if (Array.isArray(data.plugins?.routers)) {
          applyRoutersFromSettings(data.plugins.routers)
        }
      }
    }

    const init = async () => {
      try {
        await loadSettings()
        const currentCore = await checkStatus()
        if (currentCore) loadConfigs(currentCore)
      } catch {
        showToast('Ошибка инициализации', 'error')
      }
    }

    init()
  }, [checkStatus, loadConfigs, dispatch, showToast])

  useEffect(() => {
    if (activeCore === 'xray' && guiOutbounds) fetchPingHistory()
  }, [activeCore, guiOutbounds])

  const onlineTargetsKey = useRoutersStore((s) => [LOCAL_ROUTER_ID, ...s.routers.map(routerId)].join('|'))
  useEffect(() => {
    if (!multiRouter) return
    const refreshVisibleRouters = () => {
      if (!document.hidden) void refreshAllOnline()
    }
    refreshVisibleRouters()
    const timer = setInterval(refreshVisibleRouters, ONLINE_PING_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [onlineTargetsKey, multiRouter])

  const switchCore = useCallback(
    async (core: string) => {
      const appState = getAppState()
      if (core === appState.currentCore) {
        showToast('Это ядро уже активно', 'error')
        return
      }
      dispatch({ type: 'SHOW_MODAL', modal: 'showCoreManageModal', show: false })
      dispatch({ type: 'SET_SERVICE_STATUS', status: 'pending', pendingText: 'Переключение...' })
      const configs = await loadConfigs(core, true)
      const mihomoYamlEmpty =
        core === 'mihomo' && !configs.find((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')?.content.trim()
      const result = await apiCall<any>('POST', 'control', { action: 'switchCore', core })
      showToast(result.success ? `Ядро изменено на ${capitalize(core)}` : `Ошибка: ${result.error}`, result.success ? 'success' : 'error')
      const data = await apiCall<any>('GET', 'control')
      if (data.success) {
        dispatch({
          type: 'SET_CORE_INFO',
          currentCore: data.currentCore,
          coreVersions: getAppState().coreVersions,
          availableCores: data.cores,
        })
        dispatch({ type: 'SET_SERVICE_STATUS', status: data.running ? 'running' : 'stopped' })
        if (result.success && mihomoYamlEmpty) await loadConfigs(core)
        else if (result.success) syncClashApiPort(200)
      }
    },
    [dispatch, showToast, loadConfigs]
  )

  const generateConfig = useCallback((uri: string, excludeName?: string) => {
    const appState = getAppState()
    const currentCore = appState.currentCore
    let existingConfig = editorRef.current?.getValue() ?? ''
    if (currentCore === 'mihomo') {
      const yamlConfig = appState.configs.find((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')
      existingConfig = yamlConfig ? yamlConfig.content : existingConfig
    }
    // При замене прокси (excludeName) передаём точный список занятых имён вместо substring-хака над текстом
    // конфига — иначе "hk" вырезался бы и из "hk-2", "hk.example.com" и т.п.
    const existingParam: string | string[] = excludeName
      ? listMihomoTakenNames(existingConfig).filter((n) => n !== excludeName)
      : existingConfig
    if (typeof (window as any).generateConfigForCore === 'function')
      return (window as any).generateConfigForCore(uri, currentCore, existingParam)
    throw new Error('Parser not loaded')
  }, [])

  const importTemplate = useCallback(
    async (url: string) => {
      const appState = getAppState()
      const activeIndex = configActionsRef.current.getActiveIndex()
      let targetIndex = activeIndex
      if (appState.currentCore === 'mihomo') {
        targetIndex = appState.configs.findIndex((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')
        if (targetIndex === -1) throw new Error('Файл config.yaml не найден')
      }
      if (appState.configs[targetIndex]?.isDirty && !confirm('Несохраненные изменения будут потеряны. Продолжить?'))
        throw new Error('Отменено')
      const res = await fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const content = await res.text()
      if (targetIndex !== activeIndex) configActionsRef.current.switchTab(targetIndex)
      setTimeout(() => {
        if (!editorRef.current) return
        editorRef.current.setValue(content)
        dispatch({ type: 'UPDATE_CONFIG_DIRTY', index: targetIndex, isDirty: true, content })
        showToast('Шаблон импортирован')
      }, 0)
    },
    [dispatch, showToast]
  )

  const addToConfig = useCallback(
    (generated: string, type: string, position: 'start' | 'end') => {
      const appState = getAppState()
      const core = appState.currentCore
      let targetIndex = configActionsRef.current.getActiveIndex()

      if (core === 'mihomo') {
        targetIndex = appState.configs.findIndex((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')
        if (targetIndex === -1) {
          showToast('Файл config.yaml не найден', 'error')
          return
        }
      } else {
        try {
          try {
            const obj = parseJsonc(appState.configs[targetIndex].content)
            if (!Array.isArray(obj.outbounds)) throw new Error()
          } catch {
            targetIndex = appState.configs.findIndex((cfg) => {
              try {
                return Array.isArray(parseJsonc(cfg.content).outbounds)
              } catch {
                return false
              }
            })
            if (targetIndex === -1) {
              showToast('Массив outbounds не найден', 'error')
              return
            }
          }
        } catch (e: any) {
          showToast(`${e.message}`, 'error')
          return
        }
      }

      if (targetIndex !== configActionsRef.current.getActiveIndex()) configActionsRef.current.switchTab(targetIndex)

      setTimeout(() => {
        const editorWrapper = editorRef.current
        if (!editorWrapper) return
        let current = editorWrapper.getValue()
        const lineAtOffset = (text: string, offset: number) => text.slice(0, Math.min(offset, text.length)).split('\n').length
        const scrollToLine = (line: number) => setTimeout(() => editorWrapper.revealLine(Math.max(1, line)), 0)
        const insertAtOffset = (offset: number, text: string, scrollLine?: number) => {
          editorWrapper.replaceRange(offset, offset, text)
          scrollToLine(scrollLine ?? editorWrapper.offsetToLineColumn(offset).lineNumber)
        }

        if (core === 'mihomo') {
          const marker = type === 'proxy' ? 'proxies:' : 'proxy-providers:'
          const markerRegex = new RegExp(`^${marker}(.*)$`, 'm')
          const markerMatch = current.match(markerRegex)

          if (!markerMatch) {
            const eofStr = current.endsWith('\n') ? '' : '\n'
            const insertPos = current.length
            const targetLine = lineAtOffset(current, insertPos) + (eofStr ? 2 : 1)
            insertAtOffset(insertPos, `${eofStr}${marker}\n${generated}\n`, targetLine)
            return
          }

          const markerIdx = markerMatch.index!
          let markerLineEnd = current.indexOf('\n', markerIdx)
          if (markerLineEnd === -1) markerLineEnd = current.length
          else markerLineEnd += 1

          const lineContent = markerMatch[1].trim()
          if (lineContent === '[]' || lineContent === 'null') {
            const pre = current.slice(0, markerIdx)
            const post = current.slice(markerLineEnd)
            current = pre + marker + '\n' + post
            editorWrapper.replaceAll(current)
            markerLineEnd = markerIdx + marker.length + 1
          }

          if (position === 'start') {
            const line = lineAtOffset(current, markerLineEnd)
            insertAtOffset(markerLineEnd, generated + '\n', line)
          } else {
            const afterMarker = markerLineEnd
            const nextKeyMatch = current.slice(afterMarker).search(/^[a-zA-Z0-9_-]+:/m)
            const insertOffset = nextKeyMatch === -1 ? current.length : afterMarker + nextKeyMatch
            let textToInsert = generated + '\n'

            let targetLine = lineAtOffset(current, insertOffset)

            if (nextKeyMatch === -1 && !current.endsWith('\n')) {
              textToInsert = '\n' + textToInsert
              targetLine += 1
            }

            insertAtOffset(insertOffset, textToInsert, targetLine)
          }
        } else {
          try {
            const obj = parseJsonc(current)
            if (position === 'start') obj.outbounds.unshift(JSON.parse(generated))
            else obj.outbounds.push(JSON.parse(generated))
            editorWrapper.replaceAll(JSON.stringify(obj, null, 2))
            scrollToLine(position === 'start' ? 1 : editorWrapper.getLineCount())
          } catch (e: any) {
            showToast(`Ошибка парсинга: ${e.message}`, 'error')
          }
        }
      }, 150)
    },
    [showToast]
  )

  const importXraySubscription = useCallback(
    (file: string, expected: unknown[], outbounds: unknown[]) => {
      const appState = getAppState()
      const index = appState.configs.findIndex((config) => config.file === file)
      if (index < 0 || appState.currentCore !== 'xray') {
        showToast('Конфигурация Xray больше не открыта', 'error')
        return false
      }
      const config = appState.configs[index]
      const editor = configActionsRef.current.getActiveIndex() === index ? editorRef.current : null
      const current = editor?.getValue() ?? config.content
      const content = updateXrayOutbounds(current, expected, outbounds)
      if (content === null) {
        showToast('Конфигурация изменилась или содержит ошибку. Обновите предпросмотр.', 'warning')
        return false
      }
      if (editor) editor.replaceAll(content)
      else dispatch({ type: 'UPDATE_CONFIG_DIRTY', index, content, isDirty: content !== config.savedContent })
      return true
    },
    [dispatch, showToast]
  )

  useEffect(() => {
    let disposed = false
    let running = false
    const attempts = new Map<string, number>()

    async function refreshSubscriptions() {
      const current = getAppState()
      if (running || current.currentCore !== 'xray' || document.visibilityState !== 'visible') return
      running = true
      try {
        for (const config of current.configs) {
          const key = XRAY_SUBSCRIPTION_PREFIX + config.file
          for (const subscription of readSubscriptions(key)) {
            if (disposed || getAppState().currentCore !== 'xray') return
            if (!subscription.intervalSeconds || !Object.keys(subscription.nodes).length) continue
            const id = key + ':' + subscription.url
            const period = subscription.intervalSeconds * 1000
            if (Date.now() - Math.max(subscription.refreshedAt ?? 0, attempts.get(id) ?? 0) < period) continue
            attempts.set(id, Date.now())
            try {
              const result = await apiCall<SubscriptionResponse>(
                'POST',
                'xray/subscriptions/fetch',
                { url: subscription.url, headers: subscription.headers },
                { timeoutMs: 25000 }
              )
              if (disposed || getAppState().currentCore !== 'xray') return
              const parsed = parseXraySubscriptionResponse(result)
              if (!parsed.ok || !parsed.nodes.length) continue
              const saved = readSubscriptions(key)
              const currentSubscription = saved.find((entry) => entry.url === subscription.url)
              if (JSON.stringify(currentSubscription) !== JSON.stringify(subscription)) continue

              const latest = getAppState().configs.find((entry) => entry.file === config.file)
              const expected = latest && readXrayOutbounds(latest.content)
              if (!latest || !expected) continue
              const plan = planXraySubscription(parsed.nodes, expected, subscription.nodes)
              const replacements = new Map(plan.nodes.filter((node) => plan.replacements.has(node.tag)).map((node) => [node.tag, node]))
              const updated = expected.map((node) => replacements.get(node.tag) ?? node)
              if (JSON.stringify(updated) !== JSON.stringify(expected) && !importXraySubscription(config.file, expected, updated)) continue

              const savedOutbounds = readXrayOutbounds(latest.savedContent) ?? []
              const savedByTag = new Map(savedOutbounds.map((node) => [node.tag, node]))
              const nodes = Object.fromEntries(
                Object.entries(subscription.nodes).map(([identity, entries]) => [
                  identity,
                  entries.map((entry) => {
                    const node = replacements.get(entry.tag)
                    return node ? updateOwnedXrayNode(entry, node, savedByTag.get(entry.tag)) : entry
                  }),
                ])
              )
              localStorage.setItem(
                key,
                JSON.stringify(
                  saved.map((entry) =>
                    entry.url === subscription.url
                      ? { ...entry, nodes, usage: result.usage ?? entry.usage, refreshedAt: Date.now() }
                      : entry
                  )
                )
              )
            } catch {
              // Preserve the draft and retry at the next scheduled interval.
            }
          }
        }
      } finally {
        running = false
      }
    }

    let timer: number | undefined
    void apiCall<{ success: boolean }>('GET', 'xray/subscriptions')
      .then((result) => {
        if (!disposed && !result.success) timer = window.setInterval(() => void refreshSubscriptions(), 60000)
      })
      .catch(() => {
        if (!disposed) timer = window.setInterval(() => void refreshSubscriptions(), 60000)
      })
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [importXraySubscription])

  const onReplace = useCallback(
    (kind: 'proxy' | 'provider', content: string, oldName: string, renameRefs: boolean) => {
      const appState = getAppState()
      const targetIndex = appState.configs.findIndex((c) => c.file.endsWith('/config.yaml') || c.file === 'config.yaml')

      if (targetIndex === -1) {
        showToast('Файл config.yaml не найден', 'error')
        return
      }

      if (targetIndex !== configActionsRef.current.getActiveIndex()) configActionsRef.current.switchTab(targetIndex)

      setTimeout(() => {
        const editorWrapper = editorRef.current
        if (!editorWrapper) return
        try {
          const buffer = editorWrapper.getValue()
          const res =
            kind === 'proxy'
              ? replaceMihomoProxy(buffer, oldName, content, { renameRefs })
              : replaceMihomoProvider(buffer, oldName, content, { renameRefs })
          editorWrapper.replaceAll(res.text)
          setTimeout(() => editorWrapper.revealLine(res.line), 0)
          const label = kind === 'proxy' ? 'Прокси' : 'Провайдер'
          const message =
            res.name !== oldName
              ? `${label} «${oldName}» заменён на «${res.name}»${res.refs > 0 ? `, обновлено ссылок: ${res.refs}` : ''}`
              : `${label} «${oldName}» заменён`
          showToast(message)
        } catch (e: any) {
          showToast(e.message, 'error')
        }
      }, 150)
    },
    [showToast]
  )

  const logout = onLogout
  const openModal = useCallback(
    (modal: string) => setTimeout(() => dispatch({ type: 'SHOW_MODAL', modal: modal as any, show: true }), 0),
    [dispatch]
  )

  const openDashboardPanel = (panel: DashboardSection) => {
    setDashboardPanel(panel)
  }

  useEffect(() => {
    const allowed =
      activeCore === 'mihomo'
        ? new Set<DashboardSection>(['home', 'system', 'selectors', 'connections', 'dns', 'plugins', 'config', 'settings'])
        : new Set<DashboardSection>([
            'home',
            'system',
            'subscriptions',
            'routing',
            'connections',
            'firewall',
            'plugins',
            'config',
            'settings',
          ])
    if (!allowed.has(dashboardPanel)) setDashboardPanel('home')
  }, [activeCore, dashboardPanel])

  return (
    <div className="xkeen-dashboard bg-muted dark:bg-background min-h-dvh">
      <DashboardHeader
        onOpenCoreManage={() => openModal('showCoreManageModal')}
        onOpenSettings={() => openDashboardPanel('settings')}
        onRefreshStatus={() => void checkStatus()}
        onLogout={logout}
      />
      <div className="xkeen-dashboard-body">
        <DashboardNavigation active={dashboardPanel} core={activeCore} onNavigate={openDashboardPanel} />
        <main className="xkeen-dashboard-main">
          {dashboardPanel === 'home' ? (
            <DashboardHome onNavigate={openDashboardPanel} />
          ) : dashboardPanel === 'system' ? (
            <SystemMonitor />
          ) : dashboardPanel === 'plugins' ? (
            <Suspense fallback={<div className="xkeen-plugin-empty">Загрузка менеджера плагинов…</div>}>
              <PluginsPage />
            </Suspense>
          ) : dashboardPanel === 'settings' ? (
            <SettingsPage />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-4">
              <ConfigPanel
                dashboardPanel={dashboardPanel as WorkspaceSection}
                editorRef={editorRef}
                configActionsRef={configActionsRef}
                onOpenImport={() => openModal('showImportModal')}
                onOpenXraySubscriptions={() => openModal('showXraySubscriptionsModal')}
                onOpenImportAmnezia={() => openModal('showImportAmneziaModal')}
                onOpenTemplate={() => openModal('showTemplateModal')}
                onOpenManagedXraySubscriptions={() => setSubscriptionsOpen(true)}
                onOpenGeoBrowse={() => openModal('showGeoBrowseModal')}
                onOpenGeoScan={() => openModal('showGeoScanModal')}
                onOpenRouteTest={() => openModal('showRouteTestModal')}
                onOpenBackups={() => openModal('showBackupsModal')}
                onRefreshConfigs={() => loadConfigs(undefined, false, true)}
              />
            </div>
          )}
        </main>
      </div>
      {mountSubscriptions && (
        <ManagedXraySubscriptions open={subscriptionsOpen} onClose={() => setSubscriptionsOpen(false)} onImport={importXraySubscription} />
      )}
      <ModalManager
        onSwitchCore={switchCore}
        onGenerate={generateConfig}
        onAddToConfig={addToConfig}
        onReplace={onReplace}
        onImportTemplate={importTemplate}
      />
    </div>
  )
}

export default function App() {
  const [authState, setAuthState] = useState<AuthState>('loading')
  const [currentPassword, setCurrentPassword] = useState('')
  const theme = useSettings((s) => s.theme)
  const emojiFont = useSettings((s) => s.emojiFont)
  const themeAccent = useSettings((s) => s.themeAccent)
  const themeScale = useSettings((s) => s.themeScale)
  const themeRadius = useSettings((s) => s.themeRadius)
  const themeContrast = useSettings((s) => s.themeContrast)
  const themeMotion = useSettings((s) => s.themeMotion)

  useThemeMode(theme)
  useEmojiFont(emojiFont)
  useThemePreferences(themeAccent, themeScale, themeRadius, themeContrast, themeMotion)

  const refreshAuthState = useCallback((password = '') => {
    return fetch('/api/auth/login', { credentials: 'same-origin' })
      .then((r) => r.json())
      .then((data) => {
        const nextState = resolveAuthState(data)
        if (nextState === 'change') {
          setCurrentPassword(password)
        }
        setAuthState(nextState)
      })
      .catch(() => setAuthState('login'))
  }, [])

  useEffect(() => {
    void refreshAuthState()
  }, [refreshAuthState])

  useEffect(() => {
    const requireAuth = () => setAuthState('login')
    window.addEventListener('xkeen:auth-required', requireAuth)
    return () => window.removeEventListener('xkeen:auth-required', requireAuth)
  }, [])

  const handleLogout = useCallback(async () => {
    await fetch('/api/auth/logout', { method: 'POST' })
    setAuthState('login')
  }, [])

  if (authState === 'loading') return null

  return (
    <Toaster>
      <AnimatePresence mode="wait">
      {authState === 'login' || authState === 'setup' || authState === 'change' ? (
        <motion.div key="login" initial={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }}>
          <LoginForm
            mode={authState}
            initialCurrentPassword={authState === 'change' ? currentPassword : ''}
            onAuth={(password) => {
              if (authState === 'login') void refreshAuthState(password)
              else {
                setCurrentPassword('')
                setAuthState('authenticated')
              }
            }}
          />
        </motion.div>
      ) : (
        <motion.div key="app" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }}>
          <AppContent onLogout={handleLogout} />
        </motion.div>
      )}
      </AnimatePresence>
    </Toaster>
  )
}
