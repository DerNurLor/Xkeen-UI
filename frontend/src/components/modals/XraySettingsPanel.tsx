import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { apiCall } from '@/lib/api'
import { useAppContext } from '@/lib/store'
import {
  IconActivity,
  IconCheck,
  IconFileCode,
  IconRefresh,
  IconRestore,
  IconRoute,
  IconServer,
  IconShieldCheck,
} from '@tabler/icons-react'
import { parse as parseJsonc } from 'jsonc-parser'
import { useEffect, useMemo, useState } from 'react'

type JsonObject = Record<string, any>
type ConfigFile = { file: string; content: string }
type LogLevel = 'none' | 'error' | 'warning' | 'info' | 'debug'
type DomainStrategy = 'AsIs' | 'IPIfNonMatch' | 'IPOnDemand'
type XrayDraft = {
  logLevel: LogLevel
  accessLog: boolean
  errorLog: boolean
  dnsLog: boolean
  domainStrategy: DomainStrategy
  sniffing: boolean
  routeOnly: boolean
  stats: boolean
  observatory: boolean
  probeUrl: string
  probeInterval: string
  selector: string
}

const ACCESS_LOG = '/opt/var/log/xray/access.log'
const ERROR_LOG = '/opt/var/log/xray/error.log'
const DEFAULT_DRAFT: XrayDraft = {
  logLevel: 'warning',
  accessLog: true,
  errorLog: true,
  dnsLog: false,
  domainStrategy: 'IPIfNonMatch',
  sniffing: true,
  routeOnly: true,
  stats: false,
  observatory: false,
  probeUrl: 'https://www.gstatic.com/generate_204',
  probeInterval: '30s',
  selector: 'subscription_',
}

