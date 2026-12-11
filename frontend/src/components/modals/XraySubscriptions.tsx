import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { apiCall } from '@/lib/api'
import { appendPingEntries, fetchPingHistory, useAppActions, useModalContext, usePingHistoryStore, useSettings } from '@/lib/store'
import { cn } from '@/lib/utils'
import {
  IconBolt,
  IconChevronDown,
  IconChevronUp,
  IconEdit,
  IconPlus,
  IconRefresh,
  IconRoute,
  IconSearch,
  IconServer,
  IconTrash,
  IconX,
} from '@tabler/icons-react'
import { useEffect, useMemo, useState } from 'react'

interface Subscription {
  id: string
  name: string
  url: string
  enabled: boolean
  manual: boolean
  interval_minutes: number
  update_on_startup: boolean
  user_agent: string
  headers: Record<string, string>
  include: string
  exclude: string
  tag_prefix: string
  targets: string[]
  disabled_nodes: string[]
  node_targets: Record<string, string[]>
  source_file?: string | null
  last_updated?: number | null
  last_error?: string | null
  node_count: number
}

interface ApiResult {
  success: boolean
  error?: string
  subscriptions?: Subscription[]
  targets?: string[]
  subscription_id?: string
  added?: number
}

interface ManualServerForm {
  name: string
  links: string
  targets: string[]
}

type Outbound = Record<string, any>

interface NodesApiResult extends ApiResult {
  nodes?: Outbound[]
}

interface HealthResult {
  tag: string
  success: boolean
  latency_ms?: number
  status?: number
  error?: string
}

interface NodeCheck {
  latency: number
  status?: number
  error?: string
}

const emptySubscription = (): Subscription => ({
  id: '',
  name: '',
  url: '',
  enabled: true,
  manual: false,
  interval_minutes: 720,
  update_on_startup: true,
  user_agent: 'Xray/26.11.9',
  headers: {},
  include: '',
  exclude: '',
  tag_prefix: '',
  targets: [],
  disabled_nodes: [],
  node_targets: {},
  source_file: null,
  node_count: 0,
})

const formatDate = (timestamp?: number | null) => (timestamp ? new Date(timestamp * 1000).toLocaleString('ru-RU') : 'ещё не обновлялась')

function nodeTag(node: Outbound): string {
  return typeof node.tag === 'string' ? node.tag : ''
}

function displayTag(tag: string): string {
  try {
    return decodeURIComponent(tag)
  } catch {
    return tag
  }
}

function nodeEndpoint(node: Outbound): string {
  const settings = node.settings ?? {}
  const server = Array.isArray(settings.servers) ? settings.servers[0] : undefined
  const address = settings.address ?? server?.address
  const port = settings.port ?? server?.port
  return address ? `${address}${port ? `:${port}` : ''}` : node.protocol || 'Xray outbound'
}

function isTestUrlValid(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value.trim()).protocol)
  } catch {
    return false
  }
}

function RoutingTargetPicker({
  options,
  value,
  onChange,
  compact = false,
}: {
  options: string[]
  value: string[]
  onChange: (targets: string[]) => void
  compact?: boolean
}) {
  const [custom, setCustom] = useState('')
  const choices = useMemo(() => Array.from(new Set([...options, ...value])).sort((a, b) => a.localeCompare(b, 'ru')), [options, value])

  const toggle = (target: string, checked: boolean) => {
    onChange(checked ? [...value, target] : value.filter((item) => item !== target))
  }

  const addCustom = () => {
    const target = custom.trim()
    if (!target || value.includes(target)) return
    onChange([...value, target])
    setCustom('')
  }

  return (
    <div className={cn('grid gap-2', compact && 'rounded-lg border border-dashed p-2.5')}>
      {choices.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {choices.map((target) => {
            const checked = value.includes(target)
            return (
              <label
                key={target}
                className={cn(
                  'flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors',
                  checked ? 'border-sky-400/45 bg-sky-400/10 text-sky-300' : 'border-border text-muted-foreground hover:text-foreground'
                )}
              >
                <Checkbox checked={checked} onCheckedChange={(next) => toggle(target, next === true)} />
                <span className="max-w-52 truncate">{target}</span>
              </label>
            )
          })}
        </div>
      ) : (
        <div className="text-muted-foreground text-xs">Сервисы из конфигурации не найдены — добавьте свой профиль.</div>
      )}
      <div className="flex gap-2">
        <Input
          value={custom}
          onChange={(event) => setCustom(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              addCustom()
            }
          }}
          placeholder="Название сервиса или профиля"
        />
        <Button type="button" variant="outline" disabled={!custom.trim()} onClick={addCustom}>
          <IconPlus data-icon="inline-start" /> Добавить
        </Button>
      </div>
      <div className="text-muted-foreground text-[11px] leading-relaxed">
        Названия берутся из маршрутизации Xray. Один сервер можно назначить сразу нескольким сервисам.
      </div>
    </div>
  )
}

