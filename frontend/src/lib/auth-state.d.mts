export type AuthState = 'loading' | 'login' | 'setup' | 'change' | 'authenticated'

export interface AuthInfo {
  enabled?: boolean
  authenticated?: boolean
  has_password?: boolean
  must_change_password?: boolean
  active_sessions?: number
}

export function resolveAuthState(info: AuthInfo): Exclude<AuthState, 'loading'>