function parseConfig(config: ConfigFile): JsonObject | null {
  try {
    const value = parseJsonc(config.content)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function deriveDraft(configs: ConfigFile[]): XrayDraft {
  const draft = { ...DEFAULT_DRAFT }
  for (const config of configs) {
    const json = parseConfig(config)
    if (!json) continue
    if (json.log) {
      draft.logLevel = ['none', 'error', 'warning', 'info', 'debug'].includes(json.log.loglevel) ? json.log.loglevel : draft.logLevel
      draft.accessLog = Boolean(json.log.access && json.log.access !== 'none')
      draft.errorLog = Boolean(json.log.error && json.log.error !== 'none')
      draft.dnsLog = Boolean(json.log.dnsLog)
    }
    if (json.routing?.domainStrategy) draft.domainStrategy = json.routing.domainStrategy
    if (Array.isArray(json.inbounds)) {
      const sniffing = json.inbounds.map((item: JsonObject) => item?.sniffing).filter(Boolean)
      if (sniffing.length) {
        draft.sniffing = sniffing.some((item: JsonObject) => item.enabled !== false)
        draft.routeOnly = sniffing.some((item: JsonObject) => item.routeOnly === true)
      }
    }
    if (json.stats && typeof json.stats === 'object') draft.stats = true
    if (json.observatory) {
      draft.observatory = true
      draft.probeUrl = json.observatory.probeUrl || draft.probeUrl
      draft.probeInterval = json.observatory.probeInterval || draft.probeInterval
      draft.selector = Array.isArray(json.observatory.subjectSelector) ? json.observatory.subjectSelector.join(', ') : draft.selector
    }
  }
  return draft
}

function updateSection(
  files: Map<string, { original: string | null; json: JsonObject }>,
  configs: ConfigFile[],
  section: string,
  preferredFile: string,
  update: (json: JsonObject) => void
) {
  const owner = [...configs].reverse().find((config) => parseConfig(config)?.[section] !== undefined)
  const file = owner?.file ?? preferredFile
  const current = files.get(file) ?? { original: owner?.content ?? null, json: owner ? structuredClone(parseConfig(owner) ?? {}) : {} }
  update(current.json)
  files.set(file, current)
}

function ToggleRow({
  title,
  description,
  checked,
  onChange,
}: {
  title: string
  description: string
  checked: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <div className="xkeen-xray-toggle">
      <div>
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} />
    </div>
  )
}

export function XraySettingsPanel() {
  const { state, dispatch, showToast } = useAppContext()
  const [configs, setConfigs] = useState<ConfigFile[]>([])
  const [draft, setDraft] = useState<XrayDraft>(DEFAULT_DRAFT)
  const [saved, setSaved] = useState<XrayDraft>(DEFAULT_DRAFT)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [validating, setValidating] = useState(false)
  const [restartAfterSave, setRestartAfterSave] = useState(true)
  const [lastValidation, setLastValidation] = useState<'idle' | 'ok' | 'error'>('idle')

  const load = async () => {
    setLoading(true)
    try {
      const result = await apiCall<{ success: boolean; configs?: ConfigFile[]; error?: string }>('GET', 'configs?core=xray')
      if (!result.success) throw new Error(result.error || 'Не удалось прочитать конфигурацию')
      const xrayConfigs = (result.configs ?? []).filter((config) => config.file.endsWith('.json') && config.file.includes('/xray/'))
      const next = deriveDraft(xrayConfigs)
      setConfigs(xrayConfigs)
      setDraft(next)
      setSaved(next)
      setLastValidation('idle')
    } catch (reason) {
      showToast(reason instanceof Error ? reason.message : 'Настройки Xray недоступны', 'error')
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    void load()
  }, [])

  const changed = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved])
  const invalidConfigs = useMemo(() => configs.filter((config) => !parseConfig(config)).length, [configs])
  const set = <K extends keyof XrayDraft>(key: K, value: XrayDraft[K]) => setDraft((current) => ({ ...current, [key]: value }))

  const buildChanges = () => {
    const files = new Map<string, { original: string | null; json: JsonObject }>()
    updateSection(files, configs, 'log', '/opt/etc/xray/configs/00_log.json', (json) => {
      json.log = {
        ...(json.log ?? {}),
        access: draft.accessLog ? ACCESS_LOG : 'none',
        error: draft.errorLog ? ERROR_LOG : 'none',
        loglevel: draft.logLevel,
        dnsLog: draft.dnsLog,
      }
    })
    updateSection(files, configs, 'routing', '/opt/etc/xray/configs/05_routing.json', (json) => {
      json.routing = { ...(json.routing ?? {}), domainStrategy: draft.domainStrategy }
    })
    const inboundFiles = configs.filter((config) => Array.isArray(parseConfig(config)?.inbounds))
    for (const config of inboundFiles) {
      const current = files.get(config.file) ?? { original: config.content, json: structuredClone(parseConfig(config) ?? {}) }
      current.json.inbounds = current.json.inbounds.map((inbound: JsonObject) => ({
        ...inbound,
        sniffing: { ...(inbound.sniffing ?? {}), enabled: draft.sniffing, routeOnly: draft.routeOnly },
      }))
      files.set(config.file, current)
    }
    const hasStatsSection = configs.some((config) => parseConfig(config)?.stats !== undefined)
    if (draft.stats || hasStatsSection)
      updateSection(files, configs, 'stats', '/opt/etc/xray/configs/03_policy.json', (json) => {
        if (draft.stats) {
          json.stats = json.stats ?? {}
          json.policy = json.policy ?? {}
          json.policy.levels = json.policy.levels ?? {}
          json.policy.levels['0'] = { ...(json.policy.levels['0'] ?? {}), statsUserUplink: true, statsUserDownlink: true }
          json.policy.system = {
            ...(json.policy.system ?? {}),
            statsInboundUplink: true,
            statsInboundDownlink: true,
            statsOutboundUplink: true,
            statsOutboundDownlink: true,
          }
        } else {
          delete json.stats
          const level = json.policy?.levels?.['0']
          if (level) {
            delete level.statsUserUplink
            delete level.statsUserDownlink
          }
          const system = json.policy?.system
          if (system)
            for (const key of ['statsInboundUplink', 'statsInboundDownlink', 'statsOutboundUplink', 'statsOutboundDownlink'])
              delete system[key]
        }
      })
    const hasObservatorySection = configs.some((config) => parseConfig(config)?.observatory !== undefined)
    if (draft.observatory || hasObservatorySection)
      updateSection(files, configs, 'observatory', '/opt/etc/xray/configs/04_observatory.json', (json) => {
        if (draft.observatory)
          json.observatory = {
            ...(json.observatory ?? {}),
            subjectSelector: draft.selector
              .split(',')
              .map((item) => item.trim())
              .filter(Boolean),
            probeUrl: draft.probeUrl.trim(),
            probeInterval: draft.probeInterval.trim(),
            enableConcurrency: true,
          }
        else delete json.observatory
      })
    return files
  }

  const validate = async () => {
    const first = configs.find((config) => parseConfig(config))
    if (!first) {
      showToast('Нет конфигурации для проверки', 'error')
      return false
    }
    setValidating(true)
    try {
      const result = await apiCall<{ success: boolean; error?: string }>('PUT', 'configs?validate=xray', first)
      setLastValidation(result.success ? 'ok' : 'error')
      showToast(
        result.success ? 'Конфигурация Xray корректна' : result.error || 'Проверка не пройдена',
        result.success ? 'success' : 'error'
      )
      return result.success
    } catch (reason) {
      setLastValidation('error')
      showToast(reason instanceof Error ? reason.message : 'Ошибка проверки', 'error')
      return false
    } finally {
      setValidating(false)
    }
  }

  const restart = async () => {
    dispatch({ type: 'SET_SERVICE_STATUS', status: 'pending', pendingText: 'Перезапуск Xray…' })
    const result = await apiCall<{ success: boolean; error?: string }>('POST', 'control', { action: 'softRestart', core: 'xray' })
    dispatch({ type: 'SET_SERVICE_STATUS', status: result.success ? 'running' : 'stopped' })
    showToast(result.success ? 'Xray перезапущен' : result.error || 'Не удалось перезапустить Xray', result.success ? 'success' : 'error')
    return result.success
  }

  const save = async () => {
    if (!draft.probeUrl.trim() || !draft.probeInterval.trim()) {
      showToast('Заполните параметры проверки соединений', 'error')
      return
    }
    setSaving(true)
    const changes = buildChanges()
    const written: Array<[string, string | null]> = []
    try {
      for (const [file, change] of changes) {
        const content = JSON.stringify(change.json, null, 2)
        const method = change.original === null ? 'POST' : 'PUT'
        const endpoint = method === 'PUT' ? 'configs?validate=xray' : 'configs'
        const result = await apiCall<{ success: boolean; error?: string }>(method, endpoint, { file, content })
        if (!result.success) throw new Error(result.error || `Не удалось сохранить ${file}`)
        written.push([file, change.original])
      }
      if (restartAfterSave && !(await restart())) throw new Error('Настройки сохранены, но Xray не перезапустился')
      setSaved(draft)
      showToast('Настройки Xray сохранены')
      await load()
      setLastValidation('ok')
    } catch (reason) {
      for (const [file, original] of written.reverse()) {
        if (original === null) await apiCall('DELETE', 'configs', { file })
        else await apiCall('PUT', 'configs', { file, content: original })
      }
      showToast(reason instanceof Error ? reason.message : 'Изменения отменены', 'error')
    } finally {
      setSaving(false)
    }
  }

  const status = state.serviceStatus === 'running' ? 'Работает' : state.serviceStatus === 'pending' ? 'Применение…' : 'Остановлен'
  return (
    <div className="xkeen-xray-settings">
      <div className="xkeen-xray-summary">
        <Card>
          <CardHeader>
            <span className="xkeen-xray-summary-icon">
              <IconServer />
            </span>
            <CardDescription>Служба</CardDescription>
            <CardTitle>{status}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <span className="xkeen-xray-summary-icon">
              <IconFileCode />
            </span>
            <CardDescription>Файлы конфигурации</CardDescription>
            <CardTitle>{loading ? '—' : configs.length}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <span className="xkeen-xray-summary-icon">
              <IconShieldCheck />
            </span>
            <CardDescription>Проверка</CardDescription>
            <CardTitle>
              {lastValidation === 'ok'
                ? 'Пройдена'
                : lastValidation === 'error'
                  ? 'Ошибка'
                  : invalidConfigs
                    ? `${invalidConfigs} ошибок`
                    : 'Готово'}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <span className="xkeen-xray-summary-icon">
              <IconActivity />
            </span>
            <CardDescription>Статистика</CardDescription>
            <CardTitle>{draft.stats ? 'Включена' : 'Выключена'}</CardTitle>
          </CardHeader>
        </Card>
      </div>

      <div className="xkeen-xray-grid">
        <Card>
          <CardHeader>
            <CardTitle>Журналы</CardTitle>
            <CardDescription>Детализация диагностики и журнал соединений.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            <div className="xkeen-segmented" role="group" aria-label="Уровень журнала">
              {(['none', 'error', 'warning', 'info', 'debug'] as LogLevel[]).map((level) => (
                <button type="button" key={level} data-active={draft.logLevel === level} onClick={() => set('logLevel', level)}>
                  {level}
                </button>
              ))}
            </div>
            <ToggleRow
              title="Access log"
              description="Нужен для журнала соединений и определения VPN-маршрутов."
              checked={draft.accessLog}
              onChange={(value) => set('accessLog', value)}
            />
            <ToggleRow
              title="Error log"
              description="Ошибки запуска, маршрутизации и сетевых подключений."
              checked={draft.errorLog}
              onChange={(value) => set('errorLog', value)}
            />
            <ToggleRow
              title="DNS log"
              description="Добавлять DNS-запросы Xray в журнал диагностики."
              checked={draft.dnsLog}
              onChange={(value) => set('dnsLog', value)}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Маршрутизация и анализ трафика</CardTitle>
            <CardDescription>Как Xray определяет домены и сопоставляет правила.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            <label className="xkeen-xray-field">
              <span>
                <strong>Стратегия доменов</strong>
                <small>Разрешение домена в IP перед проверкой правил.</small>
              </span>
              <Select
                value={draft.domainStrategy}
                items={{ AsIs: 'AsIs', IPIfNonMatch: 'IPIfNonMatch', IPOnDemand: 'IPOnDemand' }}
                onValueChange={(value) => value && set('domainStrategy', value as DomainStrategy)}
              >
                <SelectTrigger className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="AsIs">AsIs</SelectItem>
                  <SelectItem value="IPIfNonMatch">IPIfNonMatch</SelectItem>
                  <SelectItem value="IPOnDemand">IPOnDemand</SelectItem>
                </SelectContent>
              </Select>
            </label>
            <ToggleRow
              title="Sniffing"
              description="Определять HTTP, TLS, QUIC и домены внутри соединений."
              checked={draft.sniffing}
              onChange={(value) => set('sniffing', value)}
            />
            <ToggleRow
              title="Route only"
              description="Использовать найденный домен только для маршрутизации."
              checked={draft.routeOnly}
              onChange={(value) => set('routeOnly', value)}
            />
            <ToggleRow
              title="Счётчики Xray"
              description="Включить статистику входящего и исходящего трафика."
              checked={draft.stats}
              onChange={(value) => set('stats', value)}
            />
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Проверка серверов</CardTitle>
            <CardDescription>
              Observatory отслеживает доступность выходов и помогает балансировщикам выбирать рабочий сервер.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <ToggleRow
              title="Observatory"
              description="Параллельно проверять выбранные выходы Xray."
              checked={draft.observatory}
              onChange={(value) => set('observatory', value)}
            />
            {draft.observatory && (
              <div className="xkeen-xray-observatory">
                <label>
                  URL проверки
                  <Input value={draft.probeUrl} onChange={(event) => set('probeUrl', event.target.value)} />
                </label>
                <label>
                  Интервал
                  <Input value={draft.probeInterval} onChange={(event) => set('probeInterval', event.target.value)} placeholder="30s" />
                </label>
                <label>
                  Теги выходов
                  <Input
                    value={draft.selector}
                    onChange={(event) => set('selector', event.target.value)}
                    placeholder="subscription_, vless-"
                  />
                </label>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="xkeen-xray-actions">
        <div>
          <Badge variant={changed ? 'default' : 'secondary'}>
            {changed ? 'Есть несохранённые изменения' : 'Настройки синхронизированы'}
          </Badge>
          <label>
            <Switch checked={restartAfterSave} onCheckedChange={setRestartAfterSave} />
            Перезапустить Xray после сохранения
          </label>
        </div>
        <div>
          <Button
            variant="outline"
            onClick={() => {
              setDraft(saved)
              setLastValidation('idle')
            }}
            disabled={!changed}
          >
            <IconRestore /> Отменить
          </Button>
          <Button variant="outline" onClick={() => void validate()} disabled={validating || loading}>
            <IconCheck /> {validating ? 'Проверка…' : 'Проверить'}
          </Button>
          <Button variant="outline" onClick={() => void load()} disabled={loading}>
            <IconRefresh /> Обновить
          </Button>
          <Button onClick={() => void save()} disabled={!changed || saving || invalidConfigs > 0}>
            <IconRoute /> {saving ? 'Применение…' : 'Сохранить и применить'}
          </Button>
        </div>
      </div>
    </div>
  )
}
