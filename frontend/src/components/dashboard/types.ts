export type DashboardSection =
  'home' | 'system' | 'subscriptions' | 'routing' | 'connections' | 'firewall' | 'selectors' | 'dns' | 'plugins' | 'config' | 'settings'

export type WorkspaceSection = Exclude<DashboardSection, 'home' | 'system' | 'plugins' | 'settings'>
