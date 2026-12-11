import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { apiCall } from '@/lib/api'
import { useAppActions } from '@/lib/store'
import {
  IconActivity,
  IconAlertTriangle,
  IconArrowDown,
  IconArrowUp,
  IconCopy,
  IconDeviceFloppy,
  IconDotsVertical,
  IconDownload,
  IconEdit,
  IconGripVertical,
  IconHistory,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlus,
  IconRefresh,
  IconRotate,
  IconSearch,
  IconShieldCheck,
  IconTestPipe,
  IconTrash,
  IconUpload,
  IconX,
} from '@tabler/icons-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

interface FirewallRule {
  id: number
  table?: string | null
  chain?: string | null
  action: string
  specification: string
  managed: boolean
  editable: boolean
  enabled: boolean
  direction?: 'in' | 'out' | null
  protocol?: 'all' | 'tcp' | 'udp' | 'icmp' | 'icmpv6' | 'ipv6-icmp' | null
  family: 'ipv4' | 'ipv6'
  port?: number | null
  ports?: string | null
  source_ports?: string | null
  source?: string | null
  destination?: string | null
  name?: string | null
  interface?: string | null
  states?: string | null
  rate_limit?: string | null
  packets: number
  bytes: number
  logging: boolean
  last_hit?: string | null
  never_used: boolean
  shadowed_by?: number | null
  device_mac?: string | null
  device_ip?: string | null
}
interface FirewallResult {
  success: boolean
  error?: string
  provider?: 'nftables' | 'ufw' | 'iptables'
  active?: boolean
  version?: string
  rules?: FirewallRule[]
  note?: string
  rollback_token?: string | null
  rollback_seconds?: number | null
  connectivity_ok?: boolean
}
interface RuleForm {
  action: 'allow' | 'deny' | 'reject'
  direction: 'in' | 'out'
  protocol: 'all' | 'tcp' | 'udp' | 'icmp' | 'icmpv6'
  family: 'ipv4' | 'ipv6'
  ports: string
  source_ports: string
  source: string
  destination: string
  name: string
  interface: string
  states: string
  rate_limit: string
  logging: boolean
  device_mac: string
  device_ip: string
}
interface HistoryDetail {
  name: string
  author: string
  reason: string
  created_at: string
}
interface PersistenceResult {
  success: boolean
  path: string
  saved_rules: number
  history: string[]
  details?: HistoryDetail[]
  error?: string | null
}
interface LogEvent {
  line: string
  timestamp?: string | null
  action: 'allowed' | 'blocked'
  source?: string | null
  destination?: string | null
  source_port?: number | null
  destination_port?: number | null
  protocol?: string | null
  rule_name?: string | null
}
interface LogsResult {
  success: boolean
  lines: string[]
  events: LogEvent[]
  error?: string | null
}
interface DeviceHost {
  ip?: string
  name?: string
  hostname?: string
  mac?: string
  ssid?: string
  interface?: string | { name?: string }
}
interface DeviceListResult {
  success?: boolean
  host?: DeviceHost[]
}
interface PersistedRule {
  family?: 'ipv4' | 'ipv6'
  table: string
  chain: string
  args: string[]
}
interface PreviewResult {
  success: boolean
  command: string
  matching_rule?: number | null
  conflicts: number[]
  shadowed_by?: number | null
  lockout_risk: boolean
  connectivity_ok: boolean
  error?: string | null
}
interface ConnectivityResult {
  success: boolean
  reachable: boolean
  message: string
}
interface FirewallProfile {
  name: string
  author: string
  reason: string
  created_at: string
  rules: PersistedRule[]
}
interface ProfilesResult {
  success: boolean
  profiles: FirewallProfile[]
  error?: string | null
}
type OwnershipFilter = 'all' | 'managed' | 'system'
type DeviceGroup = 'manual' | 'xbox' | 'pc' | 'phones'
type LogFilter = 'all' | 'allowed' | 'blocked' | 'xbox' | 'xkeen'

const initialForm: RuleForm = {
  action: 'allow',
  direction: 'in',
  protocol: 'tcp',
  family: 'ipv4',
  ports: '',
  source_ports: '',
  source: 'any',
  destination: 'any',
  name: '',
  interface: '',
  states: '',
  rate_limit: '',
  logging: false,
  device_mac: '',
  device_ip: '',
}
const formAction = (v: string): RuleForm['action'] =>
  v === 'ACCEPT' || v === 'ALLOW' ? 'allow' : v === 'DROP' || v === 'DENY' ? 'deny' : 'reject'
