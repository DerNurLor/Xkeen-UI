import { StatusBar } from '@/components/status/StatusBar'
import { IconShieldCheck } from '@tabler/icons-react'

interface DashboardHeaderProps {
  onOpenCoreManage: () => void
  onOpenSettings: () => void
  onRefreshStatus: () => void
  onLogout: () => void
}

export function DashboardHeader(props: DashboardHeaderProps) {
  return (
    <header className="xkeen-topbar">
      <div className="xkeen-brand" aria-label="XKeen UI">
        <span className="xkeen-brand-symbol">
          <IconShieldCheck size={19} stroke={2.1} />
        </span>
        <span className="xkeen-brand-copy">
          <strong>XKeen</strong>
          <small>Центр управления сетью</small>
        </span>
      </div>
      <StatusBar {...props} />
    </header>
  )
}
