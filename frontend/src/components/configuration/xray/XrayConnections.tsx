import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { apiCall } from '@/lib/api'
import { useAppActions } from '@/lib/store'
import {
  IconArrowDown,
  IconArrowUp,
  IconChevronDown,
  IconExternalLink,
  IconHistory,
  IconRefresh,
  IconSearch,
  IconWifi,
  IconX,
} from '@tabler/icons-react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

interface DeviceIdentity {
  ip: string
  name: string
  mac: string
  interface: string
  ssid: string
}

type VpnStatus = 'vpn' | 'vpn_policy' | 'direct' | 'bypass' | 'blocked' | 'unknown'

interface TrafficConnection {
  id: string
  family: string
  protocol: string
  state: string
  timeout: number
  direction: 'outbound' | 'inbound' | 'router'
  source_ip: string
  source_port?: number | null
  destination_ip: string
  destination_port?: number | null
  packets_up: number
  bytes_up: number
  packets_down: number
  bytes_down: number
  device?: DeviceIdentity | null
  source_name?: string | null
  destination_name?: string | null
  request_rate: number
  response_rate: number
  request_delta: number
  response_delta: number
  first_seen: number
  last_activity: number
  last_request_at: number
  last_response_at: number
  activity_kind: 'request' | 'response' | 'request_response' | 'created' | 'idle'
  is_new: boolean
  connmark: number
  mac?: string | null
  vpn_status: VpnStatus
  vpn_confidence: 'confirmed' | 'policy' | 'observed' | 'unknown'
  vpn_reason: string
  outbound_tag?: string | null
  application: string
  application_protocol: string
  protocol_category: string
  protocol_source: 'tcpdump' | 'port' | 'conntrack'
  capture_observed: boolean
  last_packet_at: number
  service: string
  service_url?: string | null
}

interface TrafficEvent extends TrafficConnection {
  event_id: string
  event_at: number
  highlight_until: number
}

interface TrafficHistoryPoint {
  timestamp: number
  rate_up: number
  rate_down: number
  connections: number
  devices: Array<{ ip: string; name: string; rate_up: number; rate_down: number }>
}

interface ConnectionsResponse {
  success: boolean
  source: string
  updated_at: number
  connections: TrafficConnection[]
  devices: number
  device_list: DeviceIdentity[]
  history?: TrafficHistoryPoint[]
  capture: {
    available: boolean
    active: boolean
    source: string
    packets_seen: number
    flows_observed: number
    last_packet_at: number
    filter: string
    error?: string | null
  }
  error?: string | null
}

const compactNumber = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const HISTORY_COLORS = ['#38bdf8', '#34d399', '#a78bfa', '#fb7185', '#fbbf24', '#22d3ee']
const INITIAL_VISIBLE_EVENTS = 80
const EVENT_PAGE_SIZE = 40
const MAX_RENDERED_HISTORY_POINTS = 240

function downsampleHistory(points: TrafficHistoryPoint[], limit: number) {
  if (points.length <= limit) return points
  const bucketSize = points.length / limit
  return Array.from({ length: limit }, (_, index) => {
    const start = Math.floor(index * bucketSize)
    const end = Math.max(start + 1, Math.floor((index + 1) * bucketSize))
    let peak = points[start]
    let peakRate = peak.rate_up + peak.rate_down
    for (let cursor = start + 1; cursor < end && cursor < points.length; cursor += 1) {
      const point = points[cursor]
      const rate = point.rate_up + point.rate_down
      if (rate > peakRate) {
        peak = point
        peakRate = rate
      }
    }
    return peak
  })
}

function AnimatedValue({ value, className }: { value: string | number; className?: string }) {
  const reduceMotion = useReducedMotion()
  return (
    <span className={`inline-flex overflow-hidden ${className ?? ''}`}>
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={value}
          initial={reduceMotion ? false : { opacity: 0, y: 8, filter: 'blur(3px)' }}
          animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
          exit={reduceMotion ? undefined : { opacity: 0, y: -8, filter: 'blur(3px)' }}
          transition={{ duration: 0.2, ease: 'easeOut' }}
        >
          {value}
        </motion.span>
      </AnimatePresence>
    </span>
  )
}

