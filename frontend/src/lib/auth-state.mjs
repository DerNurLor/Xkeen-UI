export function resolveAuthState(info) {
  if (info?.authenticated && info?.must_change_password) return 'change'
  if (!info?.enabled || info?.authenticated) return 'authenticated'
  if (!info?.has_password) return 'setup'
  return 'login'
}
