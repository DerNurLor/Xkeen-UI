import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { apiCall } from '@/lib/api'
import {
  IconActivity,
  IconArrowsDownUp,
  IconCpu,
  IconDatabase,
  IconDownload,
  IconFilter,
  IconPlayerPause,
  IconPlayerPlay,
  IconRefresh,
  IconSearch,
  IconServer,
  IconWifi,
} from '@tabler/icons-react'
import { motion } from 'framer-motion'
import { useEffect, useMemo, useRef, useState } from 'react'

type ProcessRow = {
  pid: number
  name: string
  command: string
  user: string
  state: string
  cpuPercent: number
  memory: number
  memoryPercent: number
  readBytes: number
  writeBytes: number
  sockets: number
  threads: number
  uptime: number
}

type InterfaceRow = {
  name: string
  received: number
  sent: number
  receiveRate: number
  sendRate: number
}

type MonitorData = {
  success: boolean
  sampled: boolean
  error?: string
  cpuPercent: number
  cpuCores: number
  load: [number, number, number]
  uptime: number
  memory: { total: number; used: number; available: number; cached: number; swapTotal: number; swapUsed: number }
  storage: { total: number; used: number; available: number }
  networkReceiveRate: number
  networkSendRate: number
  interfaces: InterfaceRow[]
  processes: ProcessRow[]
}

type HistoryPoint = { at: number; cpu: number; memory: number; receive: number; send: number }
type SortKey = 'cpu' | 'memory' | 'network' | 'name' | 'pid'
type ProcessFilter = 'all' | 'active' | 'memory' | 'network' | 'system'

const EMPTY: MonitorData = {
  success: false,
  sampled: false,
  cpuPercent: 0,
  cpuCores: 1,
  load: [0, 0, 0],
  uptime: 0,
  memory: { total: 0, used: 0, available: 0, cached: 0, swapTotal: 0, swapUsed: 0 },
  storage: { total: 0, used: 0, available: 0 },
  networkReceiveRate: 0,
  networkSendRate: 0,
  interfaces: [],
  processes: [],
}

let monitorSnapshot: MonitorData | null = null
let monitorHistorySnapshot: HistoryPoint[] = []

function formatBytes(value: number, rate = false) {
  const suffix = rate ? '/с' : ''
  if (!Number.isFinite(value) || value <= 0) return `0 Б${suffix}`
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ']
  const index = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)))
  const scaled = value / 1024 ** index
  return `${scaled.toLocaleString('ru-RU', { maximumFractionDigits: scaled >= 100 ? 0 : 1 })} ${units[index]}${suffix}`
}

function formatUptime(value: number) {
  const days = Math.floor(value / 86400)
  const hours = Math.floor((value % 86400) / 3600)
  const minutes = Math.floor((value % 3600) / 60)
  return days ? `${days} д ${hours} ч` : hours ? `${hours} ч ${minutes} мин` : `${minutes} мин`
}

function percent(value: number, total: number) {
  return total > 0 ? Math.min(100, (value / total) * 100) : 0
}