function endpoint(ip: string, port?: number | null) {
  if (!port) return ip
  return ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`
}

function formatBytes(value: number) {
  const bytes = Number.isFinite(value) ? Math.max(0, value) : 0
  if (bytes < 1024) return `${Math.round(bytes)} Б`
  if (bytes < 1024 ** 2) return `${compactNumber.format(bytes / 1024)} КБ`
  if (bytes < 1024 ** 3) return `${compactNumber.format(bytes / 1024 ** 2)} МБ`
  if (bytes < 1024 ** 4) return `${compactNumber.format(bytes / 1024 ** 3)} ГБ`
  return `${compactNumber.format(bytes / 1024 ** 4)} ТБ`
}

function formatTime(value: number) {
  return value ? new Date(value).toLocaleTimeString('ru-RU') : '—'
}

function activityBadge(connection: TrafficConnection) {
  if (connection.activity_kind === 'request_response') return <Badge variant="sky">запрос + ответ</Badge>
  if (connection.activity_kind === 'request') return <Badge variant="sky">новый запрос</Badge>
  if (connection.activity_kind === 'response') return <Badge variant="emerald">новый ответ</Badge>
  if (connection.activity_kind === 'created') return <Badge variant="outline">соединение открыто</Badge>
  return null
}

function routeBadge(connection: TrafficConnection) {
  switch (connection.vpn_status) {
    case 'vpn':
      return <Badge variant="emerald">VPN подтверждён</Badge>
    case 'vpn_policy':
      return <Badge variant="sky">VPN назначен</Badge>
    case 'direct':
      return <Badge variant="amber">Напрямую</Badge>
    case 'bypass':
      return <Badge variant="outline">Локально</Badge>
    case 'blocked':
      return <Badge variant="rose">Заблокирован</Badge>
    default:
      return <Badge variant="outline">Не определён</Badge>
  }
}

function remoteDetails(connection: TrafficConnection) {
  if (connection.direction === 'inbound') {
    return {
      ip: connection.source_ip,
      port: connection.source_port,
      name: connection.source_name,
    }
  }
  return {
    ip: connection.destination_ip,
    port: connection.destination_port,
    name: connection.destination_name,
  }
}

export function XrayConnectionsPanel() {
  const { showToast } = useAppActions()
  const reduceMotion = useReducedMotion()
  const [data, setData] = useState<ConnectionsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible')
  const [streamOnline, setStreamOnline] = useState(false)
  const [query, setQuery] = useState('')
  const [protocol, setProtocol] = useState('all')
  const [applicationProtocol, setApplicationProtocol] = useState('all')
  const [protocolCategory, setProtocolCategory] = useState('all')
  const [sortMode, setSortMode] = useState('latest')
  const [direction, setDirection] = useState('all')
  const [vpnStatus, setVpnStatus] = useState('all')
  const [deviceIp, setDeviceIp] = useState('all')
  const [scope, setScope] = useState('devices')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [events, setEvents] = useState<TrafficEvent[]>([])
  const [visibleEventLimit, setVisibleEventLimit] = useState(INITIAL_VISIBLE_EVENTS)
  const [historyDevice, setHistoryDevice] = useState('all')
  const [hoveredHistory, setHoveredHistory] = useState<TrafficHistoryPoint | null>(null)
  const journalStartedRef = useRef(false)
  const activityMarkersRef = useRef(new Map<string, string>())

  const applyResult = useCallback((result: ConnectionsResponse) => {
    const nextMarkers = new Map<string, string>()
    const nextEvents: TrafficEvent[] = []

    for (const connection of result.connections) {
      const marker = `${connection.last_activity}:${connection.activity_kind}:${connection.request_delta}:${connection.response_delta}`
      nextMarkers.set(connection.id, marker)

      const previousMarker = activityMarkersRef.current.get(connection.id)
      const isInitialSnapshot = !journalStartedRef.current
      if ((isInitialSnapshot || previousMarker !== marker) && (isInitialSnapshot || connection.activity_kind !== 'idle')) {
        nextEvents.push({
          ...connection,
          event_at: connection.last_activity || result.updated_at,
          event_id: `${connection.id}:${marker}`,
          highlight_until: isInitialSnapshot ? 0 : Date.now() + 1800,
        })
      }
    }

    activityMarkersRef.current = nextMarkers
    journalStartedRef.current = true
    if (nextEvents.length > 0) {
      nextEvents.sort((left, right) => right.event_at - left.event_at)
      setEvents((current) => {
        const known = new Set(current.map((event) => event.event_id))
        const added = nextEvents.filter((event) => !known.has(event.event_id))
        return added.length > 0 ? [...added, ...current].slice(0, 240) : current
      })
    }
    setData((current) => ({
      ...result,
      history: result.history ?? current?.history ?? [],
    }))
    setLoading(false)
  }, [])

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet && !journalStartedRef.current) setLoading(true)
      try {
        const result = await apiCall<ConnectionsResponse>('GET', 'connections')
        applyResult(result)
        if (!result.success && !quiet) showToast(result.error ?? 'Не удалось загрузить соединения', 'error')
      } catch (error) {
        if (!quiet) showToast(error instanceof Error ? error.message : 'Не удалось загрузить соединения', 'error')
      } finally {
        if (!quiet) setLoading(false)
      }
    },
    [applyResult, showToast]
  )

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!autoRefresh || !pageVisible) return
    let stopped = false
    let socket: WebSocket | null = null
    let reconnect = 0
    const connect = () => {
      const socketProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(`${socketProtocol}//${window.location.host}/api/connections/stream`)
      socket.onopen = () => setStreamOnline(true)
      socket.onmessage = (event) => {
        try {
          applyResult(JSON.parse(event.data) as ConnectionsResponse)
        } catch {
          setStreamOnline(false)
        }
      }
      socket.onerror = () => socket?.close()
      socket.onclose = () => {
        setStreamOnline(false)
        if (!stopped) reconnect = window.setTimeout(connect, 1500)
      }
    }
    connect()
    return () => {
      stopped = true
      window.clearTimeout(reconnect)
      socket?.close()
      setStreamOnline(false)
    }
  }, [applyResult, autoRefresh, pageVisible])

  useEffect(() => {
    const updateVisibility = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', updateVisibility)
    return () => document.removeEventListener('visibilitychange', updateVisibility)
  }, [])

  useEffect(
    () => () => {
      activityMarkersRef.current.clear()
      setEvents([])
      setData(null)
    },
    []
  )

  const connections = data?.connections ?? []
  const devices = data?.device_list ?? []
  const protocols = useMemo(() => [...new Set(connections.map((item) => item.protocol))].sort(), [connections])
  const applicationProtocols = useMemo(() => [...new Set(connections.map((item) => item.application_protocol))].sort(), [connections])
  const protocolCategories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const connection of connections) counts.set(connection.protocol_category, (counts.get(connection.protocol_category) ?? 0) + 1)
    return [...counts.entries()].sort((left, right) => right[1] - left[1])
  }, [connections])
  const matchesFilters = useCallback(
    (connection: TrafficConnection) => {
      const needle = query.trim().toLocaleLowerCase('ru')
      const haystack = [
        connection.source_ip,
        connection.source_port,
        connection.destination_ip,
        connection.destination_port,
        connection.protocol,
        connection.state,
        connection.device?.name,
        connection.device?.mac,
        connection.device?.ssid,
        connection.device?.interface,
        connection.source_name,
        connection.destination_name,
        connection.service,
        connection.application,
        connection.application_protocol,
        connection.protocol_category,
        connection.protocol_source,
        connection.outbound_tag,
        connection.vpn_status,
        connection.vpn_reason,
      ]
        .filter((value) => value !== null && value !== undefined)
        .join(' ')
        .toLocaleLowerCase('ru')
      return (
        (!needle || haystack.includes(needle)) &&
        (protocol === 'all' || connection.protocol === protocol) &&
        (applicationProtocol === 'all' || connection.application_protocol === applicationProtocol) &&
        (protocolCategory === 'all' || connection.protocol_category === protocolCategory) &&
        (direction === 'all' || connection.direction === direction) &&
        (vpnStatus === 'all' || connection.vpn_status === vpnStatus) &&
        (deviceIp === 'all' || connection.device?.ip === deviceIp) &&
        (scope === 'all' || (scope === 'devices' ? Boolean(connection.device) : !connection.device))
      )
    },
    [applicationProtocol, deviceIp, direction, protocol, protocolCategory, query, scope, vpnStatus]
  )

  const filteredConnections = useMemo(
    () =>
      connections.filter(matchesFilters).sort((left, right) => {
        if (sortMode === 'active') {
          return (
            right.request_rate + right.response_rate - (left.request_rate + left.response_rate) || right.last_activity - left.last_activity
          )
        }
        if (sortMode === 'data') return right.bytes_up + right.bytes_down - (left.bytes_up + left.bytes_down)
        return (
          right.last_activity - left.last_activity ||
          right.request_delta + right.response_delta - (left.request_delta + left.response_delta) ||
          right.first_seen - left.first_seen ||
          right.bytes_up - left.bytes_up
        )
      }),
    [connections, matchesFilters, sortMode]
  )

  const filteredEvents = useMemo(
    () =>
      events.filter(matchesFilters).sort((left, right) => {
        if (sortMode === 'active') {
          return right.request_delta + right.response_delta - (left.request_delta + left.response_delta) || right.event_at - left.event_at
        }
        if (sortMode === 'data') return right.bytes_up + right.bytes_down - (left.bytes_up + left.bytes_down)
        return right.event_at - left.event_at
      }),
    [events, matchesFilters, sortMode]
  )
  const visibleEvents = useMemo(() => filteredEvents.slice(0, visibleEventLimit), [filteredEvents, visibleEventLimit])

  const totals = useMemo(
    () =>
      filteredConnections.reduce(
        (acc, connection) => ({
          request: acc.request + connection.bytes_up,
          response: acc.response + connection.bytes_down,
          requestRate: acc.requestRate + connection.request_rate,
          responseRate: acc.responseRate + connection.response_rate,
        }),
        { request: 0, response: 0, requestRate: 0, responseRate: 0 }
      ),
    [filteredConnections]
  )

  const deviceStats = useMemo(() => {
    const stats = new Map<
      string,
      { device: DeviceIdentity; count: number; request: number; response: number; vpn: number; direct: number }
    >()
    for (const connection of connections) {
      if (!connection.device) continue
      const item = stats.get(connection.device.ip) ?? { device: connection.device, count: 0, request: 0, response: 0, vpn: 0, direct: 0 }
      item.count += 1
      item.request += connection.request_rate
      item.response += connection.response_rate
      if (connection.vpn_status === 'vpn' || connection.vpn_status === 'vpn_policy') item.vpn += 1
      if (connection.vpn_status === 'direct') item.direct += 1
      stats.set(connection.device.ip, item)
    }
    return [...stats.values()].sort(
      (left, right) =>
        left.device.name.localeCompare(right.device.name, 'ru', { numeric: true }) || left.device.ip.localeCompare(right.device.ip, 'en')
    )
  }, [connections])

  const hasFilters =
    Boolean(query) ||
    protocol !== 'all' ||
    applicationProtocol !== 'all' ||
    protocolCategory !== 'all' ||
    direction !== 'all' ||
    vpnStatus !== 'all' ||
    deviceIp !== 'all' ||
    scope !== 'devices' ||
    sortMode !== 'latest'
  const history = data?.history ?? []
  const renderedHistory = useMemo(() => downsampleHistory(history, MAX_RENDERED_HISTORY_POINTS), [history])
  const historyDeviceStats = useMemo(() => {
    const totalsByIp = new Map<string, { ip: string; name: string; total: number; up: number; down: number }>()
    for (const point of history) {
      for (const device of point.devices ?? []) {
        const item = totalsByIp.get(device.ip) ?? { ip: device.ip, name: device.name, total: 0, up: 0, down: 0 }
        item.up += device.rate_up
        item.down += device.rate_down
        item.total += device.rate_up + device.rate_down
        totalsByIp.set(device.ip, item)
      }
    }
    return [...totalsByIp.values()].sort((left, right) => right.total - left.total).slice(0, 8)
  }, [history])
  const visibleHistoryDevices = historyDeviceStats.slice(0, 6)
  const historyValue = (point: TrafficHistoryPoint) => {
    if (historyDevice === 'all') return (point.devices ?? []).reduce((sum, device) => sum + device.rate_up + device.rate_down, 0)
    const device = point.devices?.find((item) => item.ip === historyDevice)
    return device ? device.rate_up + device.rate_down : 0
  }
  const historyMax = Math.max(1, ...history.map(historyValue))
  const selectedDevice = devices.find((item) => item.ip === deviceIp)
  const routeLabel: Record<string, string> = {
    all: 'Любой маршрут',
    vpn: 'VPN подтверждён',
    vpn_policy: 'VPN назначен',
    direct: 'Напрямую',
    bypass: 'Локальный',
    blocked: 'Заблокирован',
    unknown: 'Не определён',
  }
  const directionLabel: Record<string, string> = {
    all: 'Запросы и входящие',
    outbound: 'Исходящие запросы',
    inbound: 'Входящие запросы',
    router: 'Запросы роутера',
  }
  const scopeLabel: Record<string, string> = { devices: 'Только устройства', all: 'Весь трафик', router: 'Только роутер' }

  function clearFilters() {
    setQuery('')
    setProtocol('all')
    setApplicationProtocol('all')
    setProtocolCategory('all')
    setSortMode('latest')
    setDirection('all')
    setVpnStatus('all')
    setDeviceIp('all')
    setScope('devices')
    setVisibleEventLimit(INITIAL_VISIBLE_EVENTS)
  }

  return (
    <motion.div
      className="absolute inset-0 overflow-y-auto p-3 sm:p-4"
      initial={reduceMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.25 }}
    >
      <div className="xkeen-connections-page mx-auto flex w-full max-w-[96rem] flex-col gap-4 pb-6">
        <div className="flex justify-end gap-2">
          <Button variant={autoRefresh ? 'default' : 'outline'} onClick={() => setAutoRefresh((value) => !value)}>
            <IconWifi data-icon="inline-start" />
            {autoRefresh ? 'Стоп' : 'Старт'}
          </Button>
          <Button variant="outline" size="icon" aria-label="Обновить" disabled={loading} onClick={() => void load()}>
            <IconRefresh className={loading ? 'animate-spin' : ''} />
          </Button>
          <Button
            variant="outline"
            size="icon"
            aria-label="Очистить журнал соединений"
            onClick={() => {
              setEvents([])
              activityMarkersRef.current.clear()
              journalStartedRef.current = false
              setVisibleEventLimit(INITIAL_VISIBLE_EVENTS)
            }}
          >
            <IconX />
          </Button>
        </div>
        {!pageVisible && (
          <div className="text-muted-foreground rounded-lg border px-3 py-2 text-xs">
            Обновление приостановлено, пока вкладка неактивна. Память и процессор не расходуются на журнал.
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-3">
          {[
            <Card className="xkeen-connection-metric" key="request">
              <CardContent className="flex items-center gap-3 pt-5">
                <motion.div
                  className="rounded-lg bg-sky-500/10 p-2 text-sky-500"
                  animate={!reduceMotion && totals.requestRate > 0 ? { y: [0, -3, 0] } : { y: 0 }}
                  transition={{ duration: 1.8, repeat: totals.requestRate > 0 ? Infinity : 0, ease: 'easeInOut' }}
                >
                  <IconArrowUp />
                </motion.div>
                <div>
                  <div className="text-muted-foreground text-xs">Исходящий трафик</div>
                  <AnimatedValue className="text-xl font-semibold tabular-nums" value={`${formatBytes(totals.requestRate)}/с`} />
                  <div className="text-muted-foreground text-xs">всего {formatBytes(totals.request)}</div>
                </div>
              </CardContent>
            </Card>,
            <Card className="xkeen-connection-metric" key="response">
              <CardContent className="flex items-center gap-3 pt-5">
                <motion.div
                  className="rounded-lg bg-emerald-500/10 p-2 text-emerald-500"
                  animate={!reduceMotion && totals.responseRate > 0 ? { y: [0, 3, 0] } : { y: 0 }}
                  transition={{ duration: 1.8, repeat: totals.responseRate > 0 ? Infinity : 0, ease: 'easeInOut' }}
                >
                  <IconArrowDown />
                </motion.div>
                <div>
                  <div className="text-muted-foreground text-xs">Входящий трафик</div>
                  <AnimatedValue className="text-xl font-semibold tabular-nums" value={`${formatBytes(totals.responseRate)}/с`} />
                  <div className="text-muted-foreground text-xs">всего {formatBytes(totals.response)}</div>
                </div>
              </CardContent>
            </Card>,
            <Card className="xkeen-connection-metric" key="connections">
              <CardContent className="pt-5">
                <div className="text-muted-foreground text-xs">Активные соединения</div>
                <AnimatedValue className="mt-1 text-xl font-semibold" value={filteredConnections.length} />
                <div className="text-muted-foreground text-xs">Обновляется в реальном времени</div>
              </CardContent>
            </Card>,
          ].map((card, index) => (
            <motion.div
              key={card.key}
              initial={reduceMotion ? false : { opacity: 0, y: 16, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              whileHover={reduceMotion ? undefined : { y: -3 }}
              transition={{ duration: 0.28, delay: reduceMotion ? 0 : 0.06 + index * 0.05, ease: 'easeOut' }}
            >
              {card}
            </motion.div>
          ))}
        </div>

        {deviceStats.length > 0 && (
          <Card className="xkeen-devices-panel">
            <CardHeader className="grid-cols-[1fr_auto]">
              <div>
                <CardTitle>Устройства</CardTitle>
                <CardDescription>Устройства с активным сетевым трафиком</CardDescription>
              </div>
              {deviceIp !== 'all' && (
                <Button variant="outline" size="sm" onClick={() => setDeviceIp('all')}>
                  Показать все
                </Button>
              )}
            </CardHeader>
            <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {deviceStats.map((item) => {
                const selected = deviceIp === item.device.ip
                return (
                  <div
                    key={item.device.ip}
                    className={`xkeen-device-card min-w-0 rounded-lg border p-3 ${selected ? 'border-primary bg-primary/5' : 'bg-card'}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate font-medium">{item.device.name}</div>
                        <div className="text-muted-foreground truncate font-mono text-xs">{item.device.ip}</div>
                      </div>
                      <div className="shrink-0 text-right text-xs tabular-nums">
                        <span className="block text-sky-500">↑ {formatBytes(item.request)}/с</span>
                        <span className="block text-emerald-500">↓ {formatBytes(item.response)}/с</span>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1">
                      <Badge variant="outline">{item.count} соедин.</Badge>
                      {item.vpn > 0 && <Badge variant="emerald">Использует VPN</Badge>}
                      {item.direct > 0 && <Badge variant="amber">Есть прямые</Badge>}
                    </div>
                    <div className="text-muted-foreground mt-2 truncate text-xs">
                      {[item.device.ssid, item.device.interface, item.device.mac].filter(Boolean).join(' · ')}
                    </div>
                    <Button
                      className="mt-3 w-full"
                      variant={selected ? 'default' : 'outline'}
                      size="sm"
                      onClick={() => {
                        setDeviceIp(selected ? 'all' : item.device.ip)
                        setScope('devices')
                      }}
                    >
                      {selected ? 'Убрать фильтр' : 'Фильтровать'}
                    </Button>
                  </div>
                )
              })}
            </CardContent>
          </Card>
        )}

        <motion.div
          initial={reduceMotion ? false : { opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.32, delay: reduceMotion ? 0 : 0.12 }}
        >
          <Card className="xkeen-events-panel">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                Живой журнал запросов
                <motion.span
                  className="size-2 rounded-full bg-emerald-500"
                  animate={
                    !reduceMotion && streamOnline
                      ? {
                          opacity: [0.3, 1, 0.3],
                          boxShadow: ['0 0 0 0 rgba(16,185,129,0)', '0 0 0 6px rgba(16,185,129,.12)', '0 0 0 0 rgba(16,185,129,0)'],
                        }
                      : { opacity: streamOnline ? 1 : 0.25 }
                  }
                  transition={!reduceMotion && streamOnline ? { duration: 1.5, repeat: Infinity } : { duration: 0.2 }}
                />
              </CardTitle>
              <CardDescription>Последние сетевые запросы и ответы в реальном времени</CardDescription>
            </CardHeader>
            <CardContent className="px-0">
              {protocolCategories.length > 0 && (
                <div className="flex flex-wrap gap-1.5 px-4 pb-3">
                  <button type="button" onClick={() => setProtocolCategory('all')}>
                    <Badge variant={protocolCategory === 'all' ? 'sky' : 'outline'}>Все категории · {connections.length}</Badge>
                  </button>
                  {protocolCategories.map(([category, count]) => (
                    <motion.button
                      key={category}
                      type="button"
                      whileTap={reduceMotion ? undefined : { scale: 0.97 }}
                      onClick={() => setProtocolCategory(category)}
                    >
                      <Badge variant={protocolCategory === category ? 'sky' : 'outline'}>
                        {category} · {count}
                      </Badge>
                    </motion.button>
                  ))}
                </div>
              )}
              <motion.div
                className="grid gap-2 px-4 pb-4 md:grid-cols-2 xl:grid-cols-4"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.25, delay: reduceMotion ? 0 : 0.2 }}
              >
                <div className="relative">
                  <IconSearch className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
                  <Input
                    className="pl-9"
                    placeholder="IP, сервис, ссылка, устройство, порт…"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
                <Select value={deviceIp} onValueChange={(value) => value && setDeviceIp(value)}>
                  <SelectTrigger aria-label="Устройство">
                    <span className="max-w-48 truncate">
                      {selectedDevice ? `${selectedDevice.name} · ${selectedDevice.ip}` : 'Все устройства'}
                    </span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Все устройства</SelectItem>
                    {devices.map((item) => (
                      <SelectItem key={`${item.ip}-${item.mac}`} value={item.ip}>
                        {item.name} · {item.ip}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={vpnStatus} onValueChange={(value) => value && setVpnStatus(value)}>
                  <SelectTrigger aria-label="Маршрут">
                    <span>{routeLabel[vpnStatus]}</span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Любой маршрут</SelectItem>
                    <SelectItem value="vpn">VPN подтверждён</SelectItem>
                    <SelectItem value="vpn_policy">VPN назначен</SelectItem>
                    <SelectItem value="direct">Напрямую</SelectItem>
                    <SelectItem value="bypass">Локальный</SelectItem>
                    <SelectItem value="blocked">Заблокирован</SelectItem>
                    <SelectItem value="unknown">Не определён</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={protocol} onValueChange={(value) => value && setProtocol(value)}>
                  <SelectTrigger aria-label="Протокол">
                    <span>{protocol === 'all' ? 'Любой транспорт' : protocol.toUpperCase()}</span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Любой транспорт</SelectItem>
                    {protocols.map((item) => (
                      <SelectItem key={item} value={item}>
                        {item.toUpperCase()}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={applicationProtocol} onValueChange={(value) => value && setApplicationProtocol(value)}>
                  <SelectTrigger aria-label="Прикладной протокол">
                    <span className="truncate">{applicationProtocol === 'all' ? 'Все прикладные протоколы' : applicationProtocol}</span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Все прикладные протоколы</SelectItem>
                    {applicationProtocols.map((item) => (
                      <SelectItem key={item} value={item}>
                        {item}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={protocolCategory} onValueChange={(value) => value && setProtocolCategory(value)}>
                  <SelectTrigger aria-label="Категория протокола">
                    <span className="truncate">{protocolCategory === 'all' ? 'Все категории' : protocolCategory}</span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Все категории</SelectItem>
                    {protocolCategories.map(([category, count]) => (
                      <SelectItem key={category} value={category}>
                        {category} · {count}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={direction} onValueChange={(value) => value && setDirection(value)}>
                  <SelectTrigger aria-label="Направление">
                    <span>{directionLabel[direction]}</span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Запросы и входящие</SelectItem>
                    <SelectItem value="outbound">Исходящие запросы</SelectItem>
                    <SelectItem value="inbound">Входящие запросы</SelectItem>
                    <SelectItem value="router">Запросы роутера</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={scope} onValueChange={(value) => value && setScope(value)}>
                  <SelectTrigger aria-label="Область">
                    <span>{scopeLabel[scope]}</span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="devices">Только устройства</SelectItem>
                    <SelectItem value="all">Весь трафик</SelectItem>
                    <SelectItem value="router">Только роутер</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={sortMode} onValueChange={(value) => value && setSortMode(value)}>
                  <SelectTrigger aria-label="Сортировка">
                    <span>
                      {sortMode === 'latest' ? 'Сначала последние' : sortMode === 'active' ? 'Сначала активные' : 'Сначала больше данных'}
                    </span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="latest">Сначала последние</SelectItem>
                    <SelectItem value="active">Сначала активные</SelectItem>
                    <SelectItem value="data">Сначала больше данных</SelectItem>
                  </SelectContent>
                </Select>
                <Button variant="outline" disabled={!hasFilters} onClick={clearFilters}>
                  <IconX data-icon="inline-start" />
                  Сбросить
                </Button>
              </motion.div>

              <div className="xkeen-event-scroll" role="region" aria-label="Живой журнал сетевых запросов" tabIndex={0}>
                <AnimatePresence mode="wait" initial={false}>
                  {loading ? (
                    <motion.div
                      key="loading"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      className="text-muted-foreground flex h-40 items-center justify-center gap-2"
                    >
                      <Spinner /> Загрузка запросов…
                    </motion.div>
                  ) : !data?.success ? (
                    <motion.div
                      key="error"
                      initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="text-destructive px-4 py-10 text-center"
                    >
                      {data?.error ?? 'Соединения недоступны'}
                    </motion.div>
                  ) : filteredEvents.length ? (
                    <motion.div
                      key="rows"
                      initial={reduceMotion ? false : { opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      className="border-t"
                    >
                      {visibleEvents.map((connection) => {
                        const remote = remoteDetails(connection)
                        const open = expanded === connection.event_id
                        return (
                          <motion.div
                            key={connection.event_id}
                            data-event-id={connection.event_id}
                            data-event-at={connection.event_at}
                            initial={
                              connection.highlight_until > 0 && !reduceMotion ? { y: -18, backgroundColor: 'rgba(14,165,233,.22)' } : false
                            }
                            animate={{ y: 0, backgroundColor: 'rgba(14,165,233,0)' }}
                            transition={{
                              y: { duration: 0.18, ease: 'easeOut' },
                              backgroundColor: { duration: 1.8, ease: 'easeOut' },
                            }}
                            className="xkeen-event-row relative overflow-hidden border-b last:border-b-0"
                          >
                            <button
                              type="button"
                              className="hover:bg-muted/35 relative z-10 grid w-full gap-3 px-4 py-3 text-left transition-colors lg:grid-cols-[minmax(13rem,1.15fr)_minmax(16rem,1.5fr)_minmax(10rem,.9fr)_minmax(11rem,.9fr)_minmax(9rem,.75fr)_auto] lg:items-center"
                              onClick={() => setExpanded(open ? null : connection.event_id)}
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="truncate font-medium">{connection.device?.name ?? 'Роутер'}</span>
                                </div>
                                <div className="text-muted-foreground truncate font-mono text-xs">
                                  {connection.device?.ip ?? connection.source_ip}
                                </div>
                                <div className="text-muted-foreground truncate text-xs">
                                  {connection.direction === 'inbound'
                                    ? 'Входящий запрос'
                                    : connection.direction === 'outbound'
                                      ? 'Исходящий запрос'
                                      : 'Запрос роутера'}
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                                  {activityBadge(connection)}
                                  <span className="text-muted-foreground tabular-nums" title={formatTime(connection.event_at)}>
                                    {formatTime(connection.event_at)}
                                  </span>
                                </div>
                              </div>
                              <div className="min-w-0">
                                <div className="flex min-w-0 items-center gap-2">
                                  <span className="truncate font-medium">{connection.service}</span>
                                  {connection.service_url && (
                                    <a
                                      href={connection.service_url}
                                      target="_blank"
                                      rel="noreferrer"
                                      aria-label={`Открыть ${connection.service}`}
                                      className="text-sky-500 hover:text-sky-400"
                                      onClick={(event) => event.stopPropagation()}
                                    >
                                      <IconExternalLink size={15} />
                                    </a>
                                  )}
                                </div>
                                {remote.name && (
                                  <div className="text-muted-foreground truncate text-xs" title={remote.name}>
                                    {remote.name}
                                  </div>
                                )}
                                <code className="text-xs">{endpoint(remote.ip, remote.port)}</code>
                              </div>
                              <div className="min-w-0">
                                {routeBadge(connection)}
                                <div className="text-muted-foreground mt-1 truncate text-xs" title={connection.vpn_reason}>
                                  {connection.outbound_tag || connection.vpn_reason}
                                </div>
                              </div>
                              <div>
                                <div className="flex flex-wrap gap-1">
                                  <Badge variant="sky">{connection.application_protocol}</Badge>
                                  <Badge variant="outline">{connection.protocol.toUpperCase()}</Badge>
                                </div>
                                <div className="text-muted-foreground mt-1 text-xs" title={`Источник: ${connection.protocol_source}`}>
                                  {connection.protocol_category} · {connection.state}
                                  {connection.capture_observed ? ' · tcpdump' : ''}
                                </div>
                              </div>
                              <div className="tabular-nums">
                                <AnimatedValue className="font-medium text-sky-500" value={`↑ ${formatBytes(connection.request_rate)}/с`} />
                                <div className="text-muted-foreground text-xs">
                                  отправлено {formatBytes(connection.bytes_up)} · {connection.packets_up} пак.
                                </div>
                                {connection.request_delta > 0 && (
                                  <div className="text-xs font-medium text-sky-500">
                                    +{formatBytes(connection.request_delta)} в последнем запросе
                                  </div>
                                )}
                              </div>
                              <div className="flex items-center justify-between gap-3 tabular-nums">
                                <div>
                                  <AnimatedValue
                                    className="font-medium text-emerald-500"
                                    value={`↓ ${formatBytes(connection.response_rate)}/с`}
                                  />
                                  <div className="text-muted-foreground text-xs">
                                    получено {formatBytes(connection.bytes_down)} · {connection.packets_down} пак.
                                  </div>
                                  {connection.response_delta > 0 && (
                                    <div className="text-xs font-medium text-emerald-500">
                                      +{formatBytes(connection.response_delta)} в последнем ответе
                                    </div>
                                  )}
                                </div>
                                <motion.span
                                  className="text-muted-foreground shrink-0"
                                  animate={{ rotate: open ? 180 : 0 }}
                                  transition={{ duration: reduceMotion ? 0 : 0.2 }}
                                >
                                  <IconChevronDown />
                                </motion.span>
                              </div>
                            </button>
                            <AnimatePresence initial={false}>
                              {open && (
                                <motion.div
                                  key="details"
                                  initial={reduceMotion ? false : { height: 0, opacity: 0 }}
                                  animate={{ height: 'auto', opacity: 1 }}
                                  exit={{ height: 0, opacity: 0 }}
                                  transition={{ duration: reduceMotion ? 0 : 0.24, ease: 'easeOut' }}
                                  className="overflow-hidden"
                                >
                                  <div className="bg-muted/25 grid gap-3 border-t px-4 py-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
                                    <div>
                                      <div className="text-muted-foreground text-xs">Полный путь</div>
                                      <code className="block text-xs break-all">
                                        {endpoint(connection.source_ip, connection.source_port)} →{' '}
                                        {endpoint(connection.destination_ip, connection.destination_port)}
                                      </code>
                                    </div>
                                    <div>
                                      <div className="text-muted-foreground text-xs">Почему выбран этот маршрут</div>
                                      <div>{connection.vpn_reason}</div>
                                      <div className="text-muted-foreground text-xs">
                                        Точность:{' '}
                                        {connection.vpn_confidence === 'confirmed'
                                          ? 'подтверждено Xray/типом адреса'
                                          : connection.vpn_confidence === 'policy'
                                            ? 'по политике XKeen'
                                            : 'по метке соединения'}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-muted-foreground text-xs">Время</div>
                                      <div>Создано: {formatTime(connection.first_seen)}</div>
                                      <div>
                                        Активность: {formatTime(connection.last_activity)} · таймаут {connection.timeout} с
                                      </div>
                                      <div className="text-muted-foreground text-xs">
                                        Запрос: {formatTime(connection.last_request_at)} · ответ: {formatTime(connection.last_response_at)}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-muted-foreground text-xs">Сетевые данные</div>
                                      <div>
                                        {connection.family.toUpperCase()} · mark {connection.connmark || 'нет'}
                                      </div>
                                      <div className="text-muted-foreground text-xs">
                                        {connection.application_protocol} · {connection.protocol_category} · источник{' '}
                                        {connection.protocol_source}
                                      </div>
                                      <div className="text-muted-foreground text-xs break-all">
                                        MAC: {connection.mac || connection.device?.mac || 'нет данных'}
                                      </div>
                                    </div>
                                  </div>
                                </motion.div>
                              )}
                            </AnimatePresence>
                          </motion.div>
                        )
                      })}
                      {visibleEvents.length < filteredEvents.length && (
                        <div className="xkeen-event-list-footer">
                          <span>
                            Показано {visibleEvents.length} из {filteredEvents.length}
                          </span>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setVisibleEventLimit((current) => Math.min(current + EVENT_PAGE_SIZE, filteredEvents.length))}
                          >
                            Показать ещё
                          </Button>
                        </div>
                      )}
                    </motion.div>
                  ) : (
                    <motion.div
                      key="empty"
                      initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="text-muted-foreground px-4 py-10 text-center"
                    >
                      Новые события появятся здесь по мере поступления трафика
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </CardContent>
          </Card>
        </motion.div>

        <motion.div
          initial={reduceMotion ? false : { opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.32, delay: reduceMotion ? 0 : 0.18 }}
        >
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <motion.span
                  animate={!reduceMotion && history.length ? { rotate: [0, -8, 8, 0] } : { rotate: 0 }}
                  transition={{ duration: 3, repeat: history.length ? Infinity : 0, repeatDelay: 2 }}
                >
                  <IconHistory />
                </motion.span>
                История за 5 минут
              </CardTitle>
              <CardDescription>Наведите на столбец для деталей или выберите устройство справа.</CardDescription>
            </CardHeader>
            <CardContent>
              <AnimatePresence mode="wait" initial={false}>
                {history.length ? (
                  <motion.div
                    key="chart"
                    initial={reduceMotion ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_18rem]"
                  >
                    <div className="bg-muted/15 relative min-w-0 rounded-xl border p-3">
                      <div className="mb-3 flex min-h-12 items-center justify-between gap-3 text-xs">
                        <div>
                          <div className="font-medium">
                            {historyDevice === 'all'
                              ? 'Все устройства'
                              : historyDeviceStats.find((item) => item.ip === historyDevice)?.name}
                          </div>
                          <div className="text-muted-foreground">пик {formatBytes(historyMax)}/с</div>
                        </div>
                        {hoveredHistory && (
                          <div className="bg-card rounded-lg border px-3 py-2 text-right shadow-lg">
                            <div className="font-medium">{formatTime(hoveredHistory.timestamp)}</div>
                            <div className="text-muted-foreground">
                              {formatBytes(historyValue(hoveredHistory))}/с · {hoveredHistory.connections} соедин.
                            </div>
                          </div>
                        )}
                      </div>
                      <div className="flex h-56 items-end gap-px border-b" aria-label="История трафика по устройствам">
                        {renderedHistory.map((point) => {
                          const selected = point.devices?.find((item) => item.ip === historyDevice)
                          return (
                            <button
                              type="button"
                              key={point.timestamp}
                              className="group flex h-full min-w-px flex-1 flex-col justify-end outline-none hover:bg-sky-500/10 focus-visible:bg-sky-500/15"
                              onMouseEnter={() => setHoveredHistory(point)}
                              onMouseLeave={() => setHoveredHistory(null)}
                              onFocus={() => setHoveredHistory(point)}
                            >
                              {historyDevice === 'all' ? (
                                visibleHistoryDevices.map((device, index) => {
                                  const value = point.devices?.find((item) => item.ip === device.ip)
                                  const rate = (value?.rate_up ?? 0) + (value?.rate_down ?? 0)
                                  return (
                                    <span
                                      key={device.ip}
                                      className="block w-full transition-opacity group-hover:opacity-100"
                                      style={{
                                        height: `${Math.max(rate > 0 ? 1 : 0, (rate / historyMax) * 224)}px`,
                                        background: HISTORY_COLORS[index],
                                      }}
                                    />
                                  )
                                })
                              ) : (
                                <>
                                  <span
                                    className="block w-full bg-emerald-500/80"
                                    style={{
                                      height: `${Math.max(selected?.rate_down ? 1 : 0, ((selected?.rate_down ?? 0) / historyMax) * 224)}px`,
                                    }}
                                  />
                                  <span
                                    className="block w-full bg-sky-500/80"
                                    style={{
                                      height: `${Math.max(selected?.rate_up ? 1 : 0, ((selected?.rate_up ?? 0) / historyMax) * 224)}px`,
                                    }}
                                  />
                                </>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <div className="rounded-xl border p-2">
                      <button
                        type="button"
                        onClick={() => setHistoryDevice('all')}
                        className={`mb-1 flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm ${historyDevice === 'all' ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'}`}
                      >
                        <span>Все устройства</span>
                        <span>{historyDeviceStats.length}</span>
                      </button>
                      {historyDeviceStats.map((device, index) => (
                        <button
                          type="button"
                          key={device.ip}
                          onClick={() => setHistoryDevice(device.ip)}
                          className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm ${historyDevice === device.ip ? 'bg-primary/15 text-foreground' : 'hover:bg-muted'}`}
                        >
                          <span
                            className="size-2.5 shrink-0 rounded-sm"
                            style={{ background: HISTORY_COLORS[index % HISTORY_COLORS.length] }}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{device.name}</span>
                            <span className="text-muted-foreground block truncate font-mono text-[11px]">{device.ip}</span>
                          </span>
                          <span className="text-muted-foreground text-xs tabular-nums">
                            {formatBytes(device.total / Math.max(1, history.length))}/с
                          </span>
                        </button>
                      ))}
                    </div>
                  </motion.div>
                ) : (
                  <motion.div
                    key="no-chart"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="text-muted-foreground py-8 text-center"
                  >
                    История появится после подключения потока
                  </motion.div>
                )}
              </AnimatePresence>
            </CardContent>
          </Card>
        </motion.div>
      </div>
    </motion.div>
  )
}
