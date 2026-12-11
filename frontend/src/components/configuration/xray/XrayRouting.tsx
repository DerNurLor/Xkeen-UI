import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { apiCall } from '@/lib/api'
import { appendPingEntries, fetchPingHistory, useAppActions, usePingHistoryStore, useSettings, type PingEntry } from '@/lib/store'
import { cn } from '@/lib/utils'
import {
  IconActivityHeartbeat,
  IconArrowRight,
  IconBrandFacebook,
  IconBrandOpenai,
  IconBrandReddit,
  IconBrandTelegram,
  IconBrandTwitch,
  IconBrandX,
  IconBrandYoutube,
  IconBulb,
  IconDeviceDesktop,
  IconEdit,
  IconPlugConnected,
  IconPlus,
  IconRefresh,
  IconRoute,
  IconSearch,
  IconShieldCheck,
  IconTrash,
  IconWorld,
} from '@tabler/icons-react'
import { useEffect, useMemo, useState } from 'react'

type MatchType = 'domain' | 'ip' | 'device'
type DestinationType = 'subscription' | 'server' | 'direct' | 'block'
type Network = 'tcp' | 'udp' | 'tcp,udp'

interface ManagedRoute {
  id: string
  name: string
  enabled: boolean
  priority: number
  matchType: MatchType
  values: string[]
  destinationType: DestinationType
  subscriptionId: string
  serverTag: string
  network: Network
  port: string
  source: string[]
  inboundTags: string[]
  selectionMode: 'leastPing' | 'random'
  preferredServerTags: string[]
  fallbackServerTags: string[]
  disabledServerTags: string[]
  serverPriorities: Record<string, number>
  blockOnFailure: boolean
  probeAttempts: number
}

interface Destination {
  subscriptionId: string
  subscriptionName: string
  serverTag: string
  serverName: string
  healthTag: string
}

interface OutboundCheck {
  tag: string
  success: boolean
  latency_ms: number
  status?: number
  error?: string
}

interface ServerTestResponse {
  success: boolean
  error?: string
  results?: OutboundCheck[]
}

interface RouteProbe {
  success: boolean
  mode: 'subscription' | 'server' | 'direct'
  url: string
  attempts: OutboundCheck[]
  decision: {
    routeName: string
    destinationType: DestinationType
    sourceIp: string
    blockOnFailure: boolean
    failoverEnabled: boolean
    fallbackUsed: boolean
  }
}

interface RouteProbeResponse {
  success: boolean
  error?: string
  probe?: RouteProbe
}

interface SystemSummary {
  domainStrategy: string
  unmanagedRules: number
  managedRules: number
  defaultRoute: string
  defaultCandidates: string[]
}

interface RoutingDevice {
  ip: string
  name: string
  mac: string
  interface: string
  ssid: string
}

interface DevicesResponse {
  success: boolean
  devices?: RoutingDevice[]
}

interface RoutingResponse {
  success: boolean
  error?: string
  routes?: ManagedRoute[]
  destinations?: Destination[]
  system?: SystemSummary
}

interface RouteTestResult {
  target: string
  outcome: 'matched' | 'default' | 'error'
  outbound: string | null
  rule: { index: number; text: string; detail?: string | null } | null
  balancer: { tag: string; selector: string[] } | null
  resolvedIps: string[]
  error: string | null
}

interface RouteTestResponse {
  success: boolean
  error?: string
  results?: RouteTestResult[]
  warnings?: string[]
}

interface RouteTemplate {
  id: string
  name: string
  color: string
  icon: typeof IconWorld
  values: string[]
}

const TEMPLATES: RouteTemplate[] = [
  {
    id: 'youtube',
    name: 'YouTube',
    color: 'text-red-400',
    icon: IconBrandYoutube,
    values: ['youtube.com', 'youtu.be', 'googlevideo.com', 'ytimg.com', 'youtubei.googleapis.com', 'youtube-nocookie.com'],
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    color: 'text-emerald-400',
    icon: IconBrandOpenai,
    values: ['chatgpt.com', 'openai.com', 'oaistatic.com', 'oaiusercontent.com', 'auth.openai.com'],
  },
  { id: 'grok', name: 'Grok', color: 'text-sky-400', icon: IconBulb, values: ['grok.com', 'x.ai'] },
  { id: 'x', name: 'X', color: 'text-foreground', icon: IconBrandX, values: ['x.com', 'twitter.com', 'twimg.com', 't.co'] },
  {
    id: 'reddit',
    name: 'Reddit',
    color: 'text-orange-400',
    icon: IconBrandReddit,
    values: ['reddit.com', 'redd.it', 'redditstatic.com', 'redditmedia.com'],
  },
  { id: 'twitch', name: 'Twitch', color: 'text-violet-400', icon: IconBrandTwitch, values: ['twitch.tv', 'ttvnw.net', 'jtvnw.net'] },
  {
    id: 'facebook',
    name: 'Facebook',
    color: 'text-blue-400',
    icon: IconBrandFacebook,
    values: ['facebook.com', 'fbcdn.net', 'fbsbx.com', 'messenger.com'],
  },
  {
    id: 'telegram',
    name: 'Telegram',
    color: 'text-sky-400',
    icon: IconBrandTelegram,
    values: ['telegram.org', 'telegram.me', 'telegram.dog', 't.me'],
  },
  {
    id: 'discord',
    name: 'Discord',
    color: 'text-indigo-400',
    icon: IconActivityHeartbeat,
    values: ['discord.com', 'discord.gg', 'discordapp.com', 'discordapp.net', 'discordcdn.com'],
  },
  { id: 'instagram', name: 'Instagram', color: 'text-pink-400', icon: IconWorld, values: ['instagram.com', 'cdninstagram.com'] },
]

const emptyRoute = (): ManagedRoute => ({
  id: '',
  name: '',
  enabled: true,
  priority: 100,
  matchType: 'domain',
  values: [],
  destinationType: 'subscription',
  subscriptionId: '',
  serverTag: '',
  network: 'tcp,udp',
  port: '',
  source: [],
  inboundTags: ['redirect', 'tproxy'],
  selectionMode: 'leastPing',
  preferredServerTags: [],
  fallbackServerTags: [],
  disabledServerTags: [],
  serverPriorities: {},
  blockOnFailure: true,
  probeAttempts: 5,
})

let routingSnapshot: {
  routes: ManagedRoute[]
  destinations: Destination[]
  devices: RoutingDevice[]
  system: SystemSummary | null
} | null = null

function firstTestTarget(route: ManagedRoute): string {
  if (route.matchType === 'device') return 'api.ipify.org'
  return (route.values[0] ?? '').replace(/^(domain|full|keyword):/, '').replace(/^geosite:/, '')
}

