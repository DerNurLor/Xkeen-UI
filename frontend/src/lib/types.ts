export const DEFAULT_PING_TEST_URL = 'http://cp.cloudflare.com/generate_204'
export const DEFAULT_PING_TEST_TIMEOUT = 5000

export type ThemeMode = 'light' | 'dark' | 'auto'
export type ThemeAccent = 'blue' | 'cyan' | 'violet' | 'emerald' | 'rose' | 'amber'
export type ThemeScale = 'compact' | 'comfortable' | 'large'
export type ThemeRadius = 'sharp' | 'soft' | 'round'
export type ThemeContrast = 'normal' | 'high'
export type ThemeMotion = 'system' | 'full' | 'reduced'

export interface Config {
  file: string
  content: string
  savedContent: string
  isDirty: boolean
}

export type ProxySortOrder = 'default' | 'name' | 'ping'

export type PingMode = 'single' | 'double' | 'double_keep_alive'

export type AutoDnsMode = 'disabled' | 'enabled' | 'with_filter'

export type EmojiFont = 'twemoji' | 'notocoloremoji'
export type TelegramRouteMode = 'direct' | 'subscription' | 'server'

export interface AppSettings {
  statusBarStyle: import('./status-bar-style').StatusBarStyle
  statusBarAccentColor: import('./status-bar-style').StatusBarAccentColor
  proxyLabelStyle: import('./proxy-label-style').ProxyLabelStyle
  theme: ThemeMode
  themeAccent: ThemeAccent
  themeScale: ThemeScale
  themeRadius: ThemeRadius
  themeContrast: ThemeContrast
  themeMotion: ThemeMotion
  autoApply: boolean
  guiRouting: boolean
  guiOutbounds: boolean
  guiLog: boolean
  pingTestUrl: string
  pingTestTimeout: number
  showSourceName: boolean
  closeConnectionsOnApply: boolean
  mobileLayout: boolean
  pingMode: PingMode
  hideUnavailableProxies: boolean
  hideUnavailableProxiesCounter: number
  proxySortOrder: ProxySortOrder
  autoDns: AutoDnsMode
  timezone: number
  authEnabled: boolean
  multiRouter: boolean
  appendConfigPathsXray: string[]
  appendConfigPathsMihomo: string[]
  hiddenConfigFiles: string[]
  configHistoryMaxSnapshots: number
  rebootScheduleEnabled: boolean
  rebootScheduleTime: string
  rebootScheduleWeekdays: number[]
  telegramBotEnabled: boolean
  telegramBotTokenConfigured: boolean
  telegramBotTokenHint: string
  telegramBotAllowedChatIds: number[]
  telegramBotPanelUrl: string
  telegramBotRouteMode: TelegramRouteMode
  telegramBotSubscriptionId: string
  telegramBotServerTag: string
  telegramBotNotifyServiceEvents: boolean
  emojiFont: EmojiFont
}

export interface ProxySubscriptionInfo {
  Upload?: number
  Download?: number
  Total?: number
  Expire?: number
}

export interface ProxyProvider {
  name: string
  type: string
  vehicleType: string
  proxies?: Array<unknown>
  updatedAt?: string
  subscriptionInfo?: ProxySubscriptionInfo
}

export interface RuleProvider {
  name: string
  type: string
  vehicleType: string
  ruleCount?: number
  format?: string
  behavior?: string
  updatedAt?: string
}

export type ServiceStatus = 'loading' | 'running' | 'stopped' | 'pending'

export interface ToastAction {
  url: string
}

export interface ToastMessage {
  id: string
  title: string
  body: string
  type: 'success' | 'error' | 'warning'
  persistent?: boolean
  action?: ToastAction
}

export interface ConnectionMetadata {
  network: string
  type: string
  sourceIP: string
  destinationIP: string
  sourcePort: string
  destinationPort: string
  inboundIP: string
  inboundPort: string
  inboundName: string
  host: string
  dnsMode: string
  uid: number
  process: string
  processPath: string
  remoteDestination: string
  sniffHost: string
}

export interface Connection {
  id: string
  metadata: ConnectionMetadata
  upload: number
  download: number
  start: string
  chains: string[]
  providerChains: string[]
  rule: string
  rulePayload: string
}

export interface AppState {
  serviceStatus: ServiceStatus
  pendingText: string
  currentCore: string
  coreVersions: Record<string, string>
  availableCores: string[]
  configs: Config[]
  isConfigsLoading: boolean
  settings: AppSettings
  clashApiPort: string | null
  clashApiSecret: string | null
  clashApiUnix: string | null
  connections: Connection[]
  wsConnected: boolean
  showDirtyModal: boolean
  showCoreManageModal: boolean
  showImportModal: boolean
  showXraySubscriptionsModal: boolean
  showImportAmneziaModal: boolean
  showTemplateModal: boolean
  showSettingsModal: boolean
  showCommentsWarningModal: boolean
  showGeoScanModal: boolean
  showRouteTestModal: boolean
  showBackupsModal: boolean
  toasts: ToastMessage[]
  pendingSaveAction: (() => void) | null
}

export type AppAction =
  | { type: 'SET_SERVICE_STATUS'; status: ServiceStatus; pendingText?: string }
  | {
      type: 'SET_CORE_INFO'
      currentCore: string
      coreVersions: Record<string, string>
      availableCores: string[]
    }
  | { type: 'SET_CONFIGS_LOADING'; loading: boolean }
  | { type: 'SET_CONFIGS'; configs: Config[] }
  | { type: 'UPDATE_CONFIG_DIRTY'; index: number; isDirty: boolean; content?: string }
  | { type: 'SAVE_CONFIG'; index: number; content: string }
  | { type: 'SET_SETTINGS'; settings: Partial<AppSettings> }
  | { type: 'SET_DASHBOARD_PORT'; port: string | null; secret?: string | null; unix?: string | null }
  | { type: 'SET_CONNECTIONS'; connections: Connection[]; wsConnected?: boolean }
  | { type: 'SET_WS_CONNECTED'; connected: boolean }
  | {
      type: 'SHOW_MODAL'
      modal: keyof Pick<
        AppState,
        | 'showDirtyModal'
        | 'showCoreManageModal'
        | 'showImportModal'
        | 'showXraySubscriptionsModal'
        | 'showImportAmneziaModal'
        | 'showTemplateModal'
        | 'showSettingsModal'
        | 'showCommentsWarningModal'
        | 'showGeoScanModal'
        | 'showRouteTestModal'
        | 'showBackupsModal'
      >
      show: boolean
    }
  | { type: 'ADD_TOAST'; toast: ToastMessage }
  | { type: 'REMOVE_TOAST'; id: string }
  | { type: 'SET_PENDING_SAVE_ACTION'; action: (() => void) | null }
