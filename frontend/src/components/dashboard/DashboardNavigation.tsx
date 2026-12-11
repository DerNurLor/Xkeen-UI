import {
  IconActivity,
  IconAdjustments,
  IconChevronDown,
  IconFileCode,
  IconGauge,
  IconHome,
  IconListDetails,
  IconPuzzle,
  IconRoute,
  IconServerCog,
  IconShieldLock,
  IconStack2,
} from '@tabler/icons-react'
import { useState, type ComponentType } from 'react'
import type { DashboardSection } from './types'

interface DashboardNavigationProps {
  active: DashboardSection
  core: string
  onNavigate: (section: DashboardSection) => void
}

type NavigationItem = {
  id: DashboardSection
  label: string
  description: string
  icon: ComponentType<{ size?: number; stroke?: number }>
}

function NavigationButton({
  item,
  active,
  onNavigate,
}: {
  item: NavigationItem
  active: boolean
  onNavigate: (id: DashboardSection) => void
}) {
  const Icon = item.icon
  return (
    <button className="xkeen-nav-button" data-active={active} type="button" onClick={() => onNavigate(item.id)}>
      <span className="xkeen-nav-icon">
        <Icon size={19} stroke={1.8} />
      </span>
      <span className="xkeen-nav-copy">
        <strong>{item.label}</strong>
        <small>{item.description}</small>
      </span>
    </button>
  )
}

export function DashboardNavigation({ active, core, onNavigate }: DashboardNavigationProps) {
  const primary: NavigationItem[] = [
    { id: 'home', label: 'Обзор', description: 'Главное о сети', icon: IconHome },
    { id: 'connections', label: 'Трафик', description: 'Кто и куда подключён', icon: IconActivity },
  ]
  const network: NavigationItem[] =
    core === 'mihomo'
      ? [
          { id: 'selectors', label: 'VPN-серверы', description: 'Выбор подключения', icon: IconServerCog },
          { id: 'dns', label: 'DNS', description: 'Разрешение адресов', icon: IconListDetails },
        ]
      : [
          { id: 'subscriptions', label: 'VPN-серверы', description: 'Подписки и доступность', icon: IconStack2 },
          { id: 'routing', label: 'Правила маршрутов', description: 'Что отправлять через VPN', icon: IconRoute },
          { id: 'firewall', label: 'Защита сети', description: 'Доступ и блокировки', icon: IconShieldLock },
        ]
  const advanced: NavigationItem[] = [
    { id: 'system', label: 'Состояние роутера', description: 'Нагрузка и процессы', icon: IconGauge },
    { id: 'config', label: 'Файлы конфигурации', description: 'Ручное редактирование', icon: IconFileCode },
    { id: 'plugins', label: 'Плагины', description: 'Дополнительные функции', icon: IconPuzzle },
  ]
  const advancedActive = advanced.some((item) => item.id === active)
  const [advancedOpen, setAdvancedOpen] = useState(advancedActive)
  const advancedVisible = advancedOpen || advancedActive

  return (
    <aside className="xkeen-navigation" aria-label="Основная навигация">
      <nav>
        <div className="xkeen-nav-group">
          <span className="xkeen-nav-label">Главное</span>
          {primary.map((item) => (
            <NavigationButton key={item.id} item={item} active={active === item.id} onNavigate={onNavigate} />
          ))}
        </div>
        <div className="xkeen-nav-group">
          <span className="xkeen-nav-label">VPN и сеть</span>
          {network.map((item) => (
            <NavigationButton key={item.id} item={item} active={active === item.id} onNavigate={onNavigate} />
          ))}
        </div>
        <div className="xkeen-nav-group xkeen-nav-advanced" data-open={advancedVisible}>
          <button
            className="xkeen-nav-group-toggle"
            type="button"
            onClick={() => setAdvancedOpen((value) => !value)}
            aria-expanded={advancedVisible}
          >
            <span>Расширенные</span>
            <IconChevronDown size={15} />
          </button>
          {advancedVisible && (
            <div className="xkeen-nav-advanced-items">
              {advanced.map((item) => (
                <NavigationButton key={item.id} item={item} active={active === item.id} onNavigate={onNavigate} />
              ))}
            </div>
          )}
        </div>
      </nav>
      <button
        className="xkeen-nav-button xkeen-nav-settings"
        data-active={active === 'settings'}
        type="button"
        onClick={() => onNavigate('settings')}
      >
        <span className="xkeen-nav-icon">
          <IconAdjustments size={19} stroke={1.8} />
        </span>
        <span className="xkeen-nav-copy">
          <strong>Настройки</strong>
          <small>Панель и сервисы</small>
        </span>
      </button>
    </aside>
  )
}