function destinationLabel(route: ManagedRoute, destinations: Destination[]): string {
  if (route.destinationType === 'direct') return 'Напрямую'
  if (route.destinationType === 'block') return 'Заблокировать'
  if (route.destinationType === 'server')
    return destinations.find((item) => item.serverTag === route.serverTag)?.serverName ?? route.serverTag
  return destinations.find((item) => item.subscriptionId === route.subscriptionId)?.subscriptionName ?? 'Подписка недоступна'
}

function destinationValueForRoute(route: ManagedRoute | undefined): string {
  if (!route) return ''
  if (route.destinationType === 'subscription') return `subscription:${route.subscriptionId}`
  if (route.destinationType === 'server') return `server:${route.serverTag}`
  return route.destinationType
}

function lastServerPing(destination: Destination, history: Record<string, PingEntry[]>): PingEntry | undefined {
  return history[destination.serverTag]?.at(-1) ?? history[destination.healthTag]?.at(-1)
}

function pingText(ping?: PingEntry): string {
  if (!ping) return 'не проверен'
  if (ping.error || ping.delay <= 0) return 'нет связи'
  return `${ping.delay} мс`
}

function probeUrl(target: string): string {
  const trimmed = target.trim()
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

function RouteEditor({
  route,
  destinations,
  busy,
  pingHistory,
  testingServer,
  onChange,
  onClose,
  onSave,
  onTestServer,
}: {
  route: ManagedRoute
  destinations: Destination[]
  busy: boolean
  pingHistory: Record<string, PingEntry[]>
  testingServer: string
  onChange: (route: ManagedRoute) => void
  onClose: () => void
  onSave: () => void
  onTestServer: (destination: Destination) => void
}) {
  const [serverQuery, setServerQuery] = useState('')
  const [valuesDraft, setValuesDraft] = useState(() => route.values.join('\n'))
  const [sourceDraft, setSourceDraft] = useState(() => route.source.join(', '))
  const [inboundTagsDraft, setInboundTagsDraft] = useState(() => route.inboundTags.join(', '))
  const [priorityDraft, setPriorityDraft] = useState(() => String(route.priority))
  const [probeAttemptsDraft, setProbeAttemptsDraft] = useState(() => String(route.probeAttempts))
  const subscriptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of destinations) map.set(item.subscriptionId, item.subscriptionName)
    return [...map.entries()]
  }, [destinations])
  const destinationValue = destinationValueForRoute(route)
  const visibleDestinations = useMemo(() => {
    const needle = serverQuery.trim().toLocaleLowerCase('ru')
    return destinations
      .filter((item) => !needle || `${item.serverName} ${item.subscriptionName}`.toLocaleLowerCase('ru').includes(needle))
      .sort((left, right) => {
        const a = lastServerPing(left, pingHistory)
        const b = lastServerPing(right, pingHistory)
        const av = a && !a.error && a.delay > 0 ? a.delay : Number.MAX_SAFE_INTEGER
        const bv = b && !b.error && b.delay > 0 ? b.delay : Number.MAX_SAFE_INTEGER
        return av - bv || left.serverName.localeCompare(right.serverName, 'ru')
      })
  }, [destinations, pingHistory, serverQuery])
  const valid =
    route.name.trim() &&
    (route.matchType === 'device' ? route.source.length > 0 : route.values.length > 0) &&
    (route.destinationType === 'direct' || route.destinationType === 'block' || route.subscriptionId || route.serverTag)
  const policyServers = visibleDestinations.filter((item) =>
    route.destinationType === 'server'
      ? item.serverTag === route.serverTag || item.serverTag !== route.serverTag
      : item.subscriptionId === route.subscriptionId
  )
  const enabledServerCount = policyServers.filter((item) => isServerEnabled(item.serverTag)).length
  const priorityCount = new Set(
    policyServers.filter((item) => isServerEnabled(item.serverTag)).map((item) => serverPriority(item.serverTag))
  ).size

  function setDestination(value: string) {
    if (value === 'direct' || value === 'block')
      onChange({
        ...route,
        destinationType: value,
        subscriptionId: '',
        serverTag: '',
        preferredServerTags: [],
        fallbackServerTags: [],
        disabledServerTags: [],
        serverPriorities: {},
      })
    else if (value.startsWith('subscription:'))
      onChange({
        ...route,
        destinationType: 'subscription',
        subscriptionId: value.slice(13),
        serverTag: '',
        preferredServerTags: [],
        fallbackServerTags: [],
        disabledServerTags: [],
        serverPriorities: {},
      })
    else if (value.startsWith('server:')) {
      const serverTag = value.slice(7)
      const item = destinations.find((candidate) => candidate.serverTag === serverTag)
      onChange({
        ...route,
        destinationType: 'server',
        subscriptionId: item?.subscriptionId ?? '',
        serverTag,
        preferredServerTags: [],
        fallbackServerTags: [],
        disabledServerTags: [],
        serverPriorities: { [serverTag]: 1 },
      })
    }
  }

  function isServerEnabled(tag: string) {
    if (route.destinationType === 'server') return tag === route.serverTag || route.fallbackServerTags.includes(tag)
    return !route.disabledServerTags.includes(tag)
  }

  function serverPriority(tag: string) {
    if (route.destinationType === 'server' && tag === route.serverTag) return 1
    return Math.max(
      route.destinationType === 'server' ? 2 : 1,
      Math.min(5, route.serverPriorities[tag] ?? (route.destinationType === 'server' ? 2 : 1))
    )
  }

  function togglePolicyServer(tag: string, enabled: boolean) {
    if (route.destinationType === 'server') {
      if (tag === route.serverTag) return
      onChange({
        ...route,
        fallbackServerTags: enabled
          ? [...new Set([...route.fallbackServerTags, tag])]
          : route.fallbackServerTags.filter((item) => item !== tag),
        serverPriorities: enabled ? { ...route.serverPriorities, [tag]: serverPriority(tag) } : route.serverPriorities,
      })
      return
    }
    onChange({
      ...route,
      disabledServerTags: enabled
        ? route.disabledServerTags.filter((item) => item !== tag)
        : [...new Set([...route.disabledServerTags, tag])],
    })
  }

  function setServerPriority(tag: string, priority: number) {
    const normalized = Math.max(route.destinationType === 'server' ? 2 : 1, Math.min(5, priority))
    onChange({
      ...route,
      fallbackServerTags:
        route.destinationType === 'server' && tag !== route.serverTag
          ? [...new Set([...route.fallbackServerTags, tag])]
          : route.fallbackServerTags,
      serverPriorities: { ...route.serverPriorities, [tag]: normalized },
    })
  }

  function enableAllServers() {
    if (route.destinationType === 'subscription') onChange({ ...route, disabledServerTags: [] })
    else
      onChange({
        ...route,
        fallbackServerTags: policyServers.filter((item) => item.serverTag !== route.serverTag).map((item) => item.serverTag),
      })
  }

  function applyFastPrimaryPreset() {
    const sorted = [...policyServers].sort((left, right) => {
      const a = lastServerPing(left, pingHistory)
      const b = lastServerPing(right, pingHistory)
      return (
        (a && !a.error && a.delay > 0 ? a.delay : Number.MAX_SAFE_INTEGER) -
        (b && !b.error && b.delay > 0 ? b.delay : Number.MAX_SAFE_INTEGER)
      )
    })
    const primary = new Set(
      sorted
        .filter((item) => {
          const ping = lastServerPing(item, pingHistory)
          return ping && !ping.error && ping.delay > 0
        })
        .slice(0, 3)
        .map((item) => item.serverTag)
    )
    if (route.destinationType === 'server') primary.add(route.serverTag)
    const priorities = Object.fromEntries(sorted.map((item) => [item.serverTag, primary.has(item.serverTag) ? 1 : 2]))
    onChange({
      ...route,
      disabledServerTags: [],
      fallbackServerTags:
        route.destinationType === 'server' ? sorted.filter((item) => item.serverTag !== route.serverTag).map((item) => item.serverTag) : [],
      serverPriorities: priorities,
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92dvh] max-w-3xl! overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{route.id ? 'Изменить маршрут' : 'Новый маршрут'}</DialogTitle>
          <DialogDescription>Укажите сайты или IP и выберите, через какой сервер они должны работать.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-5 py-2">
          <div className="grid gap-2">
            <Label htmlFor="route-name">Название</Label>
            <Input
              id="route-name"
              value={route.name}
              onChange={(event) => onChange({ ...route, name: event.target.value })}
              placeholder="Например, YouTube через Европу"
              autoFocus
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-[180px_1fr]">
            <div className="grid content-start gap-2">
              <Label>Тип адресов</Label>
              <Select
                value={route.matchType}
                onValueChange={(value) => {
                  setValuesDraft('')
                  onChange({ ...route, matchType: value as MatchType, values: [] })
                }}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="domain">Сайты и сервисы</SelectItem>
                  <SelectItem value="ip">IP и подсети</SelectItem>
                  <SelectItem value="device">Устройство целиком</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              {route.matchType === 'device' ? (
                <div className="bg-muted/25 flex min-h-32 items-center rounded-xl border p-4">
                  <div>
                    <div className="font-medium">Весь трафик устройства</div>
                    <div className="text-muted-foreground mt-1 font-mono text-xs">
                      {route.source.join(', ') || 'IP устройства не указан'}
                    </div>
                    <p className="text-muted-foreground mt-2 text-xs">
                      Правило применяется раньше общих DIRECT-правил, включая российские адреса.
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  <Label htmlFor="route-values">
                    {route.matchType === 'domain' ? 'Домены — по одному на строку' : 'IP или CIDR — по одному на строку'}
                  </Label>
                  <Textarea
                    id="route-values"
                    className="min-h-32 font-mono text-sm"
                    value={valuesDraft}
                    onChange={(event) => {
                      setValuesDraft(event.target.value)
                      onChange({
                        ...route,
                        values: event.target.value
                          .split('\n')
                          .map((value) => value.trim())
                          .filter(Boolean),
                      })
                    }}
                    placeholder={route.matchType === 'domain' ? 'example.com\ncdn.example.com' : '203.0.113.10\n2001:db8::/32'}
                  />
                  <p className="text-muted-foreground text-xs">Для домена автоматически учитываются его поддомены.</p>
                </>
              )}
            </div>
          </div>
          <div className="grid gap-2">
            <Label>Куда направлять</Label>
            <div className="relative">
              <IconSearch className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
              <Input
                className="pl-9"
                value={serverQuery}
                onChange={(event) => setServerQuery(event.target.value)}
                placeholder="Найти сервер или страну"
              />
            </div>
            <Select value={destinationValue} onValueChange={setDestination}>
              <SelectTrigger className="w-full">
                <SelectValue>{destinationLabel(route, destinations)}</SelectValue>
              </SelectTrigger>
              <SelectContent position="popper" className="max-h-80">
                <SelectGroup>
                  <SelectLabel>Системные маршруты</SelectLabel>
                  <SelectItem value="direct">Напрямую, без VPN</SelectItem>
                  <SelectItem value="block">Заблокировать</SelectItem>
                </SelectGroup>
                <SelectGroup>
                  <SelectLabel>Все серверы подписки</SelectLabel>
                  {subscriptions.map(([id, name]) => (
                    <SelectItem key={id} value={`subscription:${id}`}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectGroup>
                <SelectGroup>
                  <SelectLabel>Конкретный сервер</SelectLabel>
                  {visibleDestinations.map((item) => (
                    <SelectItem key={item.serverTag} value={`server:${item.serverTag}`}>
                      <span className="flex min-w-0 items-center justify-between gap-3">
                        <span className="truncate">
                          {item.serverName} · {item.subscriptionName}
                        </span>
                        <span
                          className={cn(
                            'shrink-0 text-[11px] tabular-nums',
                            !lastServerPing(item, pingHistory) && 'text-muted-foreground',
                            lastServerPing(item, pingHistory)?.error && 'text-red-400',
                            lastServerPing(item, pingHistory) && !lastServerPing(item, pingHistory)?.error && 'text-emerald-400'
                          )}
                        >
                          {pingText(lastServerPing(item, pingHistory))}
                        </span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            {route.destinationType === 'subscription' && (
              <p className="text-muted-foreground text-xs">Xray выберет доступный сервер этой подписки с наименьшей задержкой.</p>
            )}
            {route.destinationType === 'server' &&
              (() => {
                const selected = destinations.find((item) => item.serverTag === route.serverTag)
                const ping = selected ? lastServerPing(selected, pingHistory) : undefined
                return selected ? (
                  <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
                    <span
                      className={cn(
                        'text-xs',
                        !ping && 'text-muted-foreground',
                        ping?.error && 'text-red-400',
                        ping && !ping.error && 'text-emerald-400'
                      )}
                    >
                      Состояние сервера: {pingText(ping)}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={testingServer === selected.serverTag}
                      onClick={() => onTestServer(selected)}
                    >
                      {testingServer === selected.serverTag ? <Spinner /> : <IconActivityHeartbeat data-icon="inline-start" />}
                      Проверить сервер
                    </Button>
                  </div>
                ) : null
              })()}
          </div>
          {(route.destinationType === 'subscription' || route.destinationType === 'server') && (
            <div className="grid gap-3 rounded-xl border p-4">
              <div>
                <div className="font-medium">Надёжность маршрута</div>
                <div className="text-muted-foreground text-xs">Автоматическое переключение использует только выбранные ниже серверы.</div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid gap-2">
                  <Label>Выбор сервера</Label>
                  <Select
                    value={route.selectionMode}
                    onValueChange={(value) => onChange({ ...route, selectionMode: value as ManagedRoute['selectionMode'] })}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="leastPing">Самый быстрый доступный</SelectItem>
                      <SelectItem value="random">Распределять случайно</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="route-probe-attempts">Попыток при проверке</Label>
                  <Input
                    id="route-probe-attempts"
                    type="number"
                    min={1}
                    max={5}
                    value={probeAttemptsDraft}
                    onChange={(event) => {
                      const value = event.target.value
                      setProbeAttemptsDraft(value)
                      if (value !== '' && Number.isFinite(Number(value))) {
                        onChange({ ...route, probeAttempts: Math.max(1, Math.min(5, Number(value))) })
                      }
                    }}
                    onBlur={() => {
                      const value = Math.max(1, Math.min(5, Number(probeAttemptsDraft) || 1))
                      setProbeAttemptsDraft(String(value))
                      onChange({ ...route, probeAttempts: value })
                    }}
                  />
                </div>
              </div>
              <div className="bg-muted/25 flex items-center justify-between rounded-lg px-3 py-2">
                <div>
                  <div className="text-sm font-medium">Блокировать при отказе VPN</div>
                  <div className="text-muted-foreground text-xs">Не выпускать этот маршрут напрямую, если все VPN-серверы недоступны.</div>
                </div>
                <Switch checked={route.blockOnFailure} onCheckedChange={(blockOnFailure) => onChange({ ...route, blockOnFailure })} />
              </div>
              <div className="grid gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <Label>Серверы и порядок переключения</Label>
                    <p className="text-muted-foreground mt-1 text-[11px]">
                      Сначала работает приоритет 1. Приоритет 2 включится только когда недоступны все серверы первого, затем 3–5.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={enableAllServers}>
                      Включить все
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={applyFastPrimaryPreset}>
                      3 быстрых + резерв
                    </Button>
                  </div>
                </div>
                <div className="max-h-64 overflow-y-auto rounded-xl border">
                  <div className="divide-y">
                    {policyServers.slice(0, 120).map((item) => {
                      const enabled = isServerEnabled(item.serverTag)
                      const primary = route.destinationType === 'server' && item.serverTag === route.serverTag
                      const ping = lastServerPing(item, pingHistory)
                      return (
                        <div
                          key={item.serverTag}
                          className={cn(
                            'grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 px-3 py-2 transition-colors',
                            !enabled && 'bg-muted/15 opacity-60'
                          )}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-sm font-medium">{item.serverName}</span>
                              {primary && <Badge variant="secondary">Основной</Badge>}
                            </div>
                            <div
                              className={cn(
                                'text-[11px] tabular-nums',
                                ping?.error ? 'text-red-400' : ping ? 'text-emerald-400' : 'text-muted-foreground'
                              )}
                            >
                              {item.subscriptionName} · {pingText(ping)}
                            </div>
                          </div>
                          <Select
                            value={String(serverPriority(item.serverTag))}
                            disabled={!enabled || primary}
                            onValueChange={(value) => setServerPriority(item.serverTag, Number(value))}
                          >
                            <SelectTrigger className="h-8 w-32">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="1">1 · основной</SelectItem>
                              <SelectItem value="2">2 · резерв</SelectItem>
                              <SelectItem value="3">3 · резерв</SelectItem>
                              <SelectItem value="4">4 · резерв</SelectItem>
                              <SelectItem value="5">5 · последний</SelectItem>
                            </SelectContent>
                          </Select>
                          <Switch
                            aria-label={`${enabled ? 'Отключить' : 'Включить'} сервер ${item.serverName}`}
                            checked={enabled}
                            disabled={primary}
                            onCheckedChange={(checked) => togglePolicyServer(item.serverTag, checked)}
                          />
                        </div>
                      )
                    })}
                  </div>
                </div>
                <p className="text-muted-foreground text-[11px]">
                  Включено: {enabledServerCount} из {policyServers.length} · уровней приоритета: {priorityCount}. Отключённые серверы не
                  участвуют ни в выборе, ни в резерве.
                </p>
              </div>
            </div>
          )}
          <div className="rounded-xl border p-4">
            <div className="mb-3 font-medium">Дополнительные условия</div>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="grid gap-2">
                <Label>Транспорт</Label>
                <Select value={route.network} onValueChange={(value) => onChange({ ...route, network: value as Network })}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="tcp,udp">TCP и UDP</SelectItem>
                    <SelectItem value="tcp">Только TCP</SelectItem>
                    <SelectItem value="udp">Только UDP</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-2">
                <Label htmlFor="route-port">Порты назначения</Label>
                <Input
                  id="route-port"
                  value={route.port}
                  onChange={(event) => onChange({ ...route, port: event.target.value })}
                  placeholder="Все или 80,443"
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="route-priority">Приоритет</Label>
                <Input
                  id="route-priority"
                  type="number"
                  value={priorityDraft}
                  onChange={(event) => {
                    const value = event.target.value
                    setPriorityDraft(value)
                    if (value !== '' && Number.isFinite(Number(value))) onChange({ ...route, priority: Number(value) })
                  }}
                  onBlur={() => {
                    const value = Number(priorityDraft) || 100
                    setPriorityDraft(String(value))
                    onChange({ ...route, priority: value })
                  }}
                />
                <p className="text-muted-foreground text-[11px]">Меньше — раньше.</p>
              </div>
              <div className="grid gap-2 sm:col-span-2">
                <Label htmlFor="route-source">Устройства / исходные IP</Label>
                <Input
                  id="route-source"
                  value={sourceDraft}
                  onChange={(event) => {
                    setSourceDraft(event.target.value)
                    onChange({
                      ...route,
                      source: event.target.value
                        .split(',')
                        .map((value) => value.trim())
                        .filter(Boolean),
                    })
                  }}
                  placeholder="Все устройства или 192.168.1.113"
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="route-inbound">Входы Xray</Label>
                <Input
                  id="route-inbound"
                  value={inboundTagsDraft}
                  onChange={(event) => {
                    setInboundTagsDraft(event.target.value)
                    onChange({
                      ...route,
                      inboundTags: event.target.value
                        .split(',')
                        .map((value) => value.trim())
                        .filter(Boolean),
                    })
                  }}
                  placeholder="redirect, tproxy"
                />
              </div>
            </div>
          </div>
          <div className="flex items-center justify-between rounded-xl border p-3">
            <div>
              <div className="font-medium">Маршрут включён</div>
              <div className="text-muted-foreground text-xs">Выключенный маршрут сохраняется, но не применяется.</div>
            </div>
            <Switch checked={route.enabled} onCheckedChange={(enabled) => onChange({ ...route, enabled })} />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              Отмена
            </Button>
            <Button disabled={!valid || busy} onClick={onSave}>
              {busy ? <Spinner /> : <IconShieldCheck data-icon="inline-start" />}
              {route.id ? 'Сохранить' : 'Создать маршрут'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function XrayRoutingPanel() {
  const { showToast } = useAppActions()
  const pingUrl = useSettings((settings) => settings.pingTestUrl)
  const pingTimeout = useSettings((settings) => settings.pingTestTimeout)
  const pingHistory = usePingHistoryStore((state) => state.history)
  const [routes, setRoutes] = useState<ManagedRoute[]>(routingSnapshot?.routes ?? [])
  const [destinations, setDestinations] = useState<Destination[]>(routingSnapshot?.destinations ?? [])
  const [devices, setDevices] = useState<RoutingDevice[]>(routingSnapshot?.devices ?? [])
  const [system, setSystem] = useState<SystemSummary | null>(routingSnapshot?.system ?? null)
  const [loading, setLoading] = useState(!routingSnapshot)
  const [busy, setBusy] = useState('')
  const [editor, setEditor] = useState<ManagedRoute | null>(null)
  const [testTargets, setTestTargets] = useState<Record<string, string>>({})
  const [testResults, setTestResults] = useState<Record<string, RouteTestResult>>({})
  const [probeResults, setProbeResults] = useState<Record<string, RouteProbe>>({})
  const [probeErrors, setProbeErrors] = useState<Record<string, string>>({})
  const [testingServer, setTestingServer] = useState('')
  const [selectedDevice, setSelectedDevice] = useState('')
  const [deviceDestination, setDeviceDestination] = useState('')
  const [devicesLoading, setDevicesLoading] = useState(false)
  const [devicesError, setDevicesError] = useState('')

  const deviceGroups = useMemo(() => {
    const groups = new Map<string, { key: string; name: string; mac: string; ssid: string; ips: string[] }>()
    for (const device of devices) {
      const key = device.mac || device.name || device.ip
      const current = groups.get(key) ?? { key, name: device.name || device.ip, mac: device.mac, ssid: device.ssid, ips: [] }
      if (!current.ips.includes(device.ip)) current.ips.push(device.ip)
      groups.set(key, current)
    }
    return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'))
  }, [devices])
  const routeSubscriptions = useMemo(() => {
    const subscriptions = new Map<string, string>()
    for (const destination of destinations) subscriptions.set(destination.subscriptionId, destination.subscriptionName)
    return [...subscriptions.entries()]
  }, [destinations])
  const effectiveSelectedDevice = selectedDevice || deviceGroups[0]?.key || ''
  const selectedDeviceGroup = deviceGroups.find((device) => device.key === effectiveSelectedDevice)
  const selectedDeviceRoute = selectedDeviceGroup
    ? routes.find((route) => route.matchType === 'device' && route.source.some((source) => selectedDeviceGroup.ips.includes(source)))
    : undefined
  const defaultDeviceDestination = routeSubscriptions.length > 0 ? `subscription:${routeSubscriptions[0][0]}` : 'direct'
  const effectiveDeviceDestination = deviceDestination || destinationValueForRoute(selectedDeviceRoute) || defaultDeviceDestination
  const deviceSelectItems = useMemo(
    () => Object.fromEntries(deviceGroups.map((device) => [device.key, `${device.name} · ${device.ips.join(', ')}`])),
    [deviceGroups]
  )

  function applyResponse(result: RoutingResponse) {
    const next = {
      routes: (result.routes ?? [])
        .map((route) => ({
          ...route,
          preferredServerTags: route.preferredServerTags ?? [],
          fallbackServerTags: route.fallbackServerTags ?? [],
          disabledServerTags: route.disabledServerTags ?? [],
          serverPriorities: route.serverPriorities ?? {},
        }))
        .sort((a, b) => a.priority - b.priority),
      destinations: result.destinations ?? [],
      devices,
      system: result.system ?? null,
    }
    routingSnapshot = next
    setRoutes(next.routes)
    setDestinations(next.destinations)
    setSystem(next.system)
  }

  async function load() {
    if (!routingSnapshot) setLoading(true)
    try {
      const result = await apiCall<RoutingResponse>('GET', 'xray-routes')
      if (!result.success) throw new Error(result.error)
      applyResponse(result)
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось загрузить маршруты', 'error')
    } finally {
      setLoading(false)
    }

    // Device discovery is optional for route rendering. Loading it separately
    // prevents slow RCI/conntrack calls from blocking the whole page.
    setDevicesLoading(true)
    setDevicesError('')
    try {
      const result = await apiCall<DevicesResponse>('GET', 'devices')
      if (!result.success) throw new Error('Список устройств недоступен')
      const nextDevices = result.devices ?? []
      setDevices(nextDevices)
      if (routingSnapshot) routingSnapshot = { ...routingSnapshot, devices: nextDevices }
    } catch (error) {
      setDevicesError(error instanceof Error ? error.message : 'Не удалось загрузить устройства')
    } finally {
      setDevicesLoading(false)
    }
  }

  useEffect(() => {
    void load()
    void fetchPingHistory()
  }, [])

  function beginCreate(template?: RouteTemplate) {
    const firstSubscription = destinations[0]?.subscriptionId ?? ''
    setEditor({ ...emptyRoute(), name: template?.name ?? '', values: template?.values ?? [], subscriptionId: firstSubscription })
  }

  async function saveDeviceRoute(clear = false) {
    const device = deviceGroups.find((item) => item.key === effectiveSelectedDevice)
    if (!device) return
    const existing = routes.find((route) => route.matchType === 'device' && route.source.some((source) => device.ips.includes(source)))
    if (clear) {
      if (!existing) return
      setBusy(`device-${device.key}`)
      try {
        const result = await apiCall<RoutingResponse>('DELETE', `xray-routes?id=${encodeURIComponent(existing.id)}`)
        if (!result.success) throw new Error(result.error)
        applyResponse(result)
        showToast('Отдельный маршрут устройства удалён')
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Не удалось удалить маршрут устройства', 'error')
      } finally {
        setBusy('')
      }
      return
    }
    if (!effectiveDeviceDestination) return
    const next: ManagedRoute = existing
      ? structuredClone(existing)
      : { ...emptyRoute(), name: `Устройство: ${device.name}`, matchType: 'device', priority: 10, source: device.ips }
    next.matchType = 'device'
    next.values = []
    next.source = device.ips
    next.enabled = true
    next.subscriptionId = ''
    next.serverTag = ''
    next.preferredServerTags = []
    next.fallbackServerTags = []
    next.disabledServerTags = []
    next.serverPriorities = {}
    if (effectiveDeviceDestination === 'direct' || effectiveDeviceDestination === 'block') {
      next.destinationType = effectiveDeviceDestination
    } else if (effectiveDeviceDestination.startsWith('subscription:')) {
      next.destinationType = 'subscription'
      next.subscriptionId = effectiveDeviceDestination.slice(13)
    } else if (effectiveDeviceDestination.startsWith('server:')) {
      next.destinationType = 'server'
      next.serverTag = effectiveDeviceDestination.slice(7)
    }
    setBusy(`device-${device.key}`)
    try {
      const result = await apiCall<RoutingResponse>(existing ? 'PATCH' : 'POST', 'xray-routes', next)
      if (!result.success) throw new Error(result.error)
      applyResponse(result)
      showToast('Маршрут устройства применён')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось применить маршрут устройства', 'error')
    } finally {
      setBusy('')
    }
  }

  async function save() {
    if (!editor) return
    setBusy('save')
    try {
      const result = await apiCall<RoutingResponse>(editor.id ? 'PATCH' : 'POST', 'xray-routes', editor)
      if (!result.success) throw new Error(result.error)
      applyResponse(result)
      setEditor(null)
      showToast(editor.id ? 'Маршрут обновлён' : 'Маршрут добавлен')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось сохранить маршрут', 'error')
    } finally {
      setBusy('')
    }
  }

  async function toggle(route: ManagedRoute, enabled: boolean) {
    setBusy(route.id)
    try {
      const result = await apiCall<RoutingResponse>('PATCH', 'xray-routes', { ...route, enabled })
      if (!result.success) throw new Error(result.error)
      applyResponse(result)
      showToast(enabled ? 'Маршрут включён' : 'Маршрут выключен')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось изменить маршрут', 'error')
    } finally {
      setBusy('')
    }
  }

  async function remove(route: ManagedRoute) {
    if (!confirm(`Удалить маршрут «${route.name}»?`)) return
    setBusy(route.id)
    try {
      const result = await apiCall<RoutingResponse>('DELETE', `xray-routes?id=${encodeURIComponent(route.id)}`)
      if (!result.success) throw new Error(result.error)
      applyResponse(result)
      showToast('Маршрут удалён')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось удалить маршрут', 'error')
    } finally {
      setBusy('')
    }
  }

  async function test(route: ManagedRoute) {
    const target = (testTargets[route.id] ?? firstTestTarget(route)).trim()
    if (!target) return
    setBusy(`test-${route.id}`)
    try {
      const result = await apiCall<RouteTestResponse>('POST', 'route-test', {
        targets: [target],
        port: Number(route.port.split(/[,-]/)[0]) || 443,
        network: route.network === 'udp' ? 'udp' : 'tcp',
        sourceIp: route.source[0] || null,
        inboundTag: route.inboundTags[0] || null,
      })
      if (!result.success) throw new Error(result.error)
      const tested = result.results?.[0]
      if (tested) setTestResults((current) => ({ ...current, [route.id]: tested }))
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Проверка маршрута не выполнена', 'error')
    } finally {
      setBusy('')
    }
  }

  async function testServer(destination: Destination) {
    if (testingServer) return
    setTestingServer(destination.serverTag)
    try {
      const result = await apiCall<ServerTestResponse>(
        'POST',
        'xray-routes/servers/test',
        { serverTags: [destination.serverTag], url: pingUrl, timeoutMs: pingTimeout },
        { timeoutMs: 45000 }
      )
      if (!result.success) throw new Error(result.error)
      const checks = result.results ?? []
      appendPingEntries(checks.map((check) => ({ tag: check.tag, delay: check.success ? check.latency_ms : 0, error: check.error })))
      const check = checks[0]
      showToast(
        check?.success ? `Сервер работает: ${check.latency_ms} мс` : check?.error || 'Сервер не ответил',
        check?.success ? 'success' : 'error'
      )
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось проверить сервер', 'error')
    } finally {
      setTestingServer('')
    }
  }

  async function probe(route: ManagedRoute) {
    const target = (testTargets[route.id] ?? firstTestTarget(route)).trim()
    if (!target) return
    setBusy(`probe-${route.id}`)
    setProbeErrors((current) => ({ ...current, [route.id]: '' }))
    try {
      const result = await apiCall<RouteProbeResponse>(
        'POST',
        'xray-routes/probe',
        { routeId: route.id, url: probeUrl(target), timeoutMs: pingTimeout, sourceIp: route.source[0] || null },
        { timeoutMs: 90000 }
      )
      if (!result.success || !result.probe) throw new Error(result.error || 'Xray не вернул результат запроса')
      setProbeResults((current) => ({ ...current, [route.id]: result.probe! }))
      appendPingEntries(
        result.probe.attempts
          .filter((attempt) => attempt.tag)
          .map((attempt) => ({ tag: attempt.tag, delay: attempt.success ? attempt.latency_ms : 0, error: attempt.error }))
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Запрос через маршрут не выполнен'
      setProbeErrors((current) => ({ ...current, [route.id]: message }))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto p-3 sm:p-4">
      <div className="mx-auto flex min-h-full w-full max-w-[1480px] flex-col gap-4 pb-4">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold">Маршрутизация</h2>
            <p className="text-muted-foreground mt-1 text-sm">
              Направляйте отдельные сайты, сервисы и IP через выбранную подписку или сервер.
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <IconRefresh className={cn(loading && 'animate-spin')} />
            </Button>
            <Button size="sm" onClick={() => beginCreate()}>
              <IconPlus data-icon="inline-start" /> Добавить маршрут
            </Button>
          </div>
        </header>

        <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="bg-card/40 rounded-xl border p-3">
            <div className="text-muted-foreground text-xs">Пользовательские маршруты</div>
            <div className="mt-1 text-xl font-semibold">{routes.length}</div>
          </div>
          <div className="bg-card/40 rounded-xl border p-3">
            <div className="text-muted-foreground text-xs">Стратегия доменов</div>
            <div className="mt-1 font-medium">{system?.domainStrategy ?? '—'}</div>
          </div>
          <div className="bg-card/40 rounded-xl border p-3">
            <div className="text-muted-foreground text-xs">Системные правила</div>
            <div className="mt-1 text-xl font-semibold">{system?.unmanagedRules ?? '—'}</div>
          </div>
          <div className="bg-card/40 rounded-xl border p-3">
            <div className="text-muted-foreground text-xs">Маршрут по умолчанию</div>
            <div className="mt-1 truncate font-medium">{system?.defaultRoute ?? '—'}</div>
          </div>
        </section>

        <section className="bg-card/25 rounded-xl border p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex size-10 items-center justify-center rounded-xl bg-violet-400/10 text-violet-300">
                <IconDeviceDesktop size={20} />
              </div>
              <div>
                <h3 className="font-medium">Маршрутизация устройств</h3>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  Назначьте VPN, прямой доступ или полную блокировку для всего IPv4/IPv6-трафика устройства.
                </p>
              </div>
            </div>
            <Badge variant={selectedDeviceRoute ? 'sky' : 'outline'}>
              {selectedDeviceRoute ? destinationLabel(selectedDeviceRoute, destinations) : (system?.defaultRoute ?? 'Общий маршрут')}
            </Badge>
          </div>
          <div className="mt-4 grid gap-3 lg:grid-cols-[minmax(240px,1fr)_minmax(280px,1.4fr)_auto]">
            <div className="grid gap-1.5">
              <Label>Устройство</Label>
              <Select
                value={effectiveSelectedDevice}
                items={deviceSelectItems}
                onValueChange={(value) => {
                  setSelectedDevice(value)
                  const group = deviceGroups.find((device) => device.key === value)
                  const currentRoute = group
                    ? routes.find((route) => route.matchType === 'device' && route.source.some((source) => group.ips.includes(source)))
                    : undefined
                  setDeviceDestination(destinationValueForRoute(currentRoute) || defaultDeviceDestination)
                }}
              >
                <SelectTrigger className="w-full" popper aria-label="Выбор устройства">
                  <SelectValue placeholder={devicesLoading ? 'Загрузка устройств…' : 'Выберите устройство'} />
                </SelectTrigger>
                <SelectContent position="popper" align="start" className="max-h-80">
                  {devicesLoading ? (
                    <SelectItem value="__devices-loading" disabled>
                      Загрузка устройств…
                    </SelectItem>
                  ) : deviceGroups.length === 0 ? (
                    <SelectItem value="__devices-empty" disabled>
                      {devicesError || 'Устройства не найдены'}
                    </SelectItem>
                  ) : (
                    deviceGroups.map((device) => (
                      <SelectItem key={device.key} value={device.key}>
                        {device.name} · {device.ips.join(', ')}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
              {devicesError && <p className="text-destructive text-xs">{devicesError}</p>}
            </div>
            <div className="grid gap-1.5">
              <Label>Куда направлять</Label>
              <Select value={effectiveDeviceDestination} onValueChange={setDeviceDestination}>
                <SelectTrigger className="w-full" popper>
                  <SelectValue placeholder="Выберите маршрут" />
                </SelectTrigger>
                <SelectContent position="popper" align="start" className="max-h-80">
                  <SelectGroup>
                    <SelectLabel>Действие</SelectLabel>
                    <SelectItem value="direct">Напрямую, без VPN</SelectItem>
                    <SelectItem value="block">Заблокировать весь интернет</SelectItem>
                  </SelectGroup>
                  <SelectGroup>
                    <SelectLabel>Подписка целиком</SelectLabel>
                    {routeSubscriptions.map(([id, name]) => (
                      <SelectItem key={id} value={`subscription:${id}`}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                  <SelectGroup>
                    <SelectLabel>Конкретный сервер</SelectLabel>
                    {destinations.map((destination) => (
                      <SelectItem key={destination.serverTag} value={`server:${destination.serverTag}`}>
                        {destination.serverName} · {pingText(lastServerPing(destination, pingHistory))}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-end gap-2">
              <Button
                disabled={!effectiveSelectedDevice || !effectiveDeviceDestination || busy.startsWith('device-')}
                onClick={() => void saveDeviceRoute()}
              >
                {busy.startsWith('device-') ? <Spinner /> : <IconShieldCheck data-icon="inline-start" />}
                Применить
              </Button>
              {selectedDeviceRoute && (
                <Button variant="outline" disabled={busy.startsWith('device-')} onClick={() => void saveDeviceRoute(true)}>
                  Сбросить
                </Button>
              )}
            </div>
          </div>
          <div className="text-muted-foreground mt-3 rounded-lg border px-3 py-2 text-xs">
            {selectedDeviceRoute ? (
              <>
                Сейчас: <span className="text-foreground">{selectedDeviceRoute.name}</span> →{' '}
                {destinationLabel(selectedDeviceRoute, destinations)} · источники {selectedDeviceRoute.source.join(', ')}
              </>
            ) : (
              <>
                Отдельного правила нет. Общий маршрут: <span className="text-foreground">{system?.defaultRoute ?? '—'}</span>
                {system?.defaultCandidates?.length
                  ? ` · кандидаты: ${system.defaultCandidates.join(', ')}`
                  : ' · подходящие серверы не найдены'}
              </>
            )}
          </div>
        </section>

        <section>
          <div className="mb-2 flex items-center gap-2">
            <IconWorld className="text-sky-400" size={18} />
            <h3 className="font-medium">Готовые шаблоны</h3>
            <span className="text-muted-foreground text-xs">Выберите сервис, затем сервер</span>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {TEMPLATES.map((template) => {
              const Icon = template.icon
              return (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => beginCreate(template)}
                  className="bg-card/30 flex items-center gap-2 rounded-xl border p-3 text-left transition-colors hover:border-sky-400/50 hover:bg-sky-400/5"
                >
                  <Icon className={template.color} size={20} />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{template.name}</span>
                    <span className="text-muted-foreground text-[11px]">{template.values.length} адресов</span>
                  </span>
                </button>
              )
            })}
          </div>
        </section>

        <section className="bg-card/25 flex h-[min(68vh,720px)] min-h-[480px] shrink-0 flex-col overflow-hidden rounded-xl border">
          <div className="flex items-center justify-between border-b px-4 py-3">
            <div>
              <h3 className="font-medium">Текущие маршруты</h3>
              <p className="text-muted-foreground text-xs">Правила применяются по приоритету: меньшее число проверяется раньше.</p>
            </div>
            <Badge variant="outline">{routes.filter((route) => route.enabled).length} включено</Badge>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {loading ? (
              <div className="flex h-32 items-center justify-center">
                <Spinner />
              </div>
            ) : routes.length === 0 ? (
              <div className="flex h-44 flex-col items-center justify-center text-center">
                <IconRoute className="text-muted-foreground mb-3" size={34} />
                <div className="font-medium">Пользовательских маршрутов пока нет</div>
                <p className="text-muted-foreground mt-1 max-w-md text-sm">
                  Добавьте сайт или выберите готовый шаблон. Системные правила Xray останутся без изменений.
                </p>
                <Button className="mt-4" size="sm" onClick={() => beginCreate()}>
                  <IconPlus /> Добавить первый маршрут
                </Button>
              </div>
            ) : (
              <div className="grid gap-3">
                {routes.map((route) => {
                  const result = testResults[route.id]
                  const probeResult = probeResults[route.id]
                  const probeError = probeErrors[route.id]
                  const successfulProbe = probeResult?.attempts.find((attempt) => attempt.success)
                  const lastProbe = probeResult?.attempts.at(-1)
                  const testTarget = testTargets[route.id] ?? firstTestTarget(route)
                  return (
                    <article
                      key={route.id}
                      className={cn('bg-background/35 rounded-xl border p-4 transition-opacity', !route.enabled && 'opacity-60')}
                    >
                      <div className="flex flex-wrap items-start gap-3">
                        <div className="flex size-10 items-center justify-center rounded-xl bg-sky-400/10 text-sky-400">
                          <IconRoute size={20} />
                        </div>
                        <div className="min-w-48 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h4 className="font-medium">{route.name}</h4>
                            <Badge variant="outline">приоритет {route.priority}</Badge>
                            <Badge variant="secondary">
                              {route.matchType === 'device'
                                ? 'всё устройство'
                                : route.matchType === 'domain'
                                  ? `${route.values.length} доменов`
                                  : `${route.values.length} IP`}
                            </Badge>
                            {(route.destinationType === 'subscription' || route.fallbackServerTags.length > 0) && (
                              <Badge variant="sky">автопереключение</Badge>
                            )}
                            {route.blockOnFailure && route.destinationType !== 'direct' && route.destinationType !== 'block' && (
                              <Badge variant="emerald">без обхода VPN</Badge>
                            )}
                          </div>
                          <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                            <span>{route.matchType === 'device' ? route.source.join(', ') : route.values.slice(0, 3).join(', ')}</span>
                            {route.values.length > 3 && <span>+{route.values.length - 3}</span>}
                            <IconArrowRight size={14} />
                            <span className="text-foreground">{destinationLabel(route, destinations)}</span>
                            <span>· {route.network.toUpperCase()}</span>
                            {route.port && <span>· порты {route.port}</span>}
                            {route.source.length > 0 && <span>· для {route.source.join(', ')}</span>}
                          </div>
                        </div>
                        <Switch
                          checked={route.enabled}
                          disabled={busy === route.id}
                          onCheckedChange={(enabled) => void toggle(route, enabled)}
                          aria-label={`${route.enabled ? 'Выключить' : 'Включить'} ${route.name}`}
                        />
                        <Button variant="ghost" size="icon-sm" onClick={() => setEditor(structuredClone(route))} aria-label="Изменить">
                          <IconEdit />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="text-destructive"
                          disabled={busy === route.id}
                          onClick={() => void remove(route)}
                          aria-label="Удалить"
                        >
                          {busy === route.id ? <Spinner /> : <IconTrash />}
                        </Button>
                      </div>
                      <div className="mt-3 grid gap-2 border-t pt-3 lg:grid-cols-[minmax(220px,1fr)_auto_auto]">
                        <Input
                          value={testTarget}
                          onChange={(event) => setTestTargets((current) => ({ ...current, [route.id]: event.target.value }))}
                          placeholder="Домен или IP для проверки"
                        />
                        <Button
                          variant="outline"
                          disabled={!route.enabled || busy === `test-${route.id}` || !testTarget.trim()}
                          onClick={() => void test(route)}
                        >
                          {busy === `test-${route.id}` ? <Spinner /> : <IconActivityHeartbeat data-icon="inline-start" />} Проверить правило
                        </Button>
                        <Button
                          disabled={!route.enabled || busy === `probe-${route.id}` || !testTarget.trim()}
                          onClick={() => void probe(route)}
                        >
                          {busy === `probe-${route.id}` ? <Spinner /> : <IconPlugConnected data-icon="inline-start" />}
                          Запрос через VPN
                        </Button>
                        <div
                          className={cn(
                            'flex min-h-9 items-center rounded-lg border px-3 text-xs lg:col-span-3',
                            !result && 'text-muted-foreground',
                            result?.outcome === 'error' && 'border-red-500/30 text-red-400',
                            result && result.outcome !== 'error' && 'border-emerald-500/30 text-emerald-300'
                          )}
                        >
                          {result
                            ? result.error || (
                                <>
                                  <span className="font-medium">
                                    {result.outcome === 'matched' ? 'Правило найдено' : 'Маршрут по умолчанию'}
                                  </span>
                                  <IconArrowRight className="mx-2" size={14} />
                                  <span className="truncate">{result.balancer?.tag ?? result.outbound ?? 'не определён'}</span>
                                  {result.resolvedIps.length > 0 && (
                                    <span className="text-muted-foreground ml-2 truncate">{result.resolvedIps.join(', ')}</span>
                                  )}
                                </>
                              )
                            : 'Результат проверки появится здесь'}
                        </div>
                        <div
                          className={cn(
                            'flex min-h-9 items-center rounded-lg border px-3 text-xs lg:col-span-3',
                            !probeResult && !probeError && 'text-muted-foreground',
                            (probeError || (probeResult && !probeResult.success)) && 'border-red-500/30 text-red-400',
                            probeResult?.success && 'border-emerald-500/30 text-emerald-300'
                          )}
                        >
                          {probeError ? (
                            probeError
                          ) : probeResult ? (
                            probeResult.success ? (
                              <>
                                <span className="font-medium">Запрос прошёл</span>
                                <span className="mx-2">·</span>
                                <span>{successfulProbe?.tag || (probeResult.mode === 'direct' ? 'напрямую' : 'VPN')}</span>
                                <span className="mx-2">·</span>
                                <span>{successfulProbe?.latency_ms ?? 0} мс</span>
                                {successfulProbe?.status && <span className="ml-2">HTTP {successfulProbe.status}</span>}
                                <span className="text-muted-foreground ml-2">источник: {probeResult.decision.sourceIp}</span>
                                {probeResult.decision.fallbackUsed && (
                                  <Badge className="ml-2" variant="amber">
                                    резервный сервер
                                  </Badge>
                                )}
                              </>
                            ) : (
                              lastProbe?.error || 'Ни один сервер маршрута не ответил'
                            )
                          ) : (
                            'Фактический HTTP/HTTPS-запрос через выбранный маршрут появится здесь'
                          )}
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </div>
        </section>
      </div>
      {editor && (
        <RouteEditor
          route={editor}
          destinations={destinations}
          busy={busy === 'save'}
          pingHistory={pingHistory}
          testingServer={testingServer}
          onChange={setEditor}
          onClose={() => setEditor(null)}
          onSave={() => void save()}
          onTestServer={(destination) => void testServer(destination)}
        />
      )}
    </div>
  )
}