function XraySubscriptionsManager({ className, mode = 'subscriptions' }: { className?: string; mode?: 'subscriptions' | 'routing' }) {
  const isRouting = mode === 'routing'
  const { showToast } = useAppActions()
  const defaultTestUrl = useSettings((settings) => settings.pingTestUrl)
  const pingTestTimeout = useSettings((settings) => settings.pingTestTimeout)
  const pingHistory = usePingHistoryStore((state) => state.history)
  const [items, setItems] = useState<Subscription[]>([])
  const [form, setForm] = useState<Subscription | null>(null)
  const [serverForm, setServerForm] = useState<ManualServerForm | null>(null)
  const [headersText, setHeadersText] = useState('{}')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [routingTargets, setRoutingTargets] = useState<string[]>([])
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [nodes, setNodes] = useState<Record<string, Outbound[]>>({})
  const [nodesLoading, setNodesLoading] = useState<Record<string, boolean>>({})
  const [testingNodes, setTestingNodes] = useState<Record<string, boolean>>({})
  const [testingSubscriptions, setTestingSubscriptions] = useState<Record<string, boolean>>({})
  const [nodeChecks, setNodeChecks] = useState<Record<string, NodeCheck>>({})
  const [nodeSearch, setNodeSearch] = useState<Record<string, string>>({})
  const [editingNode, setEditingNode] = useState<string | null>(null)
  const [serviceFilter, setServiceFilter] = useState('all')
  const [selectedNodes, setSelectedNodes] = useState<Record<string, string[]>>({})
  const [bulkTargets, setBulkTargets] = useState<Record<string, string[]>>({})

  async function load() {
    setLoading(true)
    try {
      const result = await apiCall<ApiResult>('GET', 'xray-subscriptions')
      if (!result.success) throw new Error(result.error)
      setItems(result.subscriptions ?? [])
      setRoutingTargets(result.targets ?? [])
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось загрузить подписки', 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    void fetchPingHistory()
  }, [])

  const formValid = useMemo(
    () =>
      Boolean(
        form?.name.trim() &&
        (form?.manual || form?.source_file || /^https?:\/\//i.test(form?.url ?? '')) &&
        (form?.interval_minutes ?? 0) >= 5
      ),
    [form]
  )
  const testUrlValid = useMemo(() => isTestUrlValid(defaultTestUrl), [defaultTestUrl])
  const serviceOptions = useMemo(
    () =>
      Array.from(
        new Set([
          ...routingTargets,
          ...items.flatMap((item) => item.targets ?? []),
          ...items.flatMap((item) => Object.values(item.node_targets ?? {}).flat()),
        ])
      ).sort((a, b) => a.localeCompare(b, 'ru')),
    [items, routingTargets]
  )
  const serviceUsage = useMemo(
    () =>
      serviceOptions.map((service) => ({
        service,
        subscriptions: items.filter((item) => (item.targets ?? []).includes(service)).length,
        servers: items.reduce(
          (count, item) => count + Object.values(item.node_targets ?? {}).filter((targets) => targets.includes(service)).length,
          0
        ),
      })),
    [items, serviceOptions]
  )
  const visibleItems = useMemo(
    () =>
      !isRouting || serviceFilter === 'all'
        ? items
        : items.filter(
            (item) =>
              (item.targets ?? []).includes(serviceFilter) ||
              Object.values(item.node_targets ?? {}).some((targets) => targets.includes(serviceFilter))
          ),
    [isRouting, items, serviceFilter]
  )

  async function loadNodes(id: string): Promise<Outbound[] | null> {
    setNodesLoading((current) => ({ ...current, [id]: true }))
    try {
      const result = await apiCall<NodesApiResult>('GET', `xray-subscriptions/nodes?id=${encodeURIComponent(id)}`)
      if (!result.success) throw new Error(result.error)
      const loaded = result.nodes ?? []
      setNodes((current) => ({ ...current, [id]: loaded }))
      return loaded
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось загрузить серверы подписки', 'error')
      return null
    } finally {
      setNodesLoading((current) => ({ ...current, [id]: false }))
    }
  }

  function toggleNodes(id: string, open: boolean) {
    setExpanded((current) => ({ ...current, [id]: open }))
    if (open && !nodes[id]) void loadNodes(id)
  }

  function checkedUrl(): string | null {
    const url = defaultTestUrl.trim()
    if (!isTestUrlValid(url)) {
      showToast('Укажите корректный HTTP/HTTPS URL сервиса', 'error')
      return null
    }
    return url
  }

  async function saveRouting(item: Subscription, next: Subscription, message: string, onSaved?: () => void) {
    setBusy(`routing-${item.id}`)
    setItems((current) => current.map((entry) => (entry.id === item.id ? next : entry)))
    try {
      const result = await apiCall<ApiResult>('PATCH', 'xray-subscriptions', next)
      if (!result.success) throw new Error(result.error)
      setItems(result.subscriptions ?? [])
      setRoutingTargets(result.targets ?? routingTargets)
      showToast(message)
      onSaved?.()
    } catch (error) {
      setItems((current) => current.map((entry) => (entry.id === item.id ? item : entry)))
      showToast(error instanceof Error ? error.message : 'Не удалось сохранить маршрутизацию', 'error')
    } finally {
      setBusy('')
    }
  }

  function setNodeEnabled(item: Subscription, tag: string, enabled: boolean) {
    const disabled = new Set(item.disabled_nodes ?? [])
    if (enabled) disabled.delete(tag)
    else disabled.add(tag)
    void saveRouting(item, { ...item, disabled_nodes: [...disabled] }, enabled ? 'Сервер включён' : 'Сервер исключён')
  }

  function setNodeTargets(item: Subscription, tag: string, targets: string[] | null) {
    const overrides = { ...(item.node_targets ?? {}) }
    if (targets === null) delete overrides[tag]
    else overrides[tag] = targets
    void saveRouting(
      item,
      { ...item, node_targets: overrides },
      targets === null ? 'Включено наследование сервисов' : 'Сервисы сервера сохранены'
    )
  }

  function toggleNodeSelection(subscriptionId: string, tag: string, checked: boolean) {
    setSelectedNodes((current) => {
      const selected = new Set(current[subscriptionId] ?? [])
      if (checked) selected.add(tag)
      else selected.delete(tag)
      return { ...current, [subscriptionId]: [...selected] }
    })
  }

  function selectVisibleNodes(subscriptionId: string, tags: string[], checked: boolean) {
    setSelectedNodes((current) => {
      const selected = new Set(current[subscriptionId] ?? [])
      for (const tag of tags) {
        if (checked) selected.add(tag)
        else selected.delete(tag)
      }
      return { ...current, [subscriptionId]: [...selected] }
    })
  }

  function applyBulkTargets(item: Subscription, inherit: boolean) {
    const selected = selectedNodes[item.id] ?? []
    if (selected.length === 0) return
    const overrides = { ...(item.node_targets ?? {}) }
    for (const tag of selected) {
      if (inherit) delete overrides[tag]
      else overrides[tag] = bulkTargets[item.id] ?? item.targets ?? []
    }
    void saveRouting(
      item,
      { ...item, node_targets: overrides },
      inherit ? `Настройки ${selected.length} серверов унаследованы` : `Сервисы назначены для ${selected.length} серверов`,
      () => setSelectedNodes((current) => ({ ...current, [item.id]: [] }))
    )
  }

  function setBulkEnabled(item: Subscription, enabled: boolean) {
    const selected = selectedNodes[item.id] ?? []
    if (selected.length === 0) return
    const disabled = new Set(item.disabled_nodes ?? [])
    for (const tag of selected) {
      if (enabled) disabled.delete(tag)
      else disabled.add(tag)
    }
    void saveRouting(
      item,
      { ...item, disabled_nodes: [...disabled] },
      enabled ? `Включено серверов: ${selected.length}` : `Исключено серверов: ${selected.length}`,
      () => setSelectedNodes((current) => ({ ...current, [item.id]: [] }))
    )
  }

  async function testNode(node: Outbound) {
    const tag = nodeTag(node)
    const url = checkedUrl()
    if (!tag || !url || testingNodes[tag]) return
    setTestingNodes((current) => ({ ...current, [tag]: true }))
    try {
      const result = await apiCall<{ success: boolean; latency_ms?: number; status?: number; error?: string }>(
        'POST',
        'healthcheck',
        { outbound: node, url, timeout_ms: pingTestTimeout },
        { timeoutMs: 45000 }
      )
      if (!result.success) throw new Error(result.error ?? 'Не удалось запустить проверку Xray')
      const check = { latency: result.latency_ms ?? 0, status: result.status, error: result.error }
      setNodeChecks((current) => ({ ...current, [tag]: check }))
      appendPingEntries([{ tag, delay: check.latency, error: check.error }])
    } catch (error) {
      showToast(error instanceof Error ? error.message : `Ошибка проверки «${displayTag(tag)}»`, 'error')
    } finally {
      setTestingNodes((current) => ({ ...current, [tag]: false }))
    }
  }

  async function testAllNodes(id: string) {
    const url = checkedUrl()
    if (!url || testingSubscriptions[id]) return
    const targets = nodes[id] ?? (await loadNodes(id))
    if (!targets?.length) {
      showToast('В подписке нет серверов для проверки', 'error')
      return
    }
    setTestingSubscriptions((current) => ({ ...current, [id]: true }))
    try {
      const result = await apiCall<{ success: boolean; error?: string; results?: HealthResult[] }>(
        'POST',
        'healthcheck/all',
        { outbounds: targets, url, timeout_ms: pingTestTimeout },
        { timeoutMs: 60000 }
      )
      if (!result.success) throw new Error(result.error ?? 'Не удалось запустить проверку Xray')
      const checks = result.results ?? []
      setNodeChecks((current) => {
        const next = { ...current }
        for (const check of checks) {
          next[check.tag] = {
            latency: check.success ? (check.latency_ms ?? 0) : 0,
            status: check.status,
            error: check.success ? undefined : check.error,
          }
        }
        return next
      })
      appendPingEntries(
        checks.map((check) => ({
          tag: check.tag,
          delay: check.success ? (check.latency_ms ?? 0) : 0,
          error: check.success ? undefined : check.error,
        }))
      )
      const available = checks.filter((check) => check.success).length
      showToast(`Проверено серверов: ${available}/${checks.length}`)
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Ошибка проверки серверов', 'error')
    } finally {
      setTestingSubscriptions((current) => ({ ...current, [id]: false }))
    }
  }

  function edit(item?: Subscription) {
    const next = item ? { ...item, headers: { ...item.headers } } : emptySubscription()
    setForm(next)
    setHeadersText(JSON.stringify(next.headers, null, 2))
  }

  async function save() {
    if (!form || !formValid) return
    let headers: Record<string, string>
    try {
      headers = JSON.parse(headersText || '{}')
      if (!headers || Array.isArray(headers) || typeof headers !== 'object') throw new Error()
    } catch {
      showToast('HTTP-заголовки должны быть JSON-объектом', 'error')
      return
    }
    setBusy('save')
    try {
      const result = await apiCall<ApiResult>(form.id ? 'PATCH' : 'POST', 'xray-subscriptions', { ...form, headers })
      if (!result.success) throw new Error(result.error)
      setItems(result.subscriptions ?? [])
      setRoutingTargets(result.targets ?? routingTargets)
      setForm(null)
      showToast(form.id ? 'Подписка сохранена' : 'Подписка добавлена и загружена')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Ошибка сохранения', 'error')
    } finally {
      setBusy('')
    }
  }

  async function saveManualServers() {
    if (!serverForm?.name.trim() || !serverForm.links.trim()) return
    setBusy('manual-server')
    try {
      const result = await apiCall<ApiResult>('POST', 'xray-subscriptions/nodes', {
        name: serverForm.name.trim(),
        links: serverForm.links.trim(),
        targets: [],
      })
      if (!result.success) throw new Error(result.error)
      setItems(result.subscriptions ?? [])
      setRoutingTargets(result.targets ?? routingTargets)
      setServerForm(null)
      if (result.subscription_id) {
        setExpanded((current) => ({ ...current, [result.subscription_id!]: true }))
        await loadNodes(result.subscription_id)
      }
      showToast(`Добавлено серверов: ${result.added ?? 1}`)
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось добавить сервер', 'error')
    } finally {
      setBusy('')
    }
  }

  async function deleteManualNode(item: Subscription, tag: string) {
    if (!window.confirm(`Удалить сервер «${displayTag(tag)}»?`)) return
    setBusy(`delete-node-${tag}`)
    try {
      const result = await apiCall<ApiResult>(
        'DELETE',
        `xray-subscriptions/nodes?id=${encodeURIComponent(item.id)}&tag=${encodeURIComponent(tag)}`
      )
      if (!result.success) throw new Error(result.error)
      setItems(result.subscriptions ?? [])
      setRoutingTargets(result.targets ?? routingTargets)
      await loadNodes(item.id)
      showToast('Сервер удалён')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось удалить сервер', 'error')
    } finally {
      setBusy('')
    }
  }

  async function refresh(id?: string) {
    setBusy(id ?? 'all')
    try {
      const result = await apiCall<ApiResult>('PUT', 'xray-subscriptions', { id })
      if (!result.success) throw new Error(result.error)
      setItems(result.subscriptions ?? [])
      if (id) {
        setNodes((current) => {
          const next = { ...current }
          delete next[id]
          return next
        })
        if (expanded[id]) void loadNodes(id)
      } else {
        setNodes({})
        for (const expandedId of Object.keys(expanded).filter((key) => expanded[key])) void loadNodes(expandedId)
      }
      showToast(id ? 'Подписка обновлена' : 'Все подписки обновлены')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Ошибка обновления', 'error')
      await load()
    } finally {
      setBusy('')
    }
  }

  async function remove(item: Subscription) {
    if (!window.confirm(`Удалить подписку «${item.name}»?`)) return
    setBusy(item.id)
    try {
      const result = await apiCall<ApiResult>('DELETE', `xray-subscriptions?id=${encodeURIComponent(item.id)}`)
      if (!result.success) throw new Error(result.error)
      setItems(result.subscriptions ?? [])
      showToast('Подписка удалена')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Ошибка удаления', 'error')
    } finally {
      setBusy('')
    }
  }

  async function toggleEnabled(item: Subscription, enabled: boolean) {
    setBusy(`toggle-${item.id}`)
    setItems((current) => current.map((entry) => (entry.id === item.id ? { ...entry, enabled } : entry)))
    try {
      const result = await apiCall<ApiResult>('PATCH', 'xray-subscriptions', { ...item, enabled })
      if (!result.success) throw new Error(result.error)
      setItems(result.subscriptions ?? [])
      setRoutingTargets(result.targets ?? routingTargets)
      showToast(enabled ? 'Подписка включена' : 'Подписка выключена')
    } catch (error) {
      setItems((current) => current.map((entry) => (entry.id === item.id ? item : entry)))
      showToast(error instanceof Error ? error.message : 'Не удалось изменить подписку', 'error')
    } finally {
      setBusy('')
    }
  }

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      {serverForm ? (
        <div className="flex min-h-0 flex-col gap-4 overflow-auto pr-1">
          <div>
            <div className="text-base font-semibold">Добавить серверы вручную</div>
            <div className="text-muted-foreground mt-1 text-sm">
              Вставьте одну или несколько ссылок. Отдельная подписка и внешний URL не нужны.
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label>Группа серверов</Label>
            <Input
              value={serverForm.name}
              onChange={(event) => setServerForm({ ...serverForm, name: event.target.value })}
              placeholder="Ручные серверы"
            />
            <div className="text-muted-foreground text-xs">
              При повторном добавлении серверы попадут в уже существующую группу с таким названием.
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label>Ссылки серверов</Label>
            <Textarea
              className="min-h-44 resize-y font-mono text-xs"
              value={serverForm.links}
              onChange={(event) => setServerForm({ ...serverForm, links: event.target.value })}
              placeholder={'vless://…#Нидерланды\ntrojan://…#Германия\nvmess://…'}
              autoFocus
            />
            <div className="text-muted-foreground text-xs">Поддерживаются VLESS, VMess, Trojan, Shadowsocks и Hysteria 2.</div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setServerForm(null)}>
              Отмена
            </Button>
            <Button
              disabled={!serverForm.name.trim() || !serverForm.links.trim() || busy === 'manual-server'}
              onClick={() => void saveManualServers()}
            >
              {busy === 'manual-server' ? <Spinner data-icon="inline-start" /> : <IconPlus data-icon="inline-start" />}
              Добавить серверы
            </Button>
          </div>
        </div>
      ) : form ? (
        <div className="grid min-h-0 gap-3 overflow-auto pr-1 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label>Название</Label>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Основная" />
          </div>
          <div className={cn('grid gap-1.5', form.manual && 'hidden')}>
            <Label>Интервал обновления, минут</Label>
            <Input
              type="number"
              min={5}
              max={43200}
              value={form.interval_minutes}
              onChange={(e) => setForm({ ...form, interval_minutes: Number(e.target.value) })}
            />
          </div>
          <div className={cn('grid gap-1.5 sm:col-span-2', form.manual && 'hidden')}>
            <Label>URL подписки</Label>
            <Input
              value={form.url}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
              placeholder={form.source_file ? 'Добавьте URL, чтобы перевести файл на автообновление' : 'https://…'}
            />
            {form.source_file && (
              <div className="text-muted-foreground text-xs">
                Импортировано из {form.source_file}. Пока URL пуст, обновление повторно читает этот файл.
              </div>
            )}
          </div>
          <div className={cn('grid gap-1.5', form.manual && 'hidden')}>
            <Label>Префикс имён узлов</Label>
            <Input
              value={form.tag_prefix}
              onChange={(e) => setForm({ ...form, tag_prefix: e.target.value })}
              placeholder={`${form.name || 'Подписка'} · `}
            />
          </div>
          <div className={cn('grid gap-1.5', form.manual && 'hidden')}>
            <Label>User-Agent</Label>
            <Input value={form.user_agent} onChange={(e) => setForm({ ...form, user_agent: e.target.value })} />
          </div>
          <div className={cn('grid gap-1.5', form.manual && 'hidden')}>
            <Label>Включать узлы (Regex)</Label>
            <Input value={form.include} onChange={(e) => setForm({ ...form, include: e.target.value })} placeholder="DE|NL" />
          </div>
          <div className={cn('grid gap-1.5', form.manual && 'hidden')}>
            <Label>Исключать узлы (Regex)</Label>
            <Input value={form.exclude} onChange={(e) => setForm({ ...form, exclude: e.target.value })} placeholder="test|expired" />
          </div>
          <div className={cn('grid gap-1.5 sm:col-span-2', form.manual && 'hidden')}>
            <Label>Дополнительные HTTP-заголовки (JSON)</Label>
            <Textarea className="min-h-24 font-mono" value={headersText} onChange={(e) => setHeadersText(e.target.value)} />
          </div>
          <label className="flex items-center gap-2">
            <Switch checked={form.enabled} onCheckedChange={(enabled) => setForm({ ...form, enabled })} />{' '}
            {form.manual ? 'Группа включена' : 'Подписка включена'}
          </label>
          <label className={cn('flex items-center gap-2', form.manual && 'hidden')}>
            <Switch checked={form.update_on_startup} onCheckedChange={(update_on_startup) => setForm({ ...form, update_on_startup })} />{' '}
            Обновлять после запуска панели
          </label>
          <div className="flex justify-end gap-2 sm:col-span-2">
            <Button variant="outline" onClick={() => setForm(null)}>
              Отмена
            </Button>
            <Button disabled={!formValid || busy === 'save'} onClick={() => void save()}>
              {busy === 'save' && <Spinner />} Сохранить
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
          {!isRouting && (
            <div className="xkeen-subscription-toolbar">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <IconServer className="text-sky-400" size={18} /> Источники серверов
                </div>
                <div className="text-muted-foreground mt-1 truncate text-xs">
                  Проверка: {testUrlValid ? defaultTestUrl : 'задайте URL в Настройки → Основные'} · {pingTestTimeout} мс
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                <Button variant="outline" disabled={Boolean(busy)} onClick={() => void refresh()}>
                  <IconRefresh data-icon="inline-start" /> Обновить все
                </Button>
                <Button variant="outline" onClick={() => setServerForm({ name: 'Ручные серверы', links: '', targets: [] })}>
                  <IconPlus data-icon="inline-start" /> Добавить сервер
                </Button>
                <Button onClick={() => edit()}>
                  <IconPlus data-icon="inline-start" /> Добавить подписку
                </Button>
              </div>
            </div>
          )}
          {isRouting && (
            <section className="bg-card/35 rounded-xl border p-3">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <IconRoute className="text-sky-400" size={18} /> Маршрутизация по сервисам
                  </div>
                  <p className="text-muted-foreground mt-1 text-xs">
                    Назначайте сервис всей подписке или выбирайте конкретные серверы. Один сервис может использовать несколько подписок.
                  </p>
                </div>
                <Badge variant="outline">Сервисов: {serviceOptions.length}</Badge>
              </div>
              <div className="mt-3 flex flex-wrap gap-2" role="list" aria-label="Фильтр по сервисам">
                <Button
                  type="button"
                  size="sm"
                  variant={serviceFilter === 'all' ? 'secondary' : 'outline'}
                  onClick={() => setServiceFilter('all')}
                >
                  Все подписки · {items.length}
                </Button>
                {serviceUsage.map(({ service, subscriptions, servers }) => (
                  <Button
                    key={service}
                    type="button"
                    size="sm"
                    variant={serviceFilter === service ? 'secondary' : 'outline'}
                    onClick={() => setServiceFilter(serviceFilter === service ? 'all' : service)}
                    title={`${subscriptions} подписок, ${servers} серверов с индивидуальной настройкой`}
                  >
                    {service} · {subscriptions + servers}
                  </Button>
                ))}
              </div>
            </section>
          )}
          <div className="flex min-h-0 flex-col gap-2 overflow-auto pr-1">
            {loading ? (
              <div className="flex justify-center p-8">
                <Spinner />
              </div>
            ) : items.length === 0 ? (
              <div className="text-muted-foreground rounded-lg border p-8 text-center">Подписок пока нет</div>
            ) : visibleItems.length === 0 ? (
              <div className="text-muted-foreground rounded-lg border p-8 text-center">
                Для сервиса «{serviceFilter}» пока не назначены подписки или отдельные серверы
              </div>
            ) : (
              visibleItems.map((item) => {
                const loadedNodes = nodes[item.id] ?? []
                const query = (nodeSearch[item.id] ?? '').trim().toLowerCase()
                const visibleNodes = loadedNodes.filter((node) => {
                  if (!query) return true
                  return `${displayTag(nodeTag(node))} ${node.protocol ?? ''} ${nodeEndpoint(node)}`.toLowerCase().includes(query)
                })
                const selected = selectedNodes[item.id] ?? []
                const visibleTags = visibleNodes.map(nodeTag).filter(Boolean)
                const allVisibleSelected = visibleTags.length > 0 && visibleTags.every((tag) => selected.includes(tag))
                return (
                  <Collapsible
                    key={item.id}
                    open={Boolean(expanded[item.id])}
                    onOpenChange={(open) => toggleNodes(item.id, open)}
                    className="xkeen-subscription-card rounded-lg border"
                  >
                    <div className="flex items-start gap-3 p-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 font-medium">
                          {item.name}
                          <Badge variant="outline">{item.node_count} узлов</Badge>
                          {item.manual && <Badge variant="sky">Добавлены вручную</Badge>}
                          {item.source_file && <Badge variant="sky">Файл XKeen</Badge>}
                          {!item.enabled && <Badge variant="outline">выключена</Badge>}
                        </div>
                        <div className="text-muted-foreground mt-1 truncate text-xs">
                          {item.manual ? 'Локальная группа серверов' : item.url || item.source_file}
                        </div>
                        <div className="text-muted-foreground mt-1 text-xs">
                          {item.manual
                            ? `Изменена: ${formatDate(item.last_updated)}`
                            : `Каждые ${item.interval_minutes} мин · ${formatDate(item.last_updated)}`}
                        </div>
                        {isRouting && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {(item.targets ?? []).length > 0 ? (
                              item.targets.map((target) => (
                                <Badge key={target} variant="sky">
                                  <IconRoute size={12} /> {target}
                                </Badge>
                              ))
                            ) : (
                              <Badge variant="outline">Исходные теги</Badge>
                            )}
                            {(item.disabled_nodes ?? []).length > 0 && (
                              <Badge variant="outline">Исключено: {item.disabled_nodes.length}</Badge>
                            )}
                          </div>
                        )}
                        {item.last_error && <div className="text-destructive mt-1 text-xs">{item.last_error}</div>}
                      </div>
                      {!isRouting && (
                        <label
                          className="flex shrink-0 items-center gap-2 pt-1 text-xs"
                          title={item.enabled ? 'Выключить подписку' : 'Включить подписку'}
                        >
                          <Switch
                            checked={item.enabled}
                            disabled={Boolean(busy)}
                            aria-label={`${item.enabled ? 'Выключить' : 'Включить'} подписку ${item.name}`}
                            onCheckedChange={(enabled) => void toggleEnabled(item, enabled)}
                          />
                        </label>
                      )}
                      <CollapsibleTrigger
                        render={
                          <Button variant="ghost" size="icon-sm" aria-label={expanded[item.id] ? 'Скрыть серверы' : 'Показать серверы'} />
                        }
                      >
                        {expanded[item.id] ? <IconChevronUp /> : <IconChevronDown />}
                      </CollapsibleTrigger>
                      {!isRouting && !item.manual && (
                        <Button variant="ghost" size="icon-sm" disabled={Boolean(busy)} onClick={() => void refresh(item.id)}>
                          {busy === item.id ? <Spinner /> : <IconRefresh />}
                        </Button>
                      )}
                      {!isRouting && (
                        <Button variant="ghost" size="icon-sm" onClick={() => edit(item)}>
                          <IconEdit />
                        </Button>
                      )}
                      {!isRouting && (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="text-destructive"
                          disabled={Boolean(busy)}
                          onClick={() => void remove(item)}
                        >
                          <IconTrash />
                        </Button>
                      )}
                    </div>
                    <CollapsibleContent className="border-t p-3">
                      {isRouting && (
                        <section className="mb-3 rounded-xl border border-sky-400/20 bg-sky-400/5 p-3">
                          <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                            <div>
                              <div className="text-sm font-semibold">Сервисы для всей {item.manual ? 'группы' : 'подписки'}</div>
                              <div className="text-muted-foreground mt-0.5 text-xs">
                                Все серверы наследуют этот выбор, пока для них не задан отдельный маршрут.
                              </div>
                            </div>
                            {(item.targets ?? []).length > 0 && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={Boolean(busy)}
                                onClick={() => void saveRouting(item, { ...item, targets: [] }, 'Маршрут группы очищен')}
                              >
                                <IconX data-icon="inline-start" /> Очистить
                              </Button>
                            )}
                          </div>
                          <RoutingTargetPicker
                            compact
                            options={serviceOptions}
                            value={item.targets ?? []}
                            onChange={(targets) => void saveRouting(item, { ...item, targets }, 'Сервисы группы сохранены')}
                          />
                        </section>
                      )}
                      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
                        <div className="relative min-w-0 flex-1">
                          <IconSearch
                            className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2"
                            size={15}
                          />
                          <Input
                            className="pl-8"
                            value={nodeSearch[item.id] ?? ''}
                            onChange={(event) => setNodeSearch((current) => ({ ...current, [item.id]: event.target.value }))}
                            placeholder="Найти сервер, адрес или протокол"
                          />
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!testUrlValid || Boolean(nodesLoading[item.id]) || Boolean(testingSubscriptions[item.id])}
                          onClick={() => void testAllNodes(item.id)}
                        >
                          {testingSubscriptions[item.id] ? <Spinner data-icon="inline-start" /> : <IconBolt data-icon="inline-start" />}
                          Проверить все
                        </Button>
                      </div>
                      {isRouting && loadedNodes.length > 0 && (
                        <div className="bg-background/40 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
                          <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                            <Checkbox
                              checked={allVisibleSelected}
                              onCheckedChange={(checked) => selectVisibleNodes(item.id, visibleTags, checked === true)}
                              aria-label="Выбрать найденные серверы"
                            />
                            Выбрать найденные ({visibleTags.length})
                          </label>
                          <div className="text-muted-foreground text-xs">
                            {selected.length > 0 ? `Выбрано: ${selected.length}` : 'Выберите серверы для массовой настройки'}
                          </div>
                        </div>
                      )}
                      {isRouting && selected.length > 0 && (
                        <section className="mb-3 rounded-xl border border-sky-400/25 bg-sky-400/5 p-3">
                          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="text-sm font-semibold">Настройка выбранных серверов</div>
                              <div className="text-muted-foreground text-xs">
                                Назначьте {selected.length} серверам один или несколько сервисов одним действием.
                              </div>
                            </div>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setSelectedNodes((current) => ({ ...current, [item.id]: [] }))}
                            >
                              <IconX data-icon="inline-start" /> Снять выбор
                            </Button>
                          </div>
                          <RoutingTargetPicker
                            compact
                            options={serviceOptions}
                            value={bulkTargets[item.id] ?? item.targets ?? []}
                            onChange={(targets) => setBulkTargets((current) => ({ ...current, [item.id]: targets }))}
                          />
                          <div className="mt-3 flex flex-wrap gap-2">
                            <Button size="sm" disabled={Boolean(busy)} onClick={() => applyBulkTargets(item, false)}>
                              <IconRoute data-icon="inline-start" /> Назначить сервисы
                            </Button>
                            <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => applyBulkTargets(item, true)}>
                              Наследовать подписку
                            </Button>
                            <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => setBulkEnabled(item, true)}>
                              Включить
                            </Button>
                            <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => setBulkEnabled(item, false)}>
                              Исключить
                            </Button>
                          </div>
                        </section>
                      )}
                      {nodesLoading[item.id] && !nodes[item.id] ? (
                        <div className="flex justify-center p-6">
                          <Spinner />
                        </div>
                      ) : (nodes[item.id] ?? []).length === 0 ? (
                        <div className="text-muted-foreground py-4 text-center text-sm">Серверы не найдены</div>
                      ) : visibleNodes.length === 0 ? (
                        <div className="text-muted-foreground py-4 text-center text-sm">По вашему запросу серверы не найдены</div>
                      ) : (
                        <div className="flex flex-col gap-2">
                          {visibleNodes.map((node, index) => {
                            const tag = nodeTag(node)
                            const latest = nodeChecks[tag]
                            const historical = pingHistory[tag]?.at(-1)
                            const latency = latest?.latency ?? historical?.delay
                            const error = latest?.error ?? historical?.error
                            const enabled = !(item.disabled_nodes ?? []).includes(tag)
                            const inherited = !Object.prototype.hasOwnProperty.call(item.node_targets ?? {}, tag)
                            const assignedTargets = inherited ? (item.targets ?? []) : (item.node_targets[tag] ?? [])
                            const editorKey = `${item.id}\u0000${tag}`
                            return (
                              <div
                                key={`${tag}-${index}`}
                                className={cn('xkeen-subscription-node rounded-lg border', !enabled && 'opacity-60')}
                              >
                                <div className="flex items-center gap-3 p-2.5">
                                  {isRouting && (
                                    <>
                                      <Checkbox
                                        checked={selected.includes(tag)}
                                        onCheckedChange={(checked) => toggleNodeSelection(item.id, tag, checked === true)}
                                        aria-label={`Выбрать сервер ${displayTag(tag)}`}
                                      />
                                      <Switch
                                        checked={enabled}
                                        disabled={Boolean(busy)}
                                        onCheckedChange={(checked) => setNodeEnabled(item, tag, checked)}
                                        aria-label={`${enabled ? 'Исключить' : 'Включить'} сервер ${displayTag(tag)}`}
                                      />
                                    </>
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-sm font-medium">{displayTag(tag) || `Сервер ${index + 1}`}</div>
                                    <div className="text-muted-foreground truncate text-xs">
                                      {node.protocol ?? 'unknown'} · {nodeEndpoint(node)}
                                    </div>
                                    {isRouting && (
                                      <div className="mt-1 flex flex-wrap gap-1">
                                        {assignedTargets.length > 0 ? (
                                          assignedTargets.map((target) => (
                                            <Badge key={target} variant="outline">
                                              {target}
                                            </Badge>
                                          ))
                                        ) : (
                                          <span className="text-muted-foreground text-[11px]">Без сервиса · исходный маршрут</span>
                                        )}
                                        {inherited && <span className="text-muted-foreground text-[11px]">наследуется</span>}
                                      </div>
                                    )}
                                    {error && <div className="text-destructive mt-1 line-clamp-2 text-xs">{error}</div>}
                                  </div>
                                  {latency !== undefined && (
                                    <Badge variant={latency > 0 ? 'outline' : 'destructive'}>
                                      {latency > 0 ? `${latency} мс${latest?.status ? ` · HTTP ${latest.status}` : ''}` : 'ошибка'}
                                    </Badge>
                                  )}
                                  {isRouting && (
                                    <Button
                                      variant={editingNode === editorKey ? 'secondary' : 'outline'}
                                      size="icon-sm"
                                      onClick={() => setEditingNode((current) => (current === editorKey ? null : editorKey))}
                                      aria-label={`Настроить сервисы ${displayTag(tag)}`}
                                    >
                                      <IconRoute />
                                    </Button>
                                  )}
                                  <Button
                                    variant="outline"
                                    size="icon-sm"
                                    disabled={!testUrlValid || !tag || Boolean(testingNodes[tag]) || Boolean(testingSubscriptions[item.id])}
                                    onClick={() => void testNode(node)}
                                    aria-label={`Проверить ${displayTag(tag)}`}
                                  >
                                    {testingNodes[tag] ? <Spinner /> : <IconBolt />}
                                  </Button>
                                  {!isRouting && item.manual && (
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      className="text-destructive"
                                      disabled={Boolean(busy)}
                                      onClick={() => void deleteManualNode(item, tag)}
                                      aria-label={`Удалить сервер ${displayTag(tag)}`}
                                    >
                                      {busy === `delete-node-${tag}` ? <Spinner /> : <IconTrash />}
                                    </Button>
                                  )}
                                </div>
                                {isRouting && editingNode === editorKey && (
                                  <div className="border-t p-3">
                                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                      <div>
                                        <div className="text-sm font-medium">Сервисы этого сервера</div>
                                        <div className="text-muted-foreground text-xs">
                                          {inherited ? 'Сейчас используются сервисы всей подписки.' : 'Настроено индивидуально.'}
                                        </div>
                                      </div>
                                      {inherited ? (
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          onClick={() => setNodeTargets(item, tag, [...(item.targets ?? [])])}
                                        >
                                          Настроить отдельно
                                        </Button>
                                      ) : (
                                        <Button size="sm" variant="ghost" onClick={() => setNodeTargets(item, tag, null)}>
                                          Наследовать подписку
                                        </Button>
                                      )}
                                    </div>
                                    {!inherited && (
                                      <RoutingTargetPicker
                                        compact
                                        options={serviceOptions}
                                        value={item.node_targets[tag] ?? []}
                                        onChange={(targets) => setNodeTargets(item, tag, targets)}
                                      />
                                    )}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </CollapsibleContent>
                  </Collapsible>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function XraySubscriptionsPanel() {
  return (
    <div className="xkeen-subscriptions-page flex h-full min-h-0 flex-col p-3 sm:p-4">
      <div className="xkeen-subscriptions-panel flex min-h-0 flex-1 flex-col">
        <XraySubscriptionsManager />
      </div>
    </div>
  )
}

export function XraySubscriptionsModal() {
  const { modals, dispatch } = useModalContext()
  const close = () => dispatch({ type: 'SHOW_MODAL', modal: 'showXraySubscriptionsModal', show: false })

  return (
    <Dialog open={modals.showXraySubscriptionsModal} onOpenChange={(open) => !open && close()}>
      <DialogContent className="flex max-h-[90dvh] max-w-4xl! flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>Подписки Xray</DialogTitle>
          <DialogDescription>Несколько HTTP-подписок, фильтры, заголовки и индивидуальное расписание обновления.</DialogDescription>
        </DialogHeader>
        <XraySubscriptionsManager />
      </DialogContent>
    </Dialog>
  )
}
