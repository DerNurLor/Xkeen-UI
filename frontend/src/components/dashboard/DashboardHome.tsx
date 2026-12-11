import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { apiCall, capitalize } from '@/lib/api'
import { useAppContext } from '@/lib/store'
import {
  IconActivity,
  IconAlertTriangle,
  IconArrowDownRight,
  IconArrowRight,
  IconArrowUpRight,
  IconCheck,
  IconCpu,
  IconDevices,
  IconRoute,
  IconServer,
  IconShieldCheck,
  IconShieldOff,
} from '@tabler/icons-react'
import { motion } from 'framer-motion'
import { useEffect, useMemo, useState } from 'react'
import type { DashboardSection } from './types'

type SystemStats = { success: boolean; memoryUsed: number; memoryTotal: number; cpuUsage: number }
type SubscriptionsOverview = { success: boolean; subscriptions?: Array<{ enabled: boolean }> }
type ConnectionsOverview = {
  success: boolean
  connections: number
  devices: number
  upload: number
  download: number
  protectedConnections: number
  directConnections: number
  unknownConnections: number
}
type HomeStats = {
  connections: number
  devices: number
  upload: number
  download: number
  subscriptions: number
  enabledSubscriptions: number
  cpu: number
  memoryUsed: number
  memoryTotal: number
  protectedConnections: number
  directConnections: number
  unknownConnections: number
}

const emptyStats: HomeStats = {
  connections: 0,
  devices: 0,
  upload: 0,
  download: 0,
  subscriptions: 0,
  enabledSubscriptions: 0,
  cpu: 0,
  memoryUsed: 0,
  memoryTotal: 0,
  protectedConnections: 0,
  directConnections: 0,
  unknownConnections: 0,
}

let homeStatsSnapshot: HomeStats | null = null
const SYSTEM_REFRESH_MS = 5_000
const CONNECTIONS_REFRESH_MS = 15_000
const SUBSCRIPTIONS_REFRESH_MS = 60_000

function formatRate(value: number) {
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} МБ/с`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} КБ/с`
  return `${Math.round(value)} Б/с`
}

function formatMemory(value: number) {
  return value ? `${Math.round(value / 1024 / 1024)} МБ` : '—'
}