function validPorts(value: string) {
  const a = value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
  return (
    a.length > 0 &&
    a.length <= 15 &&
    a.every((v) => {
      const [x, y = x] = v.split('-')
      const n = Number(x),
        m = Number(y)
      return Number.isInteger(n) && Number.isInteger(m) && n > 0 && m <= 65535 && n <= m
    })
  )
}
function formatBytes(n: number) {
  if (!Number.isFinite(n) || n <= 0) return '0 Б'
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ']
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1)
  const value = n / 1024 ** i
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(value >= 10 ? 1 : 2)} ${units[i]}`
}
function deviceTitle(d: DeviceHost) {
  return d.name || d.hostname || d.ip || d.mac || 'Устройство'
}
function deviceInterface(d: DeviceHost) {
  return typeof d.interface === 'string' ? d.interface : d.interface?.name || ''
}
function groupFor(d: DeviceHost): Exclude<DeviceGroup, 'manual'> {
  const text = `${d.name ?? ''} ${d.hostname ?? ''}`.toLowerCase()
  if (/xbox|xboxone|series/.test(text)) return 'xbox'
  if (/iphone|android|phone|pixel|galaxy|redmi|poco/.test(text)) return 'phones'
  return 'pc'
}
function localDate(value?: string | null) {
  if (!value) return 'никогда'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ru-RU')
}

export function FirewallPanel() {
  const { showToast } = useAppActions()
  const importRef = useRef<HTMLInputElement>(null)
  const [data, setData] = useState<FirewallResult | null>(null),
    [form, setForm] = useState<RuleForm>(initialForm),
    [editing, setEditing] = useState<FirewallRule | null>(null)
  const [query, setQuery] = useState(''),
    [tableFilter, setTableFilter] = useState('all'),
    [chainFilter, setChainFilter] = useState('all'),
    [actionFilter, setActionFilter] = useState('all'),
    [ownershipFilter, setOwnershipFilter] = useState<OwnershipFilter>('all')
  const [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [persistence, setPersistence] = useState<PersistenceResult | null>(null),
    [devices, setDevices] = useState<DeviceHost[]>([]),
    [historyName, setHistoryName] = useState('')
  const [logs, setLogs] = useState<LogEvent[]>([]),
    [logQuery, setLogQuery] = useState(''),
    [logFilter, setLogFilter] = useState<LogFilter>('all'),
    [activeTab, setActiveTab] = useState('rules')
  const [preview, setPreview] = useState<PreviewResult | null>(null),
    [, setConnectivity] = useState<boolean | null>(null),
    [deviceGroup, setDeviceGroup] = useState<DeviceGroup>('manual')
  const [profiles, setProfiles] = useState<FirewallProfile[]>([]),
    [profileName, setProfileName] = useState('Дом'),
    [author, setAuthor] = useState('admin'),
    [reason, setReason] = useState('')
  const [dragged, setDragged] = useState<FirewallRule | null>(null)
  const [highlightedRule, setHighlightedRule] = useState<string | null>(null)
  const [rawEditing, setRawEditing] = useState(false),
    [rawSpecification, setRawSpecification] = useState('')
  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [f, p, d, ps] = await Promise.all([
        apiCall<FirewallResult>('GET', 'firewall'),
        apiCall<PersistenceResult>('GET', 'firewall/persistence'),
        apiCall<DeviceListResult>('GET', 'device-list').catch((): DeviceListResult => ({ success: false })),
        apiCall<ProfilesResult>('GET', 'firewall/profiles').catch((): ProfilesResult => ({ success: false, profiles: [] })),
      ])
      setData(f)
      setPersistence(p)
      setDevices(d.host ?? [])
      setProfiles(ps.profiles ?? [])
      setConnectivity(f.connectivity_ok ?? null)
      if (!f.success) showToast(f.error ?? 'Не удалось определить фаервол', 'error')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось загрузить фаервол', 'error')
    } finally {
      setLoading(false)
    }
  }, [showToast])
  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => {
    if (activeTab !== 'events') return
    let stopped = false
    const refresh = async () => {
      if (document.hidden) return
      const result = await apiCall<LogsResult>('GET', 'firewall/logs').catch((): LogsResult => ({ success: false, lines: [], events: [] }))
      if (!stopped) setLogs(result.events ?? [])
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 2000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [activeTab])
  const rules = data?.rules ?? []
  const tableOptions = useMemo(() => [...new Set(rules.map((r) => r.table ?? 'UFW'))].sort(), [rules]),
    chainOptions = useMemo(() => [...new Set(rules.map((r) => r.chain).filter((v): v is string => Boolean(v)))].sort(), [rules]),
    actionOptions = useMemo(() => [...new Set(rules.map((r) => r.action))].sort(), [rules])
  const filteredRules = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rules.filter((r) => {
      const t = r.table ?? 'UFW'
      const match =
        !q ||
        [
          r.id,
          t,
          r.chain,
          r.action,
          r.specification,
          r.family,
          r.protocol,
          r.ports,
          r.source_ports,
          r.source,
          r.destination,
          r.name,
          r.interface,
          r.states,
          r.rate_limit,
          r.device_mac,
          r.device_ip,
        ]
          .filter((v) => v != null)
          .some((v) => String(v).toLowerCase().includes(q))
      return (
        match &&
        (tableFilter === 'all' || t === tableFilter) &&
        (chainFilter === 'all' || r.chain === chainFilter) &&
        (actionFilter === 'all' || r.action === actionFilter) &&
        (ownershipFilter === 'all' || (ownershipFilter === 'managed' ? r.managed : !r.managed))
      )
    })
  }, [rules, query, tableFilter, chainFilter, actionFilter, ownershipFilter])
  const filteredLogs = useMemo(() => {
    const q = logQuery.toLowerCase()
    return logs.filter((e) => {
      const text = [
        e.line,
        e.source,
        e.destination,
        e.source_port,
        e.destination_port,
        e.protocol,
        e.rule_name,
        devices.find((d) => d.ip === e.source)?.name,
      ]
        .join(' ')
        .toLowerCase()
      const tag =
        logFilter === 'all' ||
        e.action === logFilter ||
        (logFilter === 'xbox' && /xbox/.test(text)) ||
        (logFilter === 'xkeen' && /xkeen/.test(text))
      return tag && (!q || text.includes(q))
    })
  }, [logs, logQuery, logFilter, devices])
  const portProtocol = form.protocol === 'tcp' || form.protocol === 'udp',
    formValid =
      (!form.ports || validPorts(form.ports)) &&
      (!form.source_ports || validPorts(form.source_ports)) &&
      (portProtocol || (!form.ports && !form.source_ports))
  const interfaces = useMemo(
    () => [...new Set(devices.flatMap((d) => [deviceInterface(d), d.ssid ?? '']).filter(Boolean))].sort(),
    [devices]
  )
  const groupDevices = useMemo(
    () => (deviceGroup === 'manual' ? [] : devices.filter((d) => d.ip && groupFor(d) === deviceGroup)),
    [devices, deviceGroup]
  )
  const dhcpWarnings = useMemo(
    () =>
      rules.flatMap((rule) => {
        if (!rule.device_mac) return []
        const current = devices.find((d) => d.mac?.toLowerCase() === rule.device_mac?.toLowerCase())
        return current?.ip && current.ip !== rule.device_ip && current.ip !== rule.source ? [{ rule, current }] : []
      }),
    [rules, devices]
  )
  function clearFilters() {
    setQuery('')
    setTableFilter('all')
    setChainFilter('all')
    setActionFilter('all')
    setOwnershipFilter('all')
  }
  const ruleDomId = (rule: FirewallRule) =>
    `firewall-rule-${rule.family}-${rule.table ?? 'ufw'}-${rule.chain ?? 'main'}-${rule.id}`.replace(/[^a-zA-Z0-9_-]/g, '-')
  function openShadowingRule(rule: FirewallRule) {
    const target = rules.find(
      (candidate) =>
        candidate.id === rule.shadowed_by &&
        candidate.family === rule.family &&
        (candidate.table ?? 'UFW') === (rule.table ?? 'UFW') &&
        (candidate.chain ?? '') === (rule.chain ?? '')
    )
    if (!target) {
      showToast(`Правило №${rule.shadowed_by} не найдено в текущем наборе`, 'error')
      return
    }
    clearFilters()
    setActiveTab('rules')
    const domId = ruleDomId(target)
    setHighlightedRule(domId)
    window.setTimeout(() => {
      document.getElementById(domId)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      window.setTimeout(() => setHighlightedRule((current) => (current === domId ? null : current)), 2200)
    }, 50)
  }
  function cancelEditing() {
    setEditing(null)
    setForm(initialForm)
    setPreview(null)
    setDeviceGroup('manual')
    setRawEditing(false)
    setRawSpecification('')
  }
  function startEditing(r: FirewallRule) {
    if (!r.editable) return
    const raw = data?.provider === 'iptables' && !r.managed
    setEditing(r)
    setRawEditing(raw)
    setRawSpecification(raw ? r.specification : '')
    setForm({
      action: formAction(r.action),
      direction: r.direction ?? 'in',
      protocol: r.protocol === 'ipv6-icmp' ? 'icmpv6' : (r.protocol ?? 'all'),
      family: r.family,
      ports: r.ports || (r.port ? String(r.port) : ''),
      source_ports: r.source_ports || '',
      source: r.source || 'any',
      destination: r.destination || 'any',
      name: r.name || '',
      interface: r.interface || '',
      states: r.states || '',
      rate_limit: r.rate_limit || '',
      logging: r.logging,
      device_mac: r.device_mac || '',
      device_ip: r.device_ip || '',
    })
    setPreview(null)
    setDeviceGroup('manual')
    setActiveTab('rules')
    requestAnimationFrame(() => document.getElementById('firewall-rule-editor')?.scrollIntoView({ behavior: 'smooth' }))
  }
  async function refreshPersistence() {
    setPersistence(await apiCall<PersistenceResult>('GET', 'firewall/persistence'))
  }
  async function confirmSafe(result: FirewallResult) {
    setData(result)
    setConnectivity(result.connectivity_ok ?? null)
    if (!result.rollback_token) return
    const check = await apiCall<ConnectivityResult>('GET', 'firewall/connectivity').catch((): ConnectivityResult => ({
      success: false,
      reachable: false,
      message: 'Нет ответа',
    }))
    setConnectivity(check.reachable)
    if (check.reachable) {
      await apiCall<ConnectivityResult>('POST', 'firewall/confirm', { token: result.rollback_token })
      showToast('Связь проверена, изменение подтверждено')
    } else showToast(`Связь потеряна: правила вернутся через ${result.rollback_seconds ?? 45} сек.`, 'error')
  }
  async function callMutation(method: string, endpoint: string, body: unknown) {
    const result = await apiCall<FirewallResult>(method, endpoint, body)
    if (!result.success) throw new Error(result.error)
    await confirmSafe(result)
    void refreshPersistence()
    return result
  }
  async function runPreview(candidate: RuleForm = form) {
    const result = await apiCall<PreviewResult>('POST', 'firewall/preview', {
      ...candidate,
      port: Number(candidate.ports.split(/[,-]/)[0]) || 0,
    })
    setPreview(result)
    setConnectivity(result.connectivity_ok)
    if (!result.success) showToast(result.error ?? 'Проверка не выполнена', 'error')
    return result
  }
  async function saveRule() {
    if ((rawEditing ? !rawSpecification.trim() : !formValid) || (editing && !data?.provider)) return
    setBusy(true)
    try {
      if (rawEditing && editing) {
        if (!confirm('Системное правило будет заменено с автоматическим откатом при потере связи. Продолжить?')) return
        await callMutation('PATCH', 'firewall/rules', {
          provider: data?.provider,
          index: editing.id,
          table: editing.table,
          chain: editing.chain,
          family: editing.family,
          raw_specification: rawSpecification,
        })
        showToast('Системное правило обновлено')
      } else {
        const check = await runPreview()
        if (!check.success) throw new Error(check.error ?? 'Правило не прошло проверку')
        if (
          check.lockout_risk &&
          !confirm('Правило может закрыть доступ к панели или SSH. Применить с автоматическим откатом через 45 секунд?')
        )
          return
        const targets = !editing && deviceGroup !== 'manual' ? groupDevices : []
        if (targets.length) {
          for (const device of targets) {
            const candidate = {
              ...form,
              source: device.ip!,
              device_ip: device.ip!,
              device_mac: device.mac ?? '',
              name: `${form.name || 'Правило'} · ${deviceTitle(device)}`,
            }
            await callMutation('POST', 'firewall/rules', { ...candidate, port: Number(candidate.ports.split(/[,-]/)[0]) || 0 })
          }
          showToast(`Добавлено правил для группы: ${targets.length}`)
        } else {
          await callMutation(editing ? 'PATCH' : 'POST', 'firewall/rules', {
            ...(editing ? { provider: data?.provider, index: editing.id, table: editing.table, chain: editing.chain } : {}),
            ...form,
            port: Number(form.ports.split(/[,-]/)[0]) || 0,
          })
          showToast(editing ? 'Правило обновлено' : 'Правило добавлено')
        }
      }
      cancelEditing()
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось сохранить правило', 'error')
    } finally {
      setBusy(false)
    }
  }
  async function deleteRule(r: FirewallRule) {
    if (!data?.provider || !confirm(`Удалить правило №${r.id}?`)) return
    setBusy(true)
    try {
      await callMutation('DELETE', 'firewall/rules', {
        provider: data.provider,
        index: r.id,
        table: r.table,
        chain: r.chain,
        family: r.family,
      })
      if (editing === r) cancelEditing()
      showToast('Правило удалено')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка удаления', 'error')
    } finally {
      setBusy(false)
    }
  }
  async function ruleAction(
    r: FirewallRule,
    action: 'up' | 'down' | 'duplicate' | 'disable' | 'enable' | 'reset' | 'move',
    target_index?: number
  ) {
    if (!data?.provider) return
    setBusy(true)
    try {
      await callMutation('POST', 'firewall/rules/action', {
        provider: data.provider,
        index: r.id,
        table: r.table,
        chain: r.chain,
        family: r.family,
        action,
        target_index,
      })
      showToast(action === 'reset' ? 'Счётчик очищен' : 'Правило изменено')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка изменения', 'error')
    } finally {
      setBusy(false)
    }
  }
  async function saveSnapshot() {
    setBusy(true)
    try {
      const p = await apiCall<PersistenceResult>('POST', 'firewall/snapshot', { author, reason })
      if (!p.success) throw new Error(p.error ?? undefined)
      setPersistence(p)
      setReason('')
      showToast(`Снимок сохранён · правил: ${p.saved_rules}`)
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка сохранения', 'error')
    } finally {
      setBusy(false)
    }
  }
  async function exportProfile() {
    const profile = await apiCall<PersistedRule[]>('GET', 'firewall/export')
    const url = URL.createObjectURL(new Blob([JSON.stringify(profile, null, 2)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `xkeen-firewall-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }
  async function importProfile(file: File) {
    setBusy(true)
    try {
      const profile = JSON.parse(await file.text()) as PersistedRule[]
      if (!Array.isArray(profile)) throw new Error('Неверный формат профиля')
      const current = await apiCall<PersistedRule[]>('GET', 'firewall/export')
      const oldSet = new Set(current.map((v) => JSON.stringify(v))),
        newSet = new Set(profile.map((v) => JSON.stringify(v)))
      const added = [...newSet].filter((v) => !oldSet.has(v)).length,
        removed = [...oldSet].filter((v) => !newSet.has(v)).length
      if (!confirm(`Предпросмотр импорта: добавить ${added}, удалить ${removed}, без изменений ${profile.length - added}. Продолжить?`))
        return
      const p = await apiCall<PersistenceResult>('PUT', 'firewall/persistence', profile)
      if (!p.success) throw new Error(p.error ?? undefined)
      setPersistence(p)
      await load()
      showToast(`Применено правил: ${p.saved_rules}`)
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка импорта', 'error')
    } finally {
      setBusy(false)
      if (importRef.current) importRef.current.value = ''
    }
  }
  async function restoreHistory() {
    if (!historyName) return
    setBusy(true)
    try {
      const p = await apiCall<PersistenceResult>('POST', 'firewall/history', { name: historyName })
      if (!p.success) throw new Error(p.error ?? undefined)
      setPersistence(p)
      setHistoryName('')
      await load()
      showToast(`Восстановлено правил: ${p.saved_rules}`)
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка восстановления', 'error')
    } finally {
      setBusy(false)
    }
  }
  async function saveNamedProfile() {
    setBusy(true)
    try {
      const result = await apiCall<ProfilesResult>('POST', 'firewall/profiles', { name: profileName, author, reason })
      if (!result.success) throw new Error(result.error ?? undefined)
      setProfiles(result.profiles)
      setReason('')
      showToast(`Профиль «${profileName}» сохранён`)
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка профиля', 'error')
    } finally {
      setBusy(false)
    }
  }
  async function profileAction(name: string, action: 'apply' | 'delete') {
    if (action === 'delete' && !confirm(`Удалить профиль «${name}»?`)) return
    setBusy(true)
    try {
      const result = await apiCall<ProfilesResult>('POST', 'firewall/profiles/action', { name, action })
      if (!result.success) throw new Error(result.error ?? undefined)
      setProfiles(result.profiles)
      if (action === 'apply') await load()
      showToast(action === 'apply' ? 'Профиль применён' : 'Профиль удалён')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Ошибка профиля', 'error')
    } finally {
      setBusy(false)
    }
  }
  function createRuleFromLog(event: LogEvent) {
    setForm({
      ...initialForm,
      action: 'allow',
      direction: 'in',
      protocol: event.protocol === 'udp' ? 'udp' : 'tcp',
      ports: event.destination_port ? String(event.destination_port) : '',
      source: event.source || 'any',
      destination: event.destination || 'any',
      name: `Из журнала ${event.source ?? ''}`.trim(),
      logging: true,
    })
    setActiveTab('rules')
    requestAnimationFrame(() => document.getElementById('firewall-rule-editor')?.scrollIntoView({ behavior: 'smooth' }))
  }
  function jumpToRule(event: LogEvent) {
    setQuery(event.rule_name || event.source || '')
    setActiveTab('rules')
  }
  const iptablesActive = data?.provider === 'iptables' && Boolean(data.active)
  const ufwActive = data?.provider === 'ufw' && Boolean(data.active)
  const nftablesActive = data?.provider === 'nftables' && Boolean(data.active)
  return (
    <div className="absolute inset-0 overflow-y-auto p-3 sm:p-4">
      <div className="xkeen-firewall-page mx-auto flex w-full max-w-7xl flex-col gap-4 pb-6">
        <div className="xkeen-firewall-statusbar" aria-label="Состояние сетевых экранов">
          <div className="xkeen-firewall-status-item">
            <span className={`xkeen-status-dot ${iptablesActive ? 'is-active' : ''}`} />
            <span>iptables</span>
            <strong>{iptablesActive ? 'активен' : 'неактивен'}</strong>
          </div>
          <div className="xkeen-firewall-status-item">
            <span className={`xkeen-status-dot ${ufwActive ? 'is-active' : ''}`} />
            <span>ufw</span>
            <strong>{ufwActive ? 'активен' : 'неактивен'}</strong>
          </div>
          {data?.provider === 'nftables' && (
            <div className="xkeen-firewall-status-item">
              <span className={`xkeen-status-dot ${nftablesActive ? 'is-active' : ''}`} />
              <span>nftables</span>
              <strong>{nftablesActive ? 'активен' : 'неактивен'}</strong>
            </div>
          )}
          <span className="text-muted-foreground ml-auto text-xs tabular-nums">{rules.length} правил</span>
          <Button variant="outline" size="icon" aria-label="Обновить статус" disabled={loading || busy} onClick={() => void load()}>
            <IconRefresh className={loading ? 'animate-spin' : ''} />
          </Button>
        </div>
        {dhcpWarnings.length > 0 && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300">
            <IconAlertTriangle className="mr-2 inline size-4" />
            DHCP изменил адрес у {dhcpWarnings.length} устройств:{' '}
            {dhcpWarnings.map((w) => `${w.rule.name || `№${w.rule.id}`}: ${w.rule.source} → ${w.current.ip}`).join('; ')}
          </div>
        )}
        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList className="xkeen-section-tabs w-full justify-start">
            <TabsTrigger value="rules">
              <IconShieldCheck data-icon="inline-start" /> Правила
            </TabsTrigger>
            <TabsTrigger value="events">
              <IconActivity data-icon="inline-start" /> События
            </TabsTrigger>
            <TabsTrigger value="profiles">
              <IconHistory data-icon="inline-start" /> Профили
            </TabsTrigger>
            <TabsTrigger value="test">
              <IconTestPipe data-icon="inline-start" /> Проверка
            </TabsTrigger>
          </TabsList>
          <TabsContent value="rules" className="mt-4 flex flex-col gap-4">
            <Card id="firewall-rule-editor" className="xkeen-firewall-editor">
              <CardHeader>
                <CardTitle>{editing ? `Правило №${editing.id}` : 'Создать правило'}</CardTitle>
                <CardDescription>
                  {rawEditing
                    ? 'Редактируется исходное системное правило. Таблица, цепочка и позиция сохраняются; при потере связи изменение автоматически откатится.'
                    : 'Настройте доступ для устройства, сервиса или диапазона адресов. Перед применением правило будет проверено.'}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {rawEditing && editing && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap gap-2">
                      <Badge variant="outline">{editing.family.toUpperCase()}</Badge>
                      <Badge variant="outline">
                        {editing.table} / {editing.chain}
                      </Badge>
                      <Badge variant="amber">системное правило</Badge>
                    </div>
                    <Field>
                      <FieldLabel>Параметры правила iptables</FieldLabel>
                      <Textarea
                        className="min-h-28 font-mono text-xs"
                        value={rawSpecification}
                        onChange={(e) => setRawSpecification(e.target.value)}
                        spellCheck={false}
                      />
                    </Field>
                    <p className="text-muted-foreground text-xs">
                      Укажите параметры от условий до действия, например: <code>-p tcp --dport 443 -j ACCEPT</code>. Команда, таблица и
                      цепочка меняются отдельно и здесь недоступны.
                    </p>
                  </div>
                )}
                <div className={rawEditing ? 'hidden' : 'grid gap-3 sm:grid-cols-2 lg:grid-cols-4'}>
                  <Field>
                    <FieldLabel>Название</FieldLabel>
                    <Input placeholder="Xbox Live" value={form.name} onChange={(e) => setForm((v) => ({ ...v, name: e.target.value }))} />
                  </Field>
                  <Field>
                    <FieldLabel>Действие</FieldLabel>
                    <Select value={form.action} onValueChange={(v) => v && setForm((f) => ({ ...f, action: v as RuleForm['action'] }))}>
                      <SelectTrigger>
                        <span>{{ allow: 'Разрешить', deny: 'Запретить', reject: 'Отклонить' }[form.action]}</span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="allow">Разрешить</SelectItem>
                        <SelectItem value="deny">Запретить</SelectItem>
                        <SelectItem value="reject">Отклонить</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Направление</FieldLabel>
                    <Select
                      value={form.direction}
                      disabled={Boolean(editing && data?.provider === 'iptables')}
                      onValueChange={(v) => v && setForm((f) => ({ ...f, direction: v as RuleForm['direction'] }))}
                    >
                      <SelectTrigger>
                        <span>{form.direction === 'in' ? 'Входящее' : 'Исходящее'}</span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="in">Входящее</SelectItem>
                        <SelectItem value="out">Исходящее</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>IP-версия</FieldLabel>
                    <Select
                      value={form.family}
                      disabled={Boolean(editing)}
                      onValueChange={(v) =>
                        v &&
                        setForm((f) => ({
                          ...f,
                          family: v as RuleForm['family'],
                          protocol: v === 'ipv4' && f.protocol === 'icmpv6' ? 'icmp' : f.protocol,
                        }))
                      }
                    >
                      <SelectTrigger>
                        <span>{form.family.toUpperCase()}</span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="ipv4">IPv4</SelectItem>
                        <SelectItem value="ipv6">IPv6</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Протокол</FieldLabel>
                    <Select
                      value={form.protocol}
                      onValueChange={(v) =>
                        v &&
                        setForm((f) => ({
                          ...f,
                          protocol: v as RuleForm['protocol'],
                          ports: v === 'tcp' || v === 'udp' ? f.ports : '',
                          source_ports: v === 'tcp' || v === 'udp' ? f.source_ports : '',
                        }))
                      }
                    >
                      <SelectTrigger>
                        <span>{form.protocol === 'all' ? 'Любой' : form.protocol.toUpperCase()}</span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">Любой</SelectItem>
                        <SelectItem value="tcp">TCP</SelectItem>
                        <SelectItem value="udp">UDP</SelectItem>
                        <SelectItem value="icmp">ICMP</SelectItem>
                        {form.family === 'ipv6' && <SelectItem value="icmpv6">ICMPv6</SelectItem>}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Порты назначения</FieldLabel>
                    <Input
                      disabled={!portProtocol}
                      placeholder="80,443,1000-1100"
                      value={form.ports}
                      onChange={(e) => setForm((v) => ({ ...v, ports: e.target.value }))}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Исходные порты</FieldLabel>
                    <Input
                      disabled={!portProtocol}
                      placeholder="1024-65535"
                      value={form.source_ports}
                      onChange={(e) => setForm((v) => ({ ...v, source_ports: e.target.value }))}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Группа устройств</FieldLabel>
                    <Select value={deviceGroup} disabled={Boolean(editing)} onValueChange={(v) => v && setDeviceGroup(v as DeviceGroup)}>
                      <SelectTrigger>
                        <span>
                          {{ manual: 'Одно устройство / вручную', xbox: 'Xbox', pc: 'Компьютеры', phones: 'Телефоны' }[deviceGroup]}
                        </span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="manual">Одно устройство / вручную</SelectItem>
                        <SelectItem value="xbox">Xbox ({devices.filter((d) => groupFor(d) === 'xbox').length})</SelectItem>
                        <SelectItem value="pc">Компьютеры ({devices.filter((d) => groupFor(d) === 'pc').length})</SelectItem>
                        <SelectItem value="phones">Телефоны ({devices.filter((d) => groupFor(d) === 'phones').length})</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Устройство</FieldLabel>
                    <Select
                      value={devices.find((d) => d.ip === form.source)?.ip ?? 'manual'}
                      disabled={deviceGroup !== 'manual'}
                      onValueChange={(v) => {
                        const d = devices.find((x) => x.ip === v)
                        if (d)
                          setForm((f) => ({
                            ...f,
                            source: v,
                            device_ip: v,
                            device_mac: d.mac ?? '',
                            interface: deviceInterface(d) || f.interface,
                          }))
                      }}
                    >
                      <SelectTrigger>
                        <span className="truncate">
                          {devices.find((device) => device.ip === form.source)
                            ? `${deviceTitle(devices.find((device) => device.ip === form.source)!)} · ${form.source}`
                            : 'Вручную'}
                        </span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="manual">Вручную</SelectItem>
                        {devices
                          .filter((d) => d.ip)
                          .map((d) => (
                            <SelectItem key={`${d.ip}-${d.mac}`} value={d.ip!}>
                              {deviceTitle(d)} · {d.ip}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Источник</FieldLabel>
                    <Input
                      disabled={deviceGroup !== 'manual'}
                      placeholder="any или IP/CIDR"
                      value={form.source}
                      onChange={(e) => setForm((v) => ({ ...v, source: e.target.value, device_ip: '', device_mac: '' }))}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Назначение</FieldLabel>
                    <Input
                      placeholder="any или IP/CIDR"
                      value={form.destination}
                      onChange={(e) => setForm((v) => ({ ...v, destination: e.target.value }))}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Интерфейс / Wi‑Fi</FieldLabel>
                    <Select
                      value={form.interface || 'any'}
                      onValueChange={(v) => v && setForm((f) => ({ ...f, interface: v === 'any' ? '' : v }))}
                    >
                      <SelectTrigger>
                        <span>{form.interface || 'Любой'}</span>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="any">Любой</SelectItem>
                        {interfaces.map((v) => (
                          <SelectItem key={v} value={v}>
                            {v}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Состояния</FieldLabel>
                    <Input
                      placeholder="NEW,ESTABLISHED,RELATED"
                      value={form.states}
                      onChange={(e) => setForm((v) => ({ ...v, states: e.target.value }))}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Ограничение частоты</FieldLabel>
                    <Input
                      disabled={data?.provider === 'ufw'}
                      placeholder="10/second"
                      value={form.rate_limit}
                      onChange={(e) => setForm((v) => ({ ...v, rate_limit: e.target.value }))}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Журнал правила</FieldLabel>
                    <label className="flex h-9 items-center gap-2 rounded-md border px-3">
                      <Checkbox checked={form.logging} onCheckedChange={(v) => setForm((f) => ({ ...f, logging: v === true }))} />
                      Записывать срабатывания
                    </label>
                  </Field>
                </div>
                {!rawEditing && deviceGroup !== 'manual' && (
                  <div className="text-muted-foreground mt-3 text-sm">
                    Будет создано отдельных правил: {groupDevices.length}. Их IP и MAC сохранятся для предупреждений DHCP.
                  </div>
                )}
                {!rawEditing && preview && (
                  <div
                    className={`mt-3 rounded-lg border p-3 text-sm ${preview.lockout_risk ? 'border-rose-500/40 bg-rose-500/10' : 'bg-muted/50'}`}
                  >
                    <div className="flex flex-wrap gap-2">
                      <Badge variant={preview.success ? 'emerald' : 'rose'}>{preview.success ? 'команда корректна' : 'ошибка'}</Badge>
                      {preview.matching_rule && <Badge variant="amber">сначала совпадёт №{preview.matching_rule}</Badge>}
                      {preview.conflicts.length > 0 && <Badge variant="outline">конфликтов: {preview.conflicts.length}</Badge>}
                      {preview.lockout_risk && <Badge variant="rose">риск потери доступа</Badge>}
                    </div>
                    <code className="mt-2 block overflow-x-auto text-xs whitespace-pre">{preview.command || preview.error}</code>
                  </div>
                )}
                <div className="mt-4 flex flex-wrap gap-2">
                  {!rawEditing && (
                    <Button variant="outline" disabled={!formValid || busy || !data?.success} onClick={() => void runPreview()}>
                      <IconTestPipe data-icon="inline-start" />
                      Проверить
                    </Button>
                  )}
                  <Button
                    disabled={
                      (rawEditing ? !rawSpecification.trim() : !formValid) ||
                      busy ||
                      !data?.success ||
                      (!rawEditing && deviceGroup !== 'manual' && groupDevices.length === 0)
                    }
                    onClick={() => void saveRule()}
                  >
                    {busy ? <Spinner /> : editing ? <IconEdit data-icon="inline-start" /> : <IconPlus data-icon="inline-start" />}
                    {editing ? 'Сохранить' : 'Применить'}
                  </Button>
                  {editing && (
                    <Button variant="outline" onClick={cancelEditing}>
                      <IconX data-icon="inline-start" />
                      Отменить
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
            <Card className="xkeen-firewall-rules">
              <CardHeader>
                <CardTitle>Текущие правила</CardTitle>
                <CardDescription>
                  Показано {filteredRules.length} из {rules.length}. Порядок правил определяет приоритет.
                </CardDescription>
              </CardHeader>
              <CardContent className="px-0">
                <div className="grid gap-2 px-4 pb-4 md:grid-cols-2 lg:grid-cols-[minmax(16rem,1.8fr)_repeat(4,minmax(7rem,1fr))_auto]">
                  <div className="relative">
                    <IconSearch className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
                    <Input
                      className="pl-9"
                      placeholder="Поиск по правилу, IP, порту…"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  </div>
                  <Select value={tableFilter} onValueChange={(v) => v && setTableFilter(v)}>
                    <SelectTrigger>
                      <span>{tableFilter === 'all' ? 'Все таблицы' : tableFilter}</span>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Все таблицы</SelectItem>
                      {tableOptions.map((v) => (
                        <SelectItem key={v} value={v}>
                          {v}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select value={chainFilter} onValueChange={(v) => v && setChainFilter(v)}>
                    <SelectTrigger>
                      <span>{chainFilter === 'all' ? 'Все цепочки' : chainFilter}</span>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Все цепочки</SelectItem>
                      {chainOptions.map((v) => (
                        <SelectItem key={v} value={v}>
                          {v}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select value={actionFilter} onValueChange={(v) => v && setActionFilter(v)}>
                    <SelectTrigger>
                      <span>{actionFilter === 'all' ? 'Все действия' : actionFilter}</span>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Все действия</SelectItem>
                      {actionOptions.map((v) => (
                        <SelectItem key={v} value={v}>
                          {v}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select value={ownershipFilter} onValueChange={(v) => v && setOwnershipFilter(v as OwnershipFilter)}>
                    <SelectTrigger>
                      <span>{{ all: 'Все правила', managed: 'Созданные здесь', system: 'Системные' }[ownershipFilter]}</span>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Все правила</SelectItem>
                      <SelectItem value="managed">Созданные здесь</SelectItem>
                      <SelectItem value="system">Системные</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button variant="outline" onClick={clearFilters}>
                    <IconX data-icon="inline-start" />
                    Сбросить
                  </Button>
                </div>
                {loading ? (
                  <div className="text-muted-foreground flex h-36 items-center justify-center gap-2">
                    <Spinner />
                    Загрузка…
                  </div>
                ) : filteredRules.length ? (
                  <div className="xkeen-firewall-rules-scroll border-border border-y">
                    <div className="xkeen-firewall-rules-header text-muted-foreground hidden grid-cols-[2.25rem_minmax(10rem,1fr)_minmax(7rem,auto)_minmax(14rem,1.6fr)_minmax(8.5rem,auto)_auto] items-center gap-3 border-b px-4 py-2 text-xs font-medium lg:grid">
                      <span>№</span>
                      <span>Имя / цепочка</span>
                      <span>Действие</span>
                      <span>Правило</span>
                      <span>Статистика</span>
                      <span className="text-right">Управление</span>
                    </div>
                    <div className="divide-border divide-y">
                      {filteredRules.map((r) => (
                        <div
                          key={`${r.table ?? 'ufw'}-${r.chain ?? ''}-${r.id}`}
                          id={ruleDomId(r)}
                          draggable={r.managed && data?.provider === 'iptables'}
                          onDragStart={() => setDragged(r)}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={() => {
                            if (dragged && dragged.chain === r.chain && dragged.family === r.family && dragged.id !== r.id)
                              void ruleAction(dragged, 'move', r.id)
                            setDragged(null)
                          }}
                          className={`grid grid-cols-[2.25rem_minmax(0,1fr)] items-start gap-x-3 gap-y-2 px-4 py-3 transition-all duration-500 lg:grid-cols-[2.25rem_minmax(10rem,1fr)_minmax(7rem,auto)_minmax(14rem,1.6fr)_minmax(8.5rem,auto)_auto] lg:items-center ${!r.enabled ? 'opacity-55' : ''} ${highlightedRule === ruleDomId(r) ? 'bg-sky-500/15 ring-2 ring-sky-400 ring-inset' : r.shadowed_by ? 'bg-amber-500/5' : 'hover:bg-muted/25'}`}
                        >
                          <div className="text-muted-foreground flex items-center gap-1 font-mono text-xs">
                            {r.managed && <IconGripVertical className="size-4 shrink-0 cursor-grab" />}
                            <span>{r.id}</span>
                          </div>
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium" title={r.name || (r.table ? `${r.table} / ${r.chain}` : 'UFW')}>
                              {r.name || (r.table ? `${r.table} / ${r.chain}` : 'UFW')}
                            </div>
                            <div className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs">
                              <span>{r.family.toUpperCase()}</span>
                              {r.logging && <span>· журнал</span>}
                              {!r.managed && <span>· системное</span>}
                            </div>
                            {r.shadowed_by && (
                              <button
                                type="button"
                                className="mt-1 text-xs text-amber-600 underline decoration-dotted underline-offset-2 hover:text-amber-500"
                                onClick={() => openShadowingRule(r)}
                              >
                                Перекрыто правилом №{r.shadowed_by} · открыть
                              </button>
                            )}
                          </div>
                          <div className="col-start-2 min-w-0 lg:col-start-auto">
                            <Badge
                              className="max-w-full truncate"
                              title={r.enabled ? r.action : `${r.action} · выключено`}
                              variant={r.enabled ? (r.action === 'ACCEPT' || r.action === 'ALLOW' ? 'emerald' : 'rose') : 'outline'}
                            >
                              {r.enabled ? r.action : `${r.action} · выкл.`}
                            </Badge>
                          </div>
                          <div className="col-start-2 min-w-0 lg:col-start-auto">
                            <code className="text-foreground/80 block truncate text-xs" title={r.specification}>
                              {r.specification}
                            </code>
                            {r.device_mac && (
                              <div className="text-muted-foreground mt-1 truncate text-xs" title={`MAC ${r.device_mac}`}>
                                MAC {r.device_mac}
                              </div>
                            )}
                          </div>
                          <div className="col-start-2 min-w-0 text-xs lg:col-start-auto">
                            <div className="font-medium whitespace-nowrap">
                              {formatBytes(r.bytes)} · {r.packets} пак.
                            </div>
                            <div
                              className={`mt-0.5 truncate ${r.never_used ? 'text-amber-600' : 'text-muted-foreground'}`}
                              title={r.never_used ? 'Не использовалось' : `Последнее: ${localDate(r.last_hit)}`}
                            >
                              {r.never_used ? 'Не использовалось' : `Последнее: ${localDate(r.last_hit)}`}
                            </div>
                          </div>
                          <div className="col-start-2 flex items-center justify-start gap-0.5 lg:col-start-auto lg:justify-end">
                            {data?.provider === 'iptables' && r.managed && (
                              <>
                                <Button variant="ghost" size="icon" title="Выше" disabled={busy} onClick={() => void ruleAction(r, 'up')}>
                                  <IconArrowUp />
                                </Button>
                                <Button variant="ghost" size="icon" title="Ниже" disabled={busy} onClick={() => void ruleAction(r, 'down')}>
                                  <IconArrowDown />
                                </Button>
                              </>
                            )}
                            {r.editable && (
                              <Button variant="ghost" size="icon" title="Редактировать" disabled={busy} onClick={() => startEditing(r)}>
                                <IconEdit />
                              </Button>
                            )}
                            {r.managed ? (
                              <DropdownMenu>
                                <DropdownMenuTrigger
                                  render={<Button variant="ghost" size="icon" title="Другие действия" disabled={busy} />}
                                >
                                  <IconDotsVertical />
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" className="min-w-52">
                                  {data?.provider !== 'ufw' && (
                                    <>
                                      <DropdownMenuItem onClick={() => void ruleAction(r, 'duplicate')}>
                                        <IconCopy />
                                        Копировать правило
                                      </DropdownMenuItem>
                                      <DropdownMenuItem onClick={() => void ruleAction(r, 'reset')}>
                                        <IconRotate />
                                        Сбросить счётчик
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                  {data?.provider === 'iptables' && (
                                    <DropdownMenuItem onClick={() => void ruleAction(r, r.enabled ? 'disable' : 'enable')}>
                                      {r.enabled ? <IconPlayerPause /> : <IconPlayerPlay />}
                                      {r.enabled ? 'Выключить' : 'Включить'}
                                    </DropdownMenuItem>
                                  )}
                                  <DropdownMenuItem variant="destructive" onClick={() => void deleteRule(r)}>
                                    <IconTrash />
                                    Удалить
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            ) : (
                              <span className="text-muted-foreground px-2 text-xs">{r.editable ? 'Системное' : 'Только чтение'}</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="text-muted-foreground px-4 py-10 text-center">{rules.length ? 'Ничего не найдено' : 'Правил нет'}</div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="events" className="mt-4">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <IconActivity />
                  Журнал фаервола в реальном времени
                </CardTitle>
                <CardDescription>Обновляется каждые 2 секунды. Поиск работает по IP, порту, имени устройства и правилу.</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="mb-4 grid gap-2 md:grid-cols-[1fr_14rem]">
                  <Input placeholder="IP, порт, устройство, правило…" value={logQuery} onChange={(e) => setLogQuery(e.target.value)} />
                  <Select value={logFilter} onValueChange={(v) => v && setLogFilter(v as LogFilter)}>
                    <SelectTrigger>
                      <span>
                        {
                          { all: 'Все события', allowed: 'Разрешённые', blocked: 'Заблокированные', xbox: 'Xbox', xkeen: 'XKeen' }[
                            logFilter
                          ]
                        }
                      </span>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Все события</SelectItem>
                      <SelectItem value="allowed">Разрешённые</SelectItem>
                      <SelectItem value="blocked">Заблокированные</SelectItem>
                      <SelectItem value="xbox">Xbox</SelectItem>
                      <SelectItem value="xkeen">XKeen</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  {filteredLogs.length ? (
                    filteredLogs
                      .slice()
                      .reverse()
                      .map((e, i) => (
                        <div key={`${e.line}-${i}`} className="bg-muted/50 rounded-lg border p-3 text-sm">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={e.action === 'blocked' ? 'rose' : 'emerald'}>
                              {e.action === 'blocked' ? 'заблокировано' : 'разрешено'}
                            </Badge>
                            <span>
                              {devices.find((d) => d.ip === e.source)
                                ? deviceTitle(devices.find((d) => d.ip === e.source)!)
                                : e.source || '—'}{' '}
                              → {e.destination || '—'}
                              {e.destination_port ? `:${e.destination_port}` : ''}
                            </span>
                            {e.protocol && <Badge variant="outline">{e.protocol}</Badge>}
                            <span className="ml-auto flex gap-1">
                              <Button size="sm" variant="outline" onClick={() => jumpToRule(e)}>
                                К правилу
                              </Button>
                              {e.action === 'blocked' && (
                                <Button size="sm" onClick={() => createRuleFromLog(e)}>
                                  Создать правило
                                </Button>
                              )}
                            </span>
                          </div>
                          <code className="text-muted-foreground mt-2 block text-xs break-all">{e.line}</code>
                        </div>
                      ))
                  ) : (
                    <div className="text-muted-foreground py-10 text-center">Событий пока нет. Включите журнал у нужных правил.</div>
                  )}
                </div>
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="profiles" className="mt-4 space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Снимки, импорт и экспорт</CardTitle>
                <CardDescription>Каждая версия хранит автора, дату и причину. Импорт сначала покажет сравнение.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-2 md:grid-cols-3">
                  <Input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="Автор" />
                  <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Причина изменения" />
                  <Button variant="outline" disabled={busy} onClick={() => void saveSnapshot()}>
                    <IconShieldCheck data-icon="inline-start" />
                    Сохранить снимок
                  </Button>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={() => void exportProfile()}>
                    <IconDownload data-icon="inline-start" />
                    Экспорт JSON
                  </Button>
                  <Button variant="outline" onClick={() => importRef.current?.click()}>
                    <IconUpload data-icon="inline-start" />
                    Импорт с проверкой
                  </Button>
                  <input
                    ref={importRef}
                    className="hidden"
                    type="file"
                    accept=".json"
                    onChange={(e) => {
                      const f = e.target.files?.[0]
                      if (f) void importProfile(f)
                    }}
                  />
                  {Boolean(persistence?.history.length) && (
                    <>
                      <Select value={historyName} onValueChange={(v) => v && setHistoryName(v)}>
                        <SelectTrigger className="w-80">
                          <SelectValue placeholder="Выберите версию" />
                        </SelectTrigger>
                        <SelectContent>
                          {persistence?.history.map((v) => {
                            const d = persistence.details?.find((x) => x.name === v)
                            return (
                              <SelectItem key={v} value={v}>
                                {d?.created_at || v}
                                {d?.author ? ` · ${d.author}` : ''}
                                {d?.reason ? ` · ${d.reason}` : ''}
                              </SelectItem>
                            )
                          })}
                        </SelectContent>
                      </Select>
                      <Button variant="outline" disabled={!historyName || busy} onClick={() => void restoreHistory()}>
                        <IconHistory data-icon="inline-start" />
                        Восстановить
                      </Button>
                    </>
                  )}
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Именованные профили</CardTitle>
                <CardDescription>
                  Готовые наборы «Дом», «Игры», «Диагностика» и «Строгий» можно сохранить под тем же именем или создать свой.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="mb-4 flex flex-wrap gap-2">
                  <Select value={profileName} onValueChange={(v) => v && setProfileName(v)}>
                    <SelectTrigger className="w-60">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {['Дом', 'Игры', 'Диагностика', 'Строгий'].map((v) => (
                        <SelectItem key={v} value={v}>
                          {v}
                        </SelectItem>
                      ))}
                      {profiles
                        .filter((p) => !['Дом', 'Игры', 'Диагностика', 'Строгий'].includes(p.name))
                        .map((p) => (
                          <SelectItem key={p.name} value={p.name}>
                            {p.name}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                  <Input
                    className="w-60"
                    value={profileName}
                    onChange={(e) => setProfileName(e.target.value)}
                    placeholder="Название профиля"
                  />
                  <Button onClick={() => void saveNamedProfile()} disabled={busy || !profileName.trim()}>
                    <IconDeviceFloppy data-icon="inline-start" />
                    Сохранить текущие правила
                  </Button>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  {profiles.map((p) => (
                    <div key={p.name} className="rounded-lg border p-3">
                      <div className="flex items-center gap-2">
                        <strong>{p.name}</strong>
                        <Badge variant="outline">{p.rules.length} правил</Badge>
                      </div>
                      <div className="text-muted-foreground mt-1 text-xs">
                        {localDate(p.created_at)}
                        {p.author ? ` · ${p.author}` : ''}
                        {p.reason ? ` · ${p.reason}` : ''}
                      </div>
                      <div className="mt-3 flex gap-2">
                        <Button size="sm" onClick={() => void profileAction(p.name, 'apply')}>
                          Применить
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => void profileAction(p.name, 'delete')}>
                          Удалить
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="test" className="mt-4">
            <Card>
              <CardHeader>
                <CardTitle>Проверка маршрута через фаервол</CardTitle>
                <CardDescription>
                  Заполните редактор правила и нажмите «Проверить». Здесь показано, какая команда будет выполнена и какое существующее
                  правило сработает раньше.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {preview ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap gap-2">
                      <Badge variant={preview.connectivity_ok ? 'emerald' : 'rose'}>
                        {preview.connectivity_ok ? 'панель доступна' : 'панель недоступна'}
                      </Badge>
                      {preview.matching_rule && <Badge variant="amber">сработает правило №{preview.matching_rule}</Badge>}
                      {preview.lockout_risk && <Badge variant="rose">возможна блокировка доступа</Badge>}
                    </div>
                    <code className="bg-muted block overflow-auto rounded-lg p-3 text-xs">{preview.command || preview.error}</code>
                    <Button onClick={() => setActiveTab('rules')}>Вернуться к редактору</Button>
                  </div>
                ) : (
                  <div className="text-muted-foreground py-10 text-center">
                    <IconTestPipe className="mx-auto mb-2 size-8" />
                    Проверка ещё не запускалась.
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}