function Sparkline({ values, color }: { values: number[]; color: string }) {
  const width = 320
  const height = 54
  const max = Math.max(1, ...values)
  const points = values
    .map((value, index) => `${(index / Math.max(1, values.length - 1)) * width},${height - (value / max) * (height - 5)}`)
    .join(' ')
  return (
    <svg className="xkeen-system-sparkline" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      <polyline
        points={points || `0,${height} ${width},${height}`}
        fill="none"
        stroke={color}
        strokeWidth="2"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

export function SystemMonitor() {
  const [data, setData] = useState<MonitorData>(monitorSnapshot ?? EMPTY)
  const [history, setHistory] = useState<HistoryPoint[]>(monitorHistorySnapshot)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ProcessFilter>('all')
  const [sort, setSort] = useState<SortKey>('cpu')
  const [paused, setPaused] = useState(false)
  const [loading, setLoading] = useState(!monitorSnapshot)
  const [error, setError] = useState('')
  const requestPending = useRef(false)

  const load = async () => {
    if (requestPending.current || document.hidden) return
    requestPending.current = true
    try {
      const response = await apiCall<MonitorData>('GET', 'system/monitor')
      if (!response.success) throw new Error(response.error || 'Метрики системы недоступны')
      monitorSnapshot = response
      setData(response)
      setError('')
      setHistory((current) => {
        const next = [
          ...current.slice(-59),
          {
            at: Date.now(),
            cpu: response.cpuPercent,
            memory: percent(response.memory.used, response.memory.total),
            receive: response.networkReceiveRate,
            send: response.networkSendRate,
          },
        ]
        monitorHistorySnapshot = next
        return next
      })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось обновить данные')
    } finally {
      requestPending.current = false
      setLoading(false)
    }
  }

  useEffect(() => {
    if (paused) return
    void load()
    const timer = window.setInterval(load, 3000)
    const onVisibility = () => {
      if (!document.hidden) void load()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [paused])

  const processes = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase('ru')
    return data.processes
      .filter((process) => {
        if (needle && !`${process.name} ${process.command} ${process.user} ${process.pid}`.toLocaleLowerCase('ru').includes(needle))
          return false
        if (filter === 'active') return process.cpuPercent >= 0.5
        if (filter === 'memory') return process.memoryPercent >= 1
        if (filter === 'network') return process.sockets > 0
        if (filter === 'system') return process.user === 'root' || process.user === '0'
        return true
      })
      .sort((a, b) => {
        if (sort === 'name') return a.name.localeCompare(b.name, 'ru')
        if (sort === 'pid') return a.pid - b.pid
        if (sort === 'memory') return b.memory - a.memory
        if (sort === 'network') return b.sockets - a.sockets
        return b.cpuPercent - a.cpuPercent
      })
  }, [data.processes, filter, query, sort])

  const memoryPercent = percent(data.memory.used, data.memory.total)
  const storagePercent = percent(data.storage.used, data.storage.total)
  const alerts = [
    data.cpuPercent >= 85 ? 'Высокая нагрузка процессора' : '',
    memoryPercent >= 85 ? 'Заканчивается оперативная память' : '',
    data.memory.swapTotal > 0 && percent(data.memory.swapUsed, data.memory.swapTotal) >= 70 ? 'Активно используется файл подкачки' : '',
    storagePercent >= 90 ? 'Заканчивается место в хранилище' : '',
  ].filter(Boolean)

  const exportSnapshot = () => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify({ capturedAt: new Date().toISOString(), ...data }, null, 2)], { type: 'application/json' })
    )
    const link = document.createElement('a')
    link.href = url
    link.download = `xkeen-system-${new Date().toISOString().replaceAll(':', '-').slice(0, 19)}.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <motion.section
      className="xkeen-system-monitor"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22 }}
    >
      <header className="xkeen-system-heading">
        <div>
          <span className="xkeen-eyebrow">Диспетчер задач</span>
          <h1>Нагрузка роутера</h1>
          <p>Процессы, память, хранилище и сеть обновляются в реальном времени.</p>
        </div>
        <div className="xkeen-system-actions">
          <span className="xkeen-system-live" data-paused={paused}>
            <i />
            {paused ? 'Приостановлено' : 'В реальном времени'}
          </span>
          <button type="button" onClick={() => setPaused((value) => !value)}>
            {paused ? <IconPlayerPlay /> : <IconPlayerPause />}
            {paused ? 'Продолжить' : 'Пауза'}
          </button>
          <button type="button" onClick={() => void load()} disabled={requestPending.current}>
            <IconRefresh /> Обновить
          </button>
          <button type="button" onClick={exportSnapshot}>
            <IconDownload /> Снимок
          </button>
        </div>
      </header>

      {error && <div className="xkeen-system-error">{error}</div>}
      {alerts.length > 0 && (
        <div className="xkeen-system-alerts">
          {alerts.map((alert) => (
            <span key={alert}>{alert}</span>
          ))}
        </div>
      )}

      <div className="xkeen-system-metrics">
        <Card>
          <CardHeader>
            <span className="xkeen-system-icon">
              <IconCpu />
            </span>
            <CardDescription>Процессор</CardDescription>
            <CardTitle>{data.cpuPercent.toFixed(0)}%</CardTitle>
          </CardHeader>
          <CardContent>
            <Sparkline values={history.map((item) => item.cpu)} color="#38bdf8" />
            <small>
              {data.cpuCores} ядр. · нагрузка {data.load.map((item) => item.toFixed(2)).join(' / ')}
            </small>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <span className="xkeen-system-icon green">
              <IconDatabase />
            </span>
            <CardDescription>Оперативная память</CardDescription>
            <CardTitle>{memoryPercent.toFixed(0)}%</CardTitle>
          </CardHeader>
          <CardContent>
            <Sparkline values={history.map((item) => item.memory)} color="#34d399" />
            <small>
              {formatBytes(data.memory.used)} из {formatBytes(data.memory.total)} · кеш {formatBytes(data.memory.cached)}
            </small>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <span className="xkeen-system-icon violet">
              <IconWifi />
            </span>
            <CardDescription>Сеть</CardDescription>
            <CardTitle>{formatBytes(data.networkReceiveRate, true)}</CardTitle>
          </CardHeader>
          <CardContent>
            <Sparkline values={history.map((item) => item.receive + item.send)} color="#a78bfa" />
            <small>
              ↓ {formatBytes(data.networkReceiveRate, true)} · ↑ {formatBytes(data.networkSendRate, true)}
            </small>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <span className="xkeen-system-icon amber">
              <IconServer />
            </span>
            <CardDescription>Хранилище</CardDescription>
            <CardTitle>{storagePercent.toFixed(0)}%</CardTitle>
          </CardHeader>
          <CardContent>
            <Sparkline values={history.map(() => storagePercent)} color="#f59e0b" />
            <small>
              {formatBytes(data.storage.used)} из {formatBytes(data.storage.total)} · работает {formatUptime(data.uptime)}
            </small>
          </CardContent>
        </Card>
      </div>

      <div className="xkeen-system-grid">
        <Card className="xkeen-process-card">
          <CardHeader className="xkeen-process-header">
            <div>
              <CardTitle className="flex items-center gap-2">
                <IconActivity size={18} /> Процессы
              </CardTitle>
              <CardDescription>
                {processes.length} из {data.processes.length} · данные остаются на роутере
              </CardDescription>
            </div>
            <div className="xkeen-process-tools">
              <label>
                <IconSearch />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Процесс, команда, PID"
                  aria-label="Поиск процессов"
                />
              </label>
              <label>
                <IconFilter />
                <select value={filter} onChange={(event) => setFilter(event.target.value as ProcessFilter)} aria-label="Фильтр процессов">
                  <option value="all">Все процессы</option>
                  <option value="active">Нагружают CPU</option>
                  <option value="memory">Используют память</option>
                  <option value="network">Есть соединения</option>
                  <option value="system">Системные</option>
                </select>
              </label>
              <label>
                <IconArrowsDownUp />
                <select value={sort} onChange={(event) => setSort(event.target.value as SortKey)} aria-label="Сортировка процессов">
                  <option value="cpu">По CPU</option>
                  <option value="memory">По памяти</option>
                  <option value="network">По соединениям</option>
                  <option value="name">По имени</option>
                  <option value="pid">По PID</option>
                </select>
              </label>
            </div>
          </CardHeader>
          <CardContent className="xkeen-process-content">
            <div className="xkeen-process-table" role="table" aria-label="Процессы роутера">
              <div className="xkeen-process-row xkeen-process-columns" role="row">
                <span>Процесс</span>
                <span>CPU</span>
                <span>Память</span>
                <span>Соединения</span>
                <span>Чтение / запись</span>
                <span>PID</span>
              </div>
              <div className="xkeen-process-scroll">
                {processes.map((process) => (
                  <div className="xkeen-process-row" role="row" key={process.pid} title={process.command}>
                    <span>
                      <strong>{process.name}</strong>
                      <small>
                        {process.user} · {process.threads} потоков · {formatUptime(process.uptime)}
                      </small>
                    </span>
                    <span data-hot={process.cpuPercent >= 20}>{process.cpuPercent.toFixed(process.cpuPercent >= 10 ? 1 : 2)}%</span>
                    <span>
                      {formatBytes(process.memory)}
                      <small>{process.memoryPercent.toFixed(1)}%</small>
                    </span>
                    <span>
                      {process.sockets}
                      <small>{process.sockets === 1 ? 'сокет' : 'сокетов'}</small>
                    </span>
                    <span>
                      ↓ {formatBytes(process.readBytes)}
                      <small>↑ {formatBytes(process.writeBytes)}</small>
                    </span>
                    <span>{process.pid}</span>
                  </div>
                ))}
                {!loading && processes.length === 0 && <div className="xkeen-process-empty">По заданным условиям процессов нет</div>}
                {loading && <div className="xkeen-process-empty">Получаем первый снимок…</div>}
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="xkeen-interface-card">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <IconWifi size={18} /> Сетевые интерфейсы
            </CardTitle>
            <CardDescription>Какие каналы сейчас передают данные</CardDescription>
          </CardHeader>
          <CardContent>
            {data.interfaces.map((item) => (
              <div className="xkeen-interface-row" key={item.name}>
                <span>
                  <strong>{item.name}</strong>
                  <small>
                    ↓ {formatBytes(item.received)} · ↑ {formatBytes(item.sent)}
                  </small>
                </span>
                <span>
                  <b>↓ {formatBytes(item.receiveRate, true)}</b>
                  <small>↑ {formatBytes(item.sendRate, true)}</small>
                </span>
              </div>
            ))}
            {!loading && data.interfaces.length === 0 && <div className="xkeen-process-empty">Активных интерфейсов нет</div>}
          </CardContent>
        </Card>
      </div>
    </motion.section>
  )
}