export function DashboardHome({ onNavigate }: { onNavigate: (section: DashboardSection) => void }) {
  const { state } = useAppContext()
  const { currentCore } = state
  const [stats, setStats] = useState<HomeStats>(homeStatsSnapshot ?? emptyStats)

  useEffect(() => {
    let mounted = true
    const updateStats = (values: Partial<HomeStats>) => {
      const nextStats = { ...(homeStatsSnapshot ?? emptyStats), ...values }
      homeStatsSnapshot = nextStats
      setStats(nextStats)
    }
    const poll = <T extends { success: boolean }>(endpoint: string, interval: number, toStats: (data: T) => Partial<HomeStats>) => {
      let pending = false
      let timer: number | undefined
      const load = async () => {
        if (!mounted || document.hidden || pending || timer !== undefined) return
        pending = true
        try {
          const value = await apiCall<T>('GET', endpoint, undefined, { timeoutMs: 8_000 })
          if (mounted && value.success) updateStats(toStats(value))
        } catch {
          // Keep the last successful reading when the router is temporarily busy.
        } finally {
          pending = false
          if (mounted) {
            timer = window.setTimeout(() => {
              timer = undefined
              void load()
            }, interval)
          }
        }
      }
      void load()
      document.addEventListener('visibilitychange', load)
      return () => {
        window.clearTimeout(timer)
        document.removeEventListener('visibilitychange', load)
      }
    }

    const stopSystem = poll<SystemStats>('system', SYSTEM_REFRESH_MS, (data) => ({
      cpu: data.cpuUsage,
      memoryUsed: data.memoryUsed,
      memoryTotal: data.memoryTotal,
    }))
    const stopConnections = poll<ConnectionsOverview>('connections/overview', CONNECTIONS_REFRESH_MS, (data) => ({
      connections: data.connections,
      devices: data.devices,
      upload: data.upload,
      download: data.download,
      protectedConnections: data.protectedConnections,
      directConnections: data.directConnections,
      unknownConnections: data.unknownConnections,
    }))
    const stopSubscriptions =
      currentCore === 'xray'
        ? poll<SubscriptionsOverview>('xray-subscriptions', SUBSCRIPTIONS_REFRESH_MS, (data) => ({
            subscriptions: data.subscriptions?.length ?? 0,
            enabledSubscriptions: data.subscriptions?.filter((item) => item.enabled).length ?? 0,
          }))
        : undefined
    if (currentCore !== 'xray') updateStats({ subscriptions: 0, enabledSubscriptions: 0 })
    return () => {
      mounted = false
      stopSystem()
      stopConnections()
      stopSubscriptions?.()
    }
  }, [currentCore])

  const memoryPercent = useMemo(
    () => (stats.memoryTotal ? Math.min(100, (stats.memoryUsed / stats.memoryTotal) * 100) : 0),
    [stats.memoryTotal, stats.memoryUsed]
  )
  const isRunning = state.serviceStatus === 'running'
  const classifiedConnections = stats.protectedConnections + stats.directConnections
  const protectedPercent = classifiedConnections ? Math.round((stats.protectedConnections / classifiedConnections) * 100) : 0
  const setupSection = state.currentCore === 'xray' ? ('subscriptions' as const) : ('selectors' as const)
  const notices = [
    !isRunning ? { text: 'VPN сейчас выключен', action: 'Запустите его кнопкой в правом верхнем углу.' } : null,
    stats.subscriptions === 0 && state.currentCore === 'xray'
      ? { text: 'Добавьте первый VPN-сервер', action: 'Без сервера защищённые маршруты не смогут работать.' }
      : null,
    stats.unknownConnections > 0
      ? { text: `${stats.unknownConnections} соединений без определённого маршрута`, action: 'Проверьте правила маршрутизации.' }
      : null,
    memoryPercent > 85 ? { text: 'Высокое использование памяти', action: 'Посмотрите, какие процессы нагружают роутер.' } : null,
  ].filter((item): item is { text: string; action: string } => Boolean(item))

  return (
    <motion.section className="xkeen-home" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22 }}>
      <section className="xkeen-overview-hero" data-running={isRunning}>
        <div className="xkeen-overview-copy">
          <span className="xkeen-overview-kicker">Домашняя сеть</span>
          <h1>{isRunning ? 'Интернет под защитой' : 'VPN сейчас выключен'}</h1>
          <p>
            {isRunning
              ? `${stats.devices || 'Нет'} ${stats.devices === 1 ? 'устройство подключено' : 'устройств подключено'} · работает через ${capitalize(state.currentCore)}`
              : 'Запустите VPN в правом верхнем углу, чтобы применить настроенные маршруты.'}
          </p>
          <div className="xkeen-overview-actions">
            <button className="xkeen-primary-action" type="button" onClick={() => onNavigate('connections')}>
              <IconActivity size={17} /> Посмотреть трафик
            </button>
            <button
              className="xkeen-secondary-action"
              type="button"
              onClick={() => onNavigate(state.currentCore === 'xray' ? 'routing' : 'selectors')}
            >
              <IconRoute size={17} /> {state.currentCore === 'xray' ? 'Настроить маршруты' : 'Выбрать сервер'}
            </button>
          </div>
        </div>
        <div className="xkeen-shield-visual" aria-hidden="true">
          <span>{isRunning ? <IconShieldCheck /> : <IconShieldOff />}</span>
          <strong>{isRunning ? 'Защищено' : 'Выключено'}</strong>
          <small>{capitalize(state.currentCore)}</small>
        </div>
      </section>

      <div className="xkeen-simple-metrics">
        <button type="button" onClick={() => onNavigate('connections')}>
          <span className="xkeen-simple-icon blue">
            <IconDevices />
          </span>
          <span>
            <small>Устройства</small>
            <strong>{stats.devices}</strong>
            <em>сейчас в сети</em>
          </span>
        </button>
        <button type="button" onClick={() => onNavigate('connections')}>
          <span className="xkeen-simple-icon green">
            <IconShieldCheck />
          </span>
          <span>
            <small>Через VPN</small>
            <strong>{protectedPercent}%</strong>
            <em>{stats.protectedConnections} соединений</em>
          </span>
        </button>
        <button type="button" onClick={() => onNavigate(setupSection)}>
          <span className="xkeen-simple-icon violet">
            <IconServer />
          </span>
          <span>
            <small>VPN-серверы</small>
            <strong>{stats.enabledSubscriptions}</strong>
            <em>готово к работе</em>
          </span>
        </button>
        <button type="button" onClick={() => onNavigate('system')}>
          <span className="xkeen-simple-icon amber">
            <IconCpu />
          </span>
          <span>
            <small>Роутер</small>
            <strong>{Math.round(stats.cpu)}%</strong>
            <em>ОЗУ {Math.round(memoryPercent)}%</em>
          </span>
        </button>
      </div>

      {notices.length > 0 && (
        <div className="xkeen-attention-list">
          <div className="xkeen-attention-title">
            <IconAlertTriangle size={18} />
            <span>
              <strong>Нужно внимание</strong>
              <small>Важные шаги для стабильной работы</small>
            </span>
          </div>
          <div className="xkeen-attention-items">
            {notices.map((notice) => (
              <div key={notice.text}>
                <IconArrowRight size={15} />
                <span>
                  <strong>{notice.text}</strong>
                  <small>{notice.action}</small>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="xkeen-overview-grid">
        <Card className="xkeen-live-traffic-card">
          <CardHeader>
            <div>
              <CardTitle>Трафик сейчас</CardTitle>
              <CardDescription>Скорость всех подключённых устройств</CardDescription>
            </div>
            <button type="button" onClick={() => onNavigate('connections')}>
              Подробнее <IconArrowRight size={15} />
            </button>
          </CardHeader>
          <CardContent>
            <div className="xkeen-rate-value download">
              <IconArrowDownRight />
              <span>
                <small>Получение</small>
                <strong>{formatRate(stats.download)}</strong>
              </span>
            </div>
            <div className="xkeen-rate-value upload">
              <IconArrowUpRight />
              <span>
                <small>Отправка</small>
                <strong>{formatRate(stats.upload)}</strong>
              </span>
            </div>
            <div className="xkeen-protection-summary">
              <span>
                <strong>{stats.protectedConnections}</strong>
                <small>через VPN</small>
              </span>
              <i>
                <b style={{ width: `${protectedPercent}%` }} />
              </i>
              <span>
                <strong>{stats.directConnections}</strong>
                <small>напрямую</small>
              </span>
            </div>
          </CardContent>
        </Card>

        <Card className="xkeen-next-actions-card">
          <CardHeader>
            <CardTitle>{stats.subscriptions === 0 ? 'Начните с настройки' : 'Быстрый доступ'}</CardTitle>
            <CardDescription>Самые частые действия</CardDescription>
          </CardHeader>
          <CardContent>
            <button type="button" onClick={() => onNavigate(setupSection)}>
              <span className="xkeen-simple-icon violet">
                <IconServer />
              </span>
              <span>
                <strong>{stats.subscriptions === 0 ? 'Добавить VPN-сервер' : 'VPN-серверы'}</strong>
                <small>
                  {stats.subscriptions === 0 ? 'Подписка или отдельный сервер' : `${stats.enabledSubscriptions} активных источника`}
                </small>
              </span>
              <IconArrowRight />
            </button>
            <button type="button" onClick={() => onNavigate(state.currentCore === 'xray' ? 'routing' : 'selectors')}>
              <span className="xkeen-simple-icon blue">
                <IconRoute />
              </span>
              <span>
                <strong>{state.currentCore === 'xray' ? 'Маршруты сайтов' : 'Выбор подключения'}</strong>
                <small>{state.currentCore === 'xray' ? 'Выберите, что открывать через VPN' : 'Выберите подходящий VPN-сервер'}</small>
              </span>
              <IconArrowRight />
            </button>
            <button type="button" onClick={() => onNavigate('system')}>
              <span className="xkeen-simple-icon amber">
                <IconCpu />
              </span>
              <span>
                <strong>Состояние роутера</strong>
                <small>
                  {formatMemory(stats.memoryUsed)} из {formatMemory(stats.memoryTotal)} ОЗУ
                </small>
              </span>
              <IconArrowRight />
            </button>
          </CardContent>
        </Card>
      </div>

      {isRunning && notices.length === 0 && (
        <div className="xkeen-all-good">
          <IconCheck size={17} />
          <span>
            <strong>Всё работает нормально</strong>
            <small>VPN запущен, критических проблем не обнаружено.</small>
          </span>
        </div>
      )}
    </motion.section>
  )
}
