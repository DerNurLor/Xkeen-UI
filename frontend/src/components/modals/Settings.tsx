import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import {
  IconAlertCircle,
  IconAtom,
  IconBrandTelegram,
  IconBrush,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconCode,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTrash,
} from '@tabler/icons-react'
import { Fragment, memo, useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { apiCall } from '../../lib/api'
import { saveProxyLabelStyle, type ProxyLabelStyle } from '../../lib/proxy-label-style'
import { saveStatusBarAccentColor, saveStatusBarStyle, type StatusBarAccentColor } from '../../lib/status-bar-style'
import { useAppContext } from '../../lib/store'
import { applyEmojiFont } from '../../lib/theme'
import type {
  AppSettings,
  AutoDnsMode,
  EmojiFont,
  PingMode,
  ProxySortOrder,
  TelegramRouteMode,
  ThemeAccent,
  ThemeContrast,
  ThemeMode,
  ThemeMotion,
  ThemeRadius,
  ThemeScale,
} from '../../lib/types'
import { XraySettingsPanel } from './XraySettingsPanel'

type BooleanSettingKey = {
  [K in keyof AppSettings]: AppSettings[K] extends boolean ? K : never
}[keyof AppSettings]

type ToggleSetting = {
  id: string
  key: BooleanSettingKey
  path: string
  title: string
  description: string
}

type ToggleSettingHandler = (item: ToggleSetting, value: boolean) => void

const guiSettings: ToggleSetting[] = [
  {
    id: 'gui-routing',
    key: 'guiRouting',
    path: 'gui.routing',
    title: 'Routing',
    description: 'Визуализация правил роутинга для Xray JSON',
  },
  {
    id: 'gui-outbounds',
    key: 'guiOutbounds',
    path: 'gui.outbounds',
    title: 'Outbounds',
    description: 'Визуализация подключений для Xray JSON',
  },
  {
    id: 'gui-log',
    key: 'guiLog',
    path: 'gui.log',
    title: 'Log',
    description: 'Визуализация настроек логирования для Xray JSON',
  },
  {
    id: 'auto-apply',
    key: 'autoApply',
    path: 'gui.auto_apply',
    title: 'Автоприменение',
    description: 'Автоматически применять следующие изменения в режиме GUI:\n • Routing: изменение outboundTag\n • Log: любые изменения',
  },
]

const clashApiSettings: ToggleSetting[] = [
  {
    id: 'show-source-name',
    key: 'showSourceName',
    path: 'clash_api.show_source_name',
    title: 'Показывать имя источника',
    description: 'Отображать имя клиента Keenetic вместо IP-адреса. Требуется актуальная версия KeeneticOS',
  },
  {
    id: 'close-conns-on-apply',
    key: 'closeConnectionsOnApply',
    path: 'clash_api.close_connections_on_apply',
    title: 'Автозакрытие при применении',
    description: 'Закрывать все соединения после успешного применения конфига Mihomo',
  },
  {
    id: 'mobile-layout',
    key: 'mobileLayout',
    path: 'clash_api.mobile_layout',
    title: 'Мобильный лейаут',
    description: 'Карточный лейаут соединений на мобильных устройствах',
  },
]

const pingModeOptions: { value: PingMode; label: string }[] = [
  { value: 'single', label: 'Одинарный' },
  { value: 'double', label: 'Двойной' },
  { value: 'double_keep_alive', label: 'Двойной+KeepAlive' },
]

type SettingsTab = 'required' | 'telegram' | 'xray' | 'general' | 'gui' | 'clash-api'

const settingsSections: Array<{ value: SettingsTab; title: string; description: string; keywords: string; icon: typeof IconSettings }> = [
  {
    value: 'telegram',
    title: 'Telegram-бот',
    description: 'Команды, доступ и VPN-транспорт',
    keywords: 'telegram телеграм бот токен chat id команды vpn подписка сервер уведомления',
    icon: IconBrandTelegram,
  },
  {
    value: 'required',
    title: 'Основные',
    description: 'Доступ, расписание, журнал и проверки',
    keywords: 'пароль авторизация перезагрузка расписание ping пинг часовой пояс журнал история конфигурации',
    icon: IconSettings,
  },
  {
    value: 'xray',
    title: 'Xray',
    description: 'Журналы, маршрутизация и статистика',
    keywords: 'xray log access sniffing route observatory stats маршрутизация журнал статистика',
    icon: IconAtom,
  },
  {
    value: 'general',
    title: 'Внешний вид',
    description: 'Тема, статус-бар и внешний вид',
    keywords: 'тема цвет шрифт эмоджи редактор скрытые файлы оформление статус бар',
    icon: IconBrush,
  },
  {
    value: 'gui',
    title: 'Режим GUI',
    description: 'Визуальные редакторы Xray',
    keywords: 'routing outbounds log автоприменение xray визуальный редактор',
    icon: IconCode,
  },
  {
    value: 'clash-api',
    title: 'Mihomo',
    description: 'Соединения, прокси и проверка доступности',
    keywords: 'clash mihomo proxy прокси соединения ping сортировка недоступные источник',
    icon: IconRefresh,
  },
]

const themeOptions: { value: ThemeMode; label: string }[] = [
  { value: 'auto', label: 'Авто' },
  { value: 'light', label: 'Светлая' },
  { value: 'dark', label: 'Темная' },
]

const themeAccentOptions: { value: ThemeAccent; label: string }[] = [
  { value: 'blue', label: 'Синий' },
  { value: 'cyan', label: 'Бирюзовый' },
  { value: 'violet', label: 'Фиолетовый' },
  { value: 'emerald', label: 'Изумрудный' },
  { value: 'rose', label: 'Розовый' },
  { value: 'amber', label: 'Янтарный' },
]

const themeScaleOptions: { value: ThemeScale; label: string }[] = [
  { value: 'compact', label: 'Компактный' },
  { value: 'comfortable', label: 'Стандартный' },
  { value: 'large', label: 'Крупный' },
]

const themeRadiusOptions: { value: ThemeRadius; label: string }[] = [
  { value: 'sharp', label: 'Строгие' },
  { value: 'soft', label: 'Мягкие' },
  { value: 'round', label: 'Округлые' },
]

const themeContrastOptions: { value: ThemeContrast; label: string }[] = [
  { value: 'normal', label: 'Обычный' },
  { value: 'high', label: 'Повышенный' },
]

const themeMotionOptions: { value: ThemeMotion; label: string }[] = [
  { value: 'system', label: 'Как в системе' },
  { value: 'full', label: 'Полные' },
  { value: 'reduced', label: 'Минимальные' },
]

const emojiFontOptions: { value: EmojiFont; label: string }[] = [
  { value: 'twemoji', label: 'Twemoji' },
  { value: 'notocoloremoji', label: 'Noto Color Emoji' },
]

const statusBarStyleOptions = [
  { value: 'standard', label: 'Стандартный' },
  { value: 'accent', label: 'Акцентный' },
]

const statusBarAccentColorOptions: { value: StatusBarAccentColor; label: string }[] = [
  { value: 'blue', label: 'Синий' },
  { value: 'status', label: 'Статус сервиса' },
]

const proxyLabelStyleOptions: { value: ProxyLabelStyle; label: string }[] = [
  { value: 'plain', label: 'Текст' },
  { value: 'outlined', label: 'Капсула' },
]

const NumberStepperInput = memo(function NumberStepperInput({
  id,
  value,
  min,
  max,
  onCommit,
  className,
  inputClassName,
  ariaLabel,
  incrementLabel = 'Увеличить',
  decrementLabel = 'Уменьшить',
}: {
  id?: string
  value: number
  min: number
  max: number
  onCommit: (value: number) => void
  className?: string
  inputClassName?: string
  ariaLabel?: string
  incrementLabel?: string
  decrementLabel?: string
}) {
  const [draft, setDraft] = useState(() => String(value))
  const focusedRef = useRef(false)
  const skipCommitRef = useRef(false)

  useEffect(() => {
    if (!focusedRef.current) setDraft(String(value))
  }, [value])

  const applyValue = useCallback(
    (raw: string | number) => {
      const parsed = typeof raw === 'number' ? raw : Number.parseInt(raw, 10)
      if (!Number.isFinite(parsed)) {
        setDraft(String(value))
        return
      }
      const next = Math.max(min, Math.min(max, Math.trunc(parsed)))
      setDraft(String(next))
      if (next !== value) onCommit(next)
    },
    [max, min, onCommit, value]
  )

  const step = useCallback(
    (delta: number) => {
      const parsed = Number.parseInt(draft, 10)
      applyValue((Number.isNaN(parsed) ? value : parsed) + delta)
    },
    [applyValue, draft, value]
  )

  return (
    <InputGroup className={className}>
      <InputGroupInput
        id={id}
        inputMode="numeric"
        className={inputClassName}
        value={draft}
        aria-label={ariaLabel}
        onFocus={() => {
          focusedRef.current = true
        }}
        onChange={(e) => setDraft(e.target.value.replace(/[^\d]/g, ''))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur()
          } else if (e.key === 'Escape') {
            skipCommitRef.current = true
            focusedRef.current = false
            setDraft(String(value))
            e.currentTarget.blur()
          }
        }}
        onBlur={() => {
          focusedRef.current = false
          if (skipCommitRef.current) {
            skipCommitRef.current = false
            return
          }
          applyValue(draft)
        }}
      />
      <InputGroupAddon align="inline-end" className="flex flex-col gap-0">
        <InputGroupButton
          aria-label={incrementLabel}
          className="text-muted-foreground hover:text-foreground h-[calc(50%-0.5px)]! min-h-0! px-1 text-[9px]"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => step(1)}
        >
          <IconChevronUp />
        </InputGroupButton>
        <InputGroupButton
          aria-label={decrementLabel}
          className="text-muted-foreground hover:text-foreground h-[calc(50%-0.5px)]! min-h-0! px-1 text-[9px]"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => step(-1)}
        >
          <IconChevronDown />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
})

const ConfigHistorySnapshotsField = memo(function ConfigHistorySnapshotsField({
  value,
  onSave,
}: {
  value: number
  onSave: (value: number) => Promise<boolean>
}) {
  const commit = useCallback((next: number) => void onSave(next), [onSave])

  return (
    <Field orientation="horizontal" className="px-0 py-3">
      <FieldContent>
        <FieldLabel htmlFor="config-history-max-snapshots">Лимит снапшотов</FieldLabel>
        <FieldDescription className="text-[13px]">
          Лимит снапшотов для каждого файла в истории изменений (1–100)
          <br />0 — отключает функционал записи
        </FieldDescription>
      </FieldContent>
      <NumberStepperInput
        id="config-history-max-snapshots"
        value={value}
        min={0}
        max={100}
        onCommit={commit}
        className="w-17 shrink-0"
        inputClassName="px-2"
        ariaLabel="Количество снимков журнала изменений"
        incrementLabel="Увеличить количество снимков"
        decrementLabel="Уменьшить количество снимков"
      />
    </Field>
  )
})

const SwitchSettingField = memo(function SwitchSettingField({
  item,
  checked,
  onToggleSetting,
}: {
  item: ToggleSetting
  checked: boolean
  onToggleSetting: ToggleSettingHandler
}) {
  const onToggle = useCallback((value: boolean) => onToggleSetting(item, value), [item, onToggleSetting])

  return (
    <Field orientation="horizontal" className="px-0 py-3">
      <FieldContent>
        <FieldLabel htmlFor={item.id}>{item.title}</FieldLabel>
        <FieldDescription className="text-[13px] whitespace-pre-line">{item.description}</FieldDescription>
      </FieldContent>
      <Switch id={item.id} checked={checked} onCheckedChange={onToggle} aria-label={item.title} />
    </Field>
  )
})

const HiddenFileRow = memo(function HiddenFileRow({
  file,
  index,
  onRemove,
}: {
  file: string
  index: number
  onRemove: (index: number) => Promise<void>
}) {
  const onRemoveClick = useCallback(() => void onRemove(index), [index, onRemove])

  return (
    <InputGroup>
      <InputGroupInput readOnly value={file} />
      <InputGroupAddon align="inline-end">
        <InputGroupButton size="icon-xs" variant="destructive" onClick={onRemoveClick} aria-label={`Показать файл ${file}`}>
          <IconTrash className="size-3.5" />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
})

const HiddenFilesField = memo(function HiddenFilesField({
  hiddenFiles,
  onRemoveFile,
}: {
  hiddenFiles: string[]
  onRemoveFile: (index: number) => Promise<void>
}) {
  return (
    <Field className="gap-2 py-3">
      <FieldContent>
        <FieldLabel>Скрытые файлы</FieldLabel>
        <FieldDescription className="text-[13px] text-wrap!">Файлы, скрытые из панели вкладок редактора</FieldDescription>
      </FieldContent>

      {hiddenFiles.length === 0 ? (
        <FieldDescription className="py-1 text-[13px]">Нет скрытых файлов</FieldDescription>
      ) : (
        <div className="flex flex-col gap-2">
          {hiddenFiles.map((file, index) => (
            <HiddenFileRow key={file + index} file={file} index={index} onRemove={onRemoveFile} />
          ))}
        </div>
      )}
    </Field>
  )
})

const ConfigPathsField = memo(function ConfigPathsField({
  xray,
  mihomo,
  onSave,
}: {
  xray: string[]
  mihomo: string[]
  onSave: (xray: string[], mihomo: string[]) => Promise<boolean>
}) {
  const [xrayDraft, setXrayDraft] = useState(xray.join('\n'))
  const [mihomoDraft, setMihomoDraft] = useState(mihomo.join('\n'))
  const [saving, setSaving] = useState(false)
  useEffect(() => setXrayDraft(xray.join('\n')), [xray])
  useEffect(() => setMihomoDraft(mihomo.join('\n')), [mihomo])
  const normalize = (value: string) => [
    ...new Set(
      value
        .split('\n')
        .map((item) => item.trim())
        .filter(Boolean)
    ),
  ]
  const save = async () => {
    setSaving(true)
    await onSave(normalize(xrayDraft), normalize(mihomoDraft))
    setSaving(false)
  }
  return (
    <Field className="gap-3 py-3">
      <FieldContent>
        <FieldLabel>Подключаемые конфигурации</FieldLabel>
        <FieldDescription className="text-[13px]">Абсолютные пути к дополнительным файлам, по одному в строке.</FieldDescription>
      </FieldContent>
      <div className="grid gap-3 lg:grid-cols-2">
        <label className="grid gap-1.5 text-xs font-medium">
          Xray
          <Textarea
            className="min-h-24 font-mono text-xs"
            value={xrayDraft}
            onChange={(event) => setXrayDraft(event.target.value)}
            placeholder="/opt/etc/xray/configs/custom.json"
          />
        </label>
        <label className="grid gap-1.5 text-xs font-medium">
          Mihomo
          <Textarea
            className="min-h-24 font-mono text-xs"
            value={mihomoDraft}
            onChange={(event) => setMihomoDraft(event.target.value)}
            placeholder="/opt/etc/mihomo/rules/custom.yaml"
          />
        </label>
      </div>
      <Button type="button" size="sm" className="self-start" onClick={() => void save()} disabled={saving}>
        {saving ? 'Сохранение…' : 'Сохранить пути'}
      </Button>
    </Field>
  )
})

const PING_URL_PRESETS = [
  'cp.cloudflare.com/generate_204',
  'www.gstatic.com/generate_204',
  'www.google.com/generate_204',
  'www.youtube.com/generate_204',
  'redirector.googlevideo.com/generate_204',
  'connectivitycheck.gstatic.com/generate_204',
] as const

const PING_URL_CUSTOM = '__custom__'

function parsePingUrl(raw: string): { protocol: string; host: string; custom: boolean } {
  const match = raw.match(/^(https?):\/\/(.+)$/i)
  const protocol = match?.[1]?.toLowerCase() ?? 'https'
  const host = match?.[2] ?? raw
  return { protocol, host, custom: !(PING_URL_PRESETS as readonly string[]).includes(host) }
}

const PingTestSettingsField = memo(function PingTestSettingsField({
  pingUrl,
  pingTimeout,
  onSave,
  showToast,
  label = 'URL',
  urlDescription = 'Адрес для ручного теста подключений Xray и Mihomo',
  timeoutDescription = 'Порог времени теста, после которого подключение считается мертвым',
}: {
  pingUrl: string
  pingTimeout: number
  onSave: (url: string, timeout: number) => Promise<boolean>
  showToast: (msg: string, type?: 'success' | 'error') => void
  label?: string
  urlDescription?: string
  timeoutDescription?: string
}) {
  const [initial] = useState(() => parsePingUrl(pingUrl))
  const [protocol, setProtocol] = useState(initial.protocol)
  const [host, setHost] = useState(initial.host)
  const [custom, setCustom] = useState(initial.custom)
  const [timeout, setTimeout] = useState(String(pingTimeout))

  const save = useCallback(async () => {
    const tHost = host.trim()
    const tTimeout = Number(timeout)
    if (!tHost) return showToast('URL пинг-теста пустой', 'error')
    if (!(Number.isInteger(tTimeout) && tTimeout > 0)) return showToast('Таймаут должен быть целым числом больше 0', 'error')
    const tUrl = `${protocol}://${tHost}`
    if (tUrl === pingUrl && tTimeout === pingTimeout) return
    const ok = await onSave(tUrl, tTimeout)
    if (ok) {
      setHost(tHost)
      setTimeout(String(tTimeout))
    }
  }, [onSave, pingUrl, pingTimeout, showToast, timeout, host, protocol])

  const saveHost = useCallback(
    async (newHost: string, newProtocol: string) => {
      const tHost = newHost.trim()
      const tTimeout = Number(timeout)
      if (!tHost) return showToast('URL пинг-теста пустой', 'error')
      if (!(Number.isInteger(tTimeout) && tTimeout > 0)) return showToast('Таймаут должен быть целым числом больше 0', 'error')
      const tUrl = `${newProtocol}://${tHost}`
      if (tUrl === pingUrl && tTimeout === pingTimeout) return
      const ok = await onSave(tUrl, tTimeout)
      if (ok) {
        setHost(tHost)
        setProtocol(newProtocol)
        setTimeout(String(tTimeout))
      }
    },
    [onSave, pingUrl, pingTimeout, showToast, timeout]
  )

  const hostSelectValue = custom ? PING_URL_CUSTOM : host

  return (
    <FieldGroup className="gap-0!">
      <Field className="px-0 py-3">
        <FieldContent>
          <FieldLabel>{label}</FieldLabel>
          <FieldDescription className="text-[13px]">{urlDescription}</FieldDescription>
        </FieldContent>
        <div className="flex items-center gap-2">
          <Select
            value={protocol}
            items={{ http: 'http', https: 'https' }}
            onValueChange={(value) => {
              setProtocol(value)
              void saveHost(host, value)
            }}
          >
            <SelectTrigger className="w-24" aria-label="Протокол">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="http">http</SelectItem>
                <SelectItem value="https">https</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>

          <Select
            value={hostSelectValue}
            items={{
              ...Object.fromEntries(PING_URL_PRESETS.map((p) => [p, p])),
              [PING_URL_CUSTOM]: 'Свой URL...',
            }}
            onValueChange={(value) => {
              if (value === PING_URL_CUSTOM) {
                setCustom(true)
              } else {
                setHost(value)
                setCustom(false)
                void saveHost(value, protocol)
              }
            }}
          >
            <SelectTrigger className="min-w-0 flex-1" aria-label="Хост">
              {custom ? <span className="text-muted-foreground">Свой URL...</span> : <SelectValue />}
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {PING_URL_PRESETS.map((item) => (
                  <SelectItem key={item} value={item}>
                    {item}
                  </SelectItem>
                ))}
                <SelectItem value={PING_URL_CUSTOM} className="text-muted-foreground">
                  Свой URL...
                </SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        {custom && (
          <InputGroup>
            <InputGroupAddon align="inline-start">{protocol}://</InputGroupAddon>
            <InputGroupInput
              value={host}
              onChange={(e) => setHost(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void save()}
              onBlur={() => void save()}
              placeholder="www.example.com/generate_204"
              aria-label="Свой URL пинга"
              className="pl-0!"
            />
          </InputGroup>
        )}
      </Field>

      <Separator className="my-0" />

      <Field className="px-0 py-3">
        <FieldContent>
          <FieldLabel htmlFor="ping-test-timeout">Таймаут</FieldLabel>
          <FieldDescription className="text-[13px]">{timeoutDescription}</FieldDescription>
        </FieldContent>
        <InputGroup className="max-w-40">
          <InputGroupInput
            id="ping-test-timeout"
            type="number"
            min={1}
            step={100}
            inputMode="numeric"
            className="[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            value={timeout}
            onChange={(e) => setTimeout(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void save()}
            onBlur={() => void save()}
            placeholder="5000"
          />
          <InputGroupAddon align="inline-end" className="text-muted-foreground px-2 text-xs">
            мс
          </InputGroupAddon>
        </InputGroup>
      </Field>
    </FieldGroup>
  )
})

function AuthSettingsField({
  authEnabled,
  onToggle,
  showToast,
}: {
  authEnabled: boolean
  onToggle: (value: boolean) => Promise<void>
  showToast: (msg: string, type?: 'success' | 'error') => void
}) {
  const [hasPassword, setHasPassword] = useState<boolean | null>(null)
  const [activeSessions, setActiveSessions] = useState(0)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    fetch('/api/auth/login')
      .then((response) => response.json())
      .then((data) => {
        if (active) {
          setHasPassword(Boolean(data.has_password))
          setActiveSessions(Number(data.active_sessions) || 0)
        }
      })
      .catch(() => {
        if (active) setHasPassword(false)
      })
    return () => {
      active = false
    }
  }, [])

  const logoutAll = useCallback(async () => {
    try {
      const response = await fetch('/api/auth/logout-all', { method: 'POST' })
      const data = await response.json()
      if (!data.success) {
        showToast(data.error ?? 'Не удалось завершить сеансы', 'error')
        return
      }
      window.location.reload()
    } catch {
      showToast('Ошибка соединения', 'error')
    }
  }, [showToast])

  const toggle = useCallback(
    async (value: boolean) => {
      if (value && !hasPassword) {
        showToast('Сначала установите пароль', 'error')
        return
      }
      await onToggle(value)
    },
    [hasPassword, onToggle, showToast]
  )

  const savePassword = useCallback(
    async (event: FormEvent) => {
      event.preventDefault()
      if (newPassword.length < 5) {
        showToast('Пароль должен содержать не менее 5 символов', 'error')
        return
      }
      if (newPassword !== confirmation) {
        showToast('Пароли не совпадают', 'error')
        return
      }
      setSaving(true)
      try {
        const response = await fetch(hasPassword ? '/api/auth/password' : '/api/auth/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            hasPassword ? { current_password: currentPassword, new_password: newPassword } : { password: newPassword, remember: false }
          ),
        })
        const data = await response.json()
        if (!data.success) {
          showToast(data.error ?? 'Не удалось сохранить пароль', 'error')
          return
        }
        const wasMissing = !hasPassword
        setHasPassword(true)
        setCurrentPassword('')
        setNewPassword('')
        setConfirmation('')
        if (wasMissing && !authEnabled) await onToggle(true)
        showToast(wasMissing ? 'Пароль установлен, авторизация включена' : 'Пароль изменён')
      } catch {
        showToast('Ошибка соединения', 'error')
      } finally {
        setSaving(false)
      }
    },
    [authEnabled, confirmation, currentPassword, hasPassword, newPassword, onToggle, showToast]
  )

  const confirmationInvalid = confirmation.length > 0 && confirmation !== newPassword
  const canSave =
    hasPassword !== null && newPassword.length >= 5 && newPassword === confirmation && (!hasPassword || currentPassword.length > 0)

  return (
    <FieldGroup className="gap-0!">
      <Field orientation="horizontal" className="px-0 py-3">
        <FieldContent>
          <FieldLabel>Авторизация</FieldLabel>
          <FieldDescription className="text-[13px]">Защита панели с помощью пароля при входе</FieldDescription>
        </FieldContent>
        <Switch
          checked={authEnabled}
          disabled={hasPassword === null}
          onCheckedChange={(value) => void toggle(value)}
          aria-label="Авторизация"
        />
      </Field>

      <Separator className="my-0" />
      {hasPassword && (
        <div className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div>
            <p className="text-sm font-medium">Активные сеансы</p>
            <p className="text-muted-foreground text-[13px]">
              {activeSessions === 1 ? '1 устройство авторизовано' : `${activeSessions} устройств авторизовано`}
            </p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => void logoutAll()} disabled={activeSessions === 0}>
            Завершить все сеансы
          </Button>
        </div>
      )}

      <Separator className="my-0" />
      <form onSubmit={(event) => void savePassword(event)} className="space-y-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-sm font-medium">{hasPassword ? 'Сменить пароль' : 'Установить пароль'}</p>
            <p className="text-muted-foreground text-[13px]">
              {hasPassword ? 'После смены остальные активные сеансы будут завершены' : 'Без пароля включить авторизацию нельзя'}
            </p>
          </div>
          <span className={hasPassword ? 'text-xs text-emerald-400' : 'text-xs text-amber-400'}>
            {hasPassword === null ? 'Проверка…' : hasPassword ? 'Пароль установлен' : 'Пароль не установлен'}
          </span>
        </div>

        <div className="grid gap-3 md:grid-cols-3">
          {hasPassword && (
            <Field>
              <FieldLabel htmlFor="auth-current-password">Текущий пароль</FieldLabel>
              <InputGroup>
                <InputGroupInput
                  id="auth-current-password"
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  placeholder="Введите текущий пароль"
                />
              </InputGroup>
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="auth-new-password">Новый пароль</FieldLabel>
            <InputGroup>
              <InputGroupInput
                id="auth-new-password"
                type="password"
                minLength={5}
                maxLength={128}
                autoComplete="new-password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                placeholder="Не менее 5 символов"
              />
            </InputGroup>
          </Field>
          <Field data-invalid={confirmationInvalid || undefined}>
            <FieldLabel htmlFor="auth-confirm-password">Повторите пароль</FieldLabel>
            <InputGroup>
              <InputGroupInput
                id="auth-confirm-password"
                type="password"
                minLength={5}
                maxLength={128}
                autoComplete="new-password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                placeholder="Повторите новый пароль"
                aria-invalid={confirmationInvalid || undefined}
              />
            </InputGroup>
            {confirmationInvalid && <FieldError>Пароли не совпадают</FieldError>}
          </Field>
        </div>

        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={!canSave || saving}>
            {saving ? 'Сохранение…' : hasPassword ? 'Сменить пароль' : 'Установить и включить'}
          </Button>
        </div>
      </form>
    </FieldGroup>
  )
}

type RebootScheduleStatus = {
  available: boolean
  next_run_display?: string | null
  last_run_at?: string | null
  last_error?: string | null
}

const rebootWeekdays = [
  { value: 1, label: 'Пн' },
  { value: 2, label: 'Вт' },
  { value: 3, label: 'Ср' },
  { value: 4, label: 'Чт' },
  { value: 5, label: 'Пт' },
  { value: 6, label: 'Сб' },
  { value: 7, label: 'Вс' },
]

function RebootScheduleField({
  enabled,
  time,
  weekdays,
  timezone,
  onSave,
  showToast,
}: {
  enabled: boolean
  time: string
  weekdays: number[]
  timezone: number
  onSave: (value: { enabled: boolean; time: string; weekdays: number[] }) => Promise<boolean>
  showToast: (msg: string, type?: 'success' | 'error') => void
}) {
  const [draftEnabled, setDraftEnabled] = useState(enabled)
  const [draftTime, setDraftTime] = useState(time)
  const [draftWeekdays, setDraftWeekdays] = useState(weekdays)
  const [status, setStatus] = useState<RebootScheduleStatus | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => setDraftEnabled(enabled), [enabled])
  useEffect(() => setDraftTime(time), [time])
  useEffect(() => setDraftWeekdays(weekdays), [weekdays])

  const refreshStatus = useCallback(async () => {
    try {
      const result = await apiCall<RebootScheduleStatus & { success: boolean }>('GET', 'system/reboot-schedule')
      if (result.success) setStatus(result)
    } catch {
      setStatus(null)
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  const toggleDay = useCallback((day: number) => {
    setDraftWeekdays((current) =>
      current.includes(day) ? current.filter((value) => value !== day) : [...current, day].sort((a, b) => a - b)
    )
  }, [])

  const save = useCallback(async () => {
    if (draftEnabled && draftWeekdays.length === 0) {
      showToast('Выберите хотя бы один день', 'error')
      return
    }
    setSaving(true)
    const ok = await onSave({ enabled: draftEnabled, time: draftTime, weekdays: draftWeekdays })
    setSaving(false)
    if (ok) {
      showToast(draftEnabled ? 'Расписание перезагрузки сохранено' : 'Плановая перезагрузка отключена')
      await refreshStatus()
    }
  }, [draftEnabled, draftTime, draftWeekdays, onSave, refreshStatus, showToast])

  const changed =
    draftEnabled !== enabled ||
    draftTime !== time ||
    draftWeekdays.length !== weekdays.length ||
    draftWeekdays.some((day) => !weekdays.includes(day))

  return (
    <div className="space-y-4 py-3">
      <Field orientation="horizontal" className="px-0 py-0">
        <FieldContent>
          <FieldLabel>Перезагрузка роутера</FieldLabel>
          <FieldDescription className="text-[13px]">
            Роутер перезагрузится через встроенный NDM в выбранные дни по часовому поясу UTC{timezone >= 0 ? '+' : ''}
            {timezone}.
          </FieldDescription>
        </FieldContent>
        <Switch checked={draftEnabled} onCheckedChange={setDraftEnabled} aria-label="Плановая перезагрузка роутера" />
      </Field>

      <div className="grid gap-4 sm:grid-cols-[9rem_1fr]">
        <Field>
          <FieldLabel htmlFor="reboot-schedule-time">Время</FieldLabel>
          <InputGroup>
            <InputGroupInput
              id="reboot-schedule-time"
              type="time"
              value={draftTime}
              onChange={(event) => setDraftTime(event.target.value)}
              required
            />
          </InputGroup>
        </Field>
        <Field>
          <FieldLabel>Дни недели</FieldLabel>
          <div className="grid grid-cols-7 gap-1.5" role="group" aria-label="Дни плановой перезагрузки">
            {rebootWeekdays.map((day) => {
              const selected = draftWeekdays.includes(day.value)
              return (
                <Button
                  key={day.value}
                  type="button"
                  size="sm"
                  variant={selected ? 'default' : 'outline'}
                  className="min-w-0 px-1"
                  aria-pressed={selected}
                  onClick={() => toggleDay(day.value)}
                >
                  {day.label}
                </Button>
              )
            })}
          </div>
        </Field>
      </div>

      {status?.last_error && (
        <Alert variant="destructive">
          <IconAlertCircle />
          <AlertDescription>{status.last_error}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted-foreground text-xs">
          {!status
            ? 'Проверка состояния…'
            : !status.available
              ? 'NDM недоступен'
              : draftEnabled && status.next_run_display
                ? `Следующая перезагрузка: ${status.next_run_display}`
                : 'Плановая перезагрузка отключена'}
        </p>
        <Button type="button" size="sm" onClick={() => void save()} disabled={!changed || saving || !draftTime}>
          {saving ? 'Сохранение…' : 'Сохранить расписание'}
        </Button>
      </div>
    </div>
  )
}

function AppearancePreview({
  settings,
  onTheme,
  onAccent,
  onStatusStyle,
}: {
  settings: AppSettings
  onTheme: (value: string) => void
  onAccent: (value: string) => void
  onStatusStyle: (value: string) => void
}) {
  return (
    <div className="xkeen-appearance-studio">
      <div className="xkeen-appearance-controls">
        <div>
          <strong>Быстрый выбор темы</strong>
          <p>Изменения сразу видны во всей панели.</p>
        </div>
        <div className="xkeen-segmented">
          {themeOptions.map((option) => (
            <button type="button" key={option.value} data-active={settings.theme === option.value} onClick={() => onTheme(option.value)}>
              {option.label}
            </button>
          ))}
        </div>
        <div className="xkeen-theme-swatches" aria-label="Акцентный цвет">
          {themeAccentOptions.map((option) => (
            <button
              type="button"
              key={option.value}
              data-accent={option.value}
              data-active={settings.themeAccent === option.value}
              onClick={() => onAccent(option.value)}
              aria-label={option.label}
              title={option.label}
            />
          ))}
        </div>
        <div className="xkeen-segmented">
          {statusBarStyleOptions.map((option) => (
            <button
              type="button"
              key={option.value}
              data-active={settings.statusBarStyle === option.value}
              onClick={() => onStatusStyle(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      <div
        className="xkeen-appearance-preview"
        data-theme={settings.theme}
        data-accent={settings.themeAccent}
        data-radius={settings.themeRadius}
        data-status={settings.statusBarStyle}
      >
        <div className="xkeen-appearance-preview-bar">
          <i />
          <span>XKeen</span>
          <b>Сервис запущен</b>
        </div>
        <div className="xkeen-appearance-preview-body">
          <span />
          <div>
            <i />
            <i />
            <i />
          </div>
        </div>
      </div>
    </div>
  )
}

type TelegramCatalogSubscription = { id: string; name: string; enabled: boolean; nodeCount: number }
type TelegramCatalogServer = { subscriptionId: string; subscriptionName: string; serverTag: string; serverName: string }
type TelegramBotStatus = {
  running: boolean
  botUsername: string
  transport: string
  lastUpdateAt?: number | null
  lastError?: string | null
  rejectedMessages: number
}

function TelegramBotSettingsPanel({
  settings,
  onSave,
}: {
  settings: AppSettings
  onSave: (value: {
    enabled: boolean
    token?: string
    allowed_chat_ids: number[]
    panel_url: string
    route_mode: TelegramRouteMode
    subscription_id: string
    server_tag: string
    notify_service_events: boolean
  }) => Promise<boolean>
}) {
  const { showToast } = useAppContext()
  const [enabled, setEnabled] = useState(settings.telegramBotEnabled)
  const [token, setToken] = useState('')
  const [chatIds, setChatIds] = useState(settings.telegramBotAllowedChatIds.join(', '))
  const [panelUrl, setPanelUrl] = useState(settings.telegramBotPanelUrl)
  const [routeMode, setRouteMode] = useState<TelegramRouteMode>(settings.telegramBotRouteMode)
  const [subscriptionId, setSubscriptionId] = useState(settings.telegramBotSubscriptionId)
  const [serverTag, setServerTag] = useState(settings.telegramBotServerTag)
  const [notifyServiceEvents, setNotifyServiceEvents] = useState(settings.telegramBotNotifyServiceEvents)
  const [subscriptions, setSubscriptions] = useState<TelegramCatalogSubscription[]>([])
  const [servers, setServers] = useState<TelegramCatalogServer[]>([])
  const [status, setStatus] = useState<TelegramBotStatus | null>(null)
  const [busy, setBusy] = useState<'save' | 'test' | ''>('')

  const loadStatus = useCallback(async () => {
    if (document.hidden) return
    try {
      const result = await apiCall<any>('GET', 'telegram-bot/status')
      if (!result.success) return
      setStatus(result.runtime ?? null)
      setSubscriptions(Array.isArray(result.catalog?.subscriptions) ? result.catalog.subscriptions : [])
      setServers(Array.isArray(result.catalog?.servers) ? result.catalog.servers : [])
    } catch {
      setStatus(null)
    }
  }, [])

  useEffect(() => {
    void loadStatus()
    const timer = window.setInterval(() => void loadStatus(), 5000)
    return () => window.clearInterval(timer)
  }, [loadStatus])

  const parseChatIds = useCallback(() => {
    const values = chatIds
      .split(/[\s,;]+/)
      .map((value) => value.trim())
      .filter(Boolean)
    const parsed = values.map(Number)
    if (parsed.some((value) => !Number.isSafeInteger(value))) return null
    return [...new Set(parsed)]
  }, [chatIds])

  const payload = useCallback(() => {
    const allowed_chat_ids = parseChatIds()
    if (!allowed_chat_ids) return null
    return {
      enabled,
      ...(token.trim() && { token: token.trim() }),
      allowed_chat_ids,
      panel_url: panelUrl.trim(),
      route_mode: routeMode,
      subscription_id: routeMode === 'subscription' ? subscriptionId : '',
      server_tag: routeMode === 'server' ? serverTag : '',
      notify_service_events: notifyServiceEvents,
    }
  }, [enabled, notifyServiceEvents, panelUrl, parseChatIds, routeMode, serverTag, subscriptionId, token])

  const save = useCallback(async () => {
    const value = payload()
    if (!value) {
      showToast('Chat ID должен быть целым числом', 'error')
      return
    }
    if (enabled && !settings.telegramBotTokenConfigured && !token.trim()) {
      showToast('Укажите токен Telegram-бота', 'error')
      return
    }
    setBusy('save')
    const ok = await onSave(value)
    setBusy('')
    if (ok) {
      setToken('')
      showToast('Настройки Telegram-бота сохранены')
      window.setTimeout(() => void loadStatus(), 700)
    }
  }, [enabled, loadStatus, onSave, payload, settings.telegramBotTokenConfigured, showToast, token])

  const test = useCallback(async () => {
    const value = payload()
    if (!value) {
      showToast('Проверьте Chat ID', 'error')
      return
    }
    setBusy('test')
    try {
      const result = await apiCall<any>('POST', 'telegram-bot/test', {
        token: token.trim(),
        routeMode,
        subscriptionId: value.subscription_id,
        serverTag: value.server_tag,
        chatId: value.allowed_chat_ids[0] ?? null,
      })
      if (!result.success) showToast(result.error ?? 'Проверка не выполнена', 'error')
      else showToast(`Бот @${result.username} доступен · ${result.transport}`)
    } catch (error: any) {
      showToast(error.message, 'error')
    } finally {
      setBusy('')
    }
  }, [payload, routeMode, serverTag, showToast, subscriptionId, token])

  const subscriptionOptions = Object.fromEntries(subscriptions.map((item) => [item.id, `${item.name} · ${item.nodeCount} серверов`]))
  const serverOptions = Object.fromEntries(servers.map((item) => [item.serverTag, `${item.subscriptionName} / ${item.serverName}`]))
  const commandGroups = [
    { title: 'Мониторинг', commands: ['/status', '/system', '/connections', '/devices', '/logs'] },
    { title: 'Xray', commands: ['/subscriptions', '/servers', '/routes', '/refresh'] },
    { title: 'Управление', commands: ['/service', '/core', '/firewall', '/plugins', '/reboot'] },
    { title: 'Панель', commands: ['/configs', '/backups', '/schedule', '/panel', '/whoami', '/help'] },
  ]

  return (
    <div className="xkeen-telegram-settings">
      <section className="xkeen-telegram-hero">
        <span className="xkeen-telegram-hero-icon">
          <IconBrandTelegram />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2>Telegram-бот XKeen</h2>
            <Badge variant={status?.running ? 'default' : 'secondary'}>
              {status?.running ? 'Подключён' : enabled ? 'Ожидание' : 'Выключен'}
            </Badge>
          </div>
          <p>
            {status?.running
              ? `@${status.botUsername} · ${status.transport}`
              : status?.lastError || 'Управление роутером и просмотр состояния без открытия панели.'}
          </p>
        </div>
        <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="Включить Telegram-бота" />
      </section>

      {status?.lastError && (
        <Alert variant="destructive">
          <IconAlertCircle />
          <AlertDescription>{status.lastError}</AlertDescription>
        </Alert>
      )}

      <FieldGroup className="xkeen-telegram-form">
        <div className="xkeen-telegram-grid">
          <Field>
            <FieldLabel htmlFor="telegram-token">Токен бота</FieldLabel>
            <InputGroup>
              <InputGroupInput
                id="telegram-token"
                type="password"
                autoComplete="off"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder={settings.telegramBotTokenConfigured ? settings.telegramBotTokenHint || 'Токен сохранён' : '123456789:AA…'}
              />
            </InputGroup>
            <FieldDescription>
              {settings.telegramBotTokenConfigured
                ? 'Токен сохранён и никогда не возвращается браузеру. Введите новый только для замены.'
                : 'Создайте бота через @BotFather и вставьте полученный токен.'}
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="telegram-chat-ids">Разрешённые Chat ID</FieldLabel>
            <InputGroup>
              <InputGroupInput
                id="telegram-chat-ids"
                value={chatIds}
                onChange={(event) => setChatIds(event.target.value)}
                placeholder="123456789, -1001234567890"
              />
            </InputGroup>
            <FieldDescription>
              Личные чаты и группы через запятую. Можно сначала сохранить пустым: бот будет отвечать только на /whoami, чтобы вы узнали свой
              ID.
            </FieldDescription>
          </Field>
        </div>

        <Field>
          <FieldLabel htmlFor="telegram-panel-url">Адрес веб-панели</FieldLabel>
          <InputGroup>
            <InputGroupInput
              id="telegram-panel-url"
              inputMode="url"
              value={panelUrl}
              onChange={(event) => setPanelUrl(event.target.value)}
              placeholder="https://192.168.1.1:8080"
            />
          </InputGroup>
          <FieldDescription>Используется командой /panel. Укажите адрес, доступный с вашего устройства.</FieldDescription>
        </Field>

        <Separator />
        <div className="xkeen-telegram-route-head">
          <div>
            <strong>Как бот подключается к Telegram</strong>
            <p>Можно использовать прямой выход, конкретный сервер или всю подписку с автоматическим выбором leastPing.</p>
          </div>
          <Badge variant="outline">{routeMode === 'direct' ? 'DIRECT' : 'VPN'}</Badge>
        </div>
        <div className="xkeen-telegram-grid">
          <Field>
            <FieldLabel htmlFor="telegram-route-mode">Транспорт</FieldLabel>
            <Select
              value={routeMode}
              items={{ direct: 'Напрямую', subscription: 'Через подписку', server: 'Через сервер' }}
              onValueChange={(value) => setRouteMode(value as TelegramRouteMode)}
            >
              <SelectTrigger id="telegram-route-mode">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="direct">Напрямую</SelectItem>
                  <SelectItem value="subscription">Через подписку · leastPing</SelectItem>
                  <SelectItem value="server">Через конкретный сервер</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          {routeMode === 'subscription' && (
            <Field data-invalid={!subscriptionId || undefined}>
              <FieldLabel htmlFor="telegram-subscription">Подписка</FieldLabel>
              <Select value={subscriptionId} items={subscriptionOptions} onValueChange={(value) => setSubscriptionId(value ?? '')}>
                <SelectTrigger id="telegram-subscription" aria-invalid={!subscriptionId || undefined}>
                  <SelectValue placeholder="Выберите подписку" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {subscriptions
                      .filter((item) => item.enabled)
                      .map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {item.name} · {item.nodeCount} серверов
                        </SelectItem>
                      ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          )}
          {routeMode === 'server' && (
            <Field data-invalid={!serverTag || undefined}>
              <FieldLabel htmlFor="telegram-server">VPN-сервер</FieldLabel>
              <Select value={serverTag} items={serverOptions} onValueChange={(value) => setServerTag(value ?? '')}>
                <SelectTrigger id="telegram-server" aria-invalid={!serverTag || undefined}>
                  <SelectValue placeholder="Выберите сервер" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {servers.map((item) => (
                      <SelectItem key={item.serverTag} value={item.serverTag}>
                        {item.subscriptionName} / {item.serverName}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          )}
        </div>

        <Field orientation="horizontal" className="xkeen-telegram-notify">
          <FieldContent>
            <FieldLabel>Системные уведомления</FieldLabel>
            <FieldDescription>Отправлять владельцам сообщения об остановке сервиса и ошибках транспорта.</FieldDescription>
          </FieldContent>
          <Switch checked={notifyServiceEvents} onCheckedChange={setNotifyServiceEvents} aria-label="Системные уведомления Telegram-бота" />
        </Field>
      </FieldGroup>

      <section className="xkeen-telegram-commands">
        <div>
          <h3>Команды бота</h3>
          <p>Меню команд регистрируется автоматически при подключении.</p>
        </div>
        <div className="xkeen-telegram-command-grid">
          {commandGroups.map((group) => (
            <article key={group.title}>
              <strong>{group.title}</strong>
              <div>
                {group.commands.map((command) => (
                  <code key={command}>{command}</code>
                ))}
              </div>
            </article>
          ))}
        </div>
      </section>

      <div className="xkeen-telegram-actions">
        <div className="text-muted-foreground text-xs">
          {status?.lastUpdateAt ? `Последняя команда: ${new Date(status.lastUpdateAt * 1000).toLocaleString()}` : 'Команд ещё не было'}
          {status?.rejectedMessages ? ` · отклонено: ${status.rejectedMessages}` : ''}
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={() => void test()} disabled={!!busy}>
            <IconRefresh />
            {busy === 'test' ? 'Проверка…' : 'Проверить и отправить тест'}
          </Button>
          <Button type="button" onClick={() => void save()} disabled={!!busy}>
            <IconCheck />
            {busy === 'save' ? 'Сохранение…' : 'Сохранить'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function SettingsPage() {
  const { state, dispatch, showToast } = useAppContext({ includeSettings: true })
  const { settings } = state
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => {
    const saved = typeof window === 'undefined' ? null : window.localStorage.getItem('xkeen-settings-tab')
    return settingsSections.some((section) => section.value === saved) ? (saved as SettingsTab) : 'required'
  })
  const [search, setSearch] = useState('')

  const selectTab = useCallback((value: SettingsTab) => {
    setActiveTab(value)
    window.localStorage.setItem('xkeen-settings-tab', value)
  }, [])

  const normalizedSearch = search.trim().toLocaleLowerCase('ru')
  const searchResults = normalizedSearch
    ? settingsSections.filter((section) =>
        `${section.title} ${section.description} ${section.keywords}`.toLocaleLowerCase('ru').includes(normalizedSearch)
      )
    : []

  const saveSetting = useCallback(
    async (path: string, value: unknown) => {
      const [section, key] = path.split('.')
      try {
        const body: Record<string, unknown> = {}
        if (
          [
            'gui',
            'log',
            'auth',
            'clash_api',
            'plugins',
            'ui',
            'config_history',
            'reboot_schedule',
            'append_config_paths',
            'telegram_bot',
          ].includes(section)
        )
          body[section] = key ? { [key]: value } : value
        const result = await apiCall<any>('PATCH', 'settings', body)
        if (!result.success) {
          showToast('Ошибка: ' + result.error, 'error')
          return false
        }
        return true
      } catch (e: any) {
        showToast(e.message, 'error')
        return false
      }
    },
    [showToast]
  )

  const toggleSetting = useCallback(
    async (item: ToggleSetting, value: boolean) => {
      const ok = await saveSetting(item.path, value)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { [item.key]: value } as Partial<AppSettings> })
    },
    [dispatch, saveSetting]
  )

  const setTheme = useCallback(
    (value: string) => {
      dispatch({ type: 'SET_SETTINGS', settings: { theme: value as ThemeMode } })
    },
    [dispatch]
  )

  const setThemeAccent = useCallback(
    (value: string) => {
      if (!themeAccentOptions.some((option) => option.value === value)) return
      dispatch({ type: 'SET_SETTINGS', settings: { themeAccent: value as ThemeAccent } })
    },
    [dispatch]
  )

  const setThemeScale = useCallback(
    (value: string) => {
      if (!themeScaleOptions.some((option) => option.value === value)) return
      dispatch({ type: 'SET_SETTINGS', settings: { themeScale: value as ThemeScale } })
    },
    [dispatch]
  )

  const setThemeRadius = useCallback(
    (value: string) => {
      if (!themeRadiusOptions.some((option) => option.value === value)) return
      dispatch({ type: 'SET_SETTINGS', settings: { themeRadius: value as ThemeRadius } })
    },
    [dispatch]
  )

  const setThemeContrast = useCallback(
    (value: string) => {
      if (!themeContrastOptions.some((option) => option.value === value)) return
      dispatch({ type: 'SET_SETTINGS', settings: { themeContrast: value as ThemeContrast } })
    },
    [dispatch]
  )

  const setThemeMotion = useCallback(
    (value: string) => {
      if (!themeMotionOptions.some((option) => option.value === value)) return
      dispatch({ type: 'SET_SETTINGS', settings: { themeMotion: value as ThemeMotion } })
    },
    [dispatch]
  )

  const resetThemePreferences = useCallback(() => {
    dispatch({
      type: 'SET_SETTINGS',
      settings: {
        theme: 'auto',
        themeAccent: 'blue',
        themeScale: 'comfortable',
        themeRadius: 'soft',
        themeContrast: 'normal',
        themeMotion: 'system',
      },
    })
  }, [dispatch])

  const toggleAuth = useCallback(
    async (value: boolean) => {
      const ok = await saveSetting('auth.enabled', value)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { authEnabled: value } })
    },
    [dispatch, saveSetting]
  )

  const setConfigHistoryMaxSnapshots = useCallback(
    async (value: number) => {
      const count = Math.max(0, Math.min(100, Math.trunc(value)))
      if (count === settings.configHistoryMaxSnapshots) return true
      const ok = await saveSetting('config_history.max_snapshots', count)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { configHistoryMaxSnapshots: count } })
      return ok
    },
    [dispatch, saveSetting, settings.configHistoryMaxSnapshots]
  )

  const saveRebootSchedule = useCallback(
    async (value: { enabled: boolean; time: string; weekdays: number[] }) => {
      const ok = await saveSetting('reboot_schedule', value)
      if (ok) {
        dispatch({
          type: 'SET_SETTINGS',
          settings: {
            rebootScheduleEnabled: value.enabled,
            rebootScheduleTime: value.time,
            rebootScheduleWeekdays: value.weekdays,
          },
        })
      }
      return ok
    },
    [dispatch, saveSetting]
  )

  const saveTelegramBot = useCallback(
    async (value: {
      enabled: boolean
      token?: string
      allowed_chat_ids: number[]
      panel_url: string
      route_mode: TelegramRouteMode
      subscription_id: string
      server_tag: string
      notify_service_events: boolean
    }) => {
      const ok = await saveSetting('telegram_bot', value)
      if (ok) {
        dispatch({
          type: 'SET_SETTINGS',
          settings: {
            telegramBotEnabled: value.enabled,
            telegramBotTokenConfigured: value.token ? true : settings.telegramBotTokenConfigured,
            telegramBotTokenHint: value.token ? `${value.token.split(':')[0].slice(0, 6)}••••` : settings.telegramBotTokenHint,
            telegramBotAllowedChatIds: value.allowed_chat_ids,
            telegramBotPanelUrl: value.panel_url,
            telegramBotRouteMode: value.route_mode,
            telegramBotSubscriptionId: value.subscription_id,
            telegramBotServerTag: value.server_tag,
            telegramBotNotifyServiceEvents: value.notify_service_events,
          },
        })
      }
      return ok
    },
    [dispatch, saveSetting, settings.telegramBotTokenConfigured, settings.telegramBotTokenHint]
  )

  const setEmojiFont = useCallback(
    (value: string) => {
      applyEmojiFont(value as EmojiFont)
      dispatch({ type: 'SET_SETTINGS', settings: { emojiFont: value as EmojiFont } })
    },
    [dispatch]
  )

  const setStatusBarStyle = useCallback(
    (value: string) => {
      if (value !== 'standard' && value !== 'accent') return
      saveStatusBarStyle(value)
      dispatch({ type: 'SET_SETTINGS', settings: { statusBarStyle: value } })
    },
    [dispatch]
  )

  const setStatusBarAccentColor = useCallback(
    (value: string) => {
      if (value !== 'blue' && value !== 'status') return
      saveStatusBarAccentColor(value)
      dispatch({ type: 'SET_SETTINGS', settings: { statusBarAccentColor: value } })
    },
    [dispatch]
  )

  const setProxyLabelStyle = useCallback(
    (value: string) => {
      if (value !== 'plain' && value !== 'outlined') return
      saveProxyLabelStyle(value)
      dispatch({ type: 'SET_SETTINGS', settings: { proxyLabelStyle: value } })
    },
    [dispatch]
  )

  const removeHiddenFile = useCallback(
    async (index: number) => {
      const next = settings.hiddenConfigFiles.filter((_, i) => i !== index)
      const ok = await saveSetting('ui', { hidden_files: next })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { hiddenConfigFiles: next } })
    },
    [dispatch, saveSetting, settings.hiddenConfigFiles]
  )

  const saveAppendConfigPaths = useCallback(
    async (xray: string[], mihomo: string[]) => {
      const ok = await saveSetting('append_config_paths', { xray, mihomo })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { appendConfigPathsXray: xray, appendConfigPathsMihomo: mihomo } })
      return ok
    },
    [dispatch, saveSetting]
  )

  const setTimezone = useCallback(
    async (value: string) => {
      const offset = parseInt(value, 10)
      const ok = await saveSetting('log.timezone', offset)
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { timezone: offset } })
    },
    [dispatch, saveSetting]
  )

  const savePingTestSettings = useCallback(
    async (url: string, timeout: number) => {
      const ok = await saveSetting('clash_api', { ping_url: url, ping_timeout: timeout })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { pingTestUrl: url, pingTestTimeout: timeout } })
      return ok
    },
    [dispatch, saveSetting]
  )

  const toggleHideUnavailable = useCallback(
    async (value: boolean) => {
      const ok = await saveSetting('clash_api', { hide_unavailable_proxies: value })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { hideUnavailableProxies: value } })
    },
    [dispatch, saveSetting]
  )

  const setPingMode = useCallback(
    async (value: string) => {
      const ok = await saveSetting('clash_api', { ping_mode: value })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { pingMode: value as PingMode } })
    },
    [dispatch, saveSetting]
  )

  const setProxySortOrder = useCallback(
    async (value: string) => {
      const ok = await saveSetting('clash_api', { proxy_sort_order: value })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { proxySortOrder: value as ProxySortOrder } })
    },
    [dispatch, saveSetting]
  )

  const setHideCounter = useCallback(
    async (value: number) => {
      const v = Math.max(1, Math.min(10, value))
      if (v === settings.hideUnavailableProxiesCounter) return
      const ok = await saveSetting('clash_api', { hide_unavailable_proxies_counter: v })
      if (ok) dispatch({ type: 'SET_SETTINGS', settings: { hideUnavailableProxiesCounter: v } })
    },
    [dispatch, saveSetting, settings.hideUnavailableProxiesCounter]
  )

  const sortOrderOptions: { value: ProxySortOrder; label: string }[] = [
    { value: 'default', label: 'По-умолчанию' },
    { value: 'name', label: 'По названию' },
    { value: 'ping', label: 'По пингу' },
  ]

  return (
    <section className="xkeen-settings-page">
      <header className="xkeen-settings-header">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="xkeen-settings-icon" aria-hidden="true">
              <IconSettings size={20} />
            </span>
            <div>
              <h1 className="text-xl font-semibold tracking-tight">Настройки</h1>
              <p className="text-muted-foreground mt-0.5 text-sm">Управление панелью, доступом и поведением сервисов</p>
            </div>
          </div>
        </div>
        <div className="xkeen-settings-search">
          <InputGroup>
            <InputGroupAddon>
              <IconSearch size={17} />
            </InputGroupAddon>
            <InputGroupInput
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Найти настройку"
              aria-label="Найти настройку"
            />
          </InputGroup>
          <span className="text-muted-foreground text-xs">Интерфейс сохраняется сразу; Xray — после проверки</span>
        </div>
      </header>

      {normalizedSearch && (
        <div className="xkeen-settings-search-results" role="region" aria-label="Результаты поиска настроек">
          {searchResults.length > 0 ? (
            searchResults.map((section) => (
              <button
                key={section.value}
                type="button"
                onClick={() => {
                  selectTab(section.value)
                  setSearch('')
                }}
              >
                <strong>{section.title}</strong>
                <span>{section.description}</span>
              </button>
            ))
          ) : (
            <p>Настройки по запросу «{search.trim()}» не найдены</p>
          )}
        </div>
      )}

      <Tabs
        orientation="vertical"
        value={activeTab}
        onValueChange={(value) => selectTab(value as SettingsTab)}
        className="xkeen-settings-tabs"
      >
        <aside className="xkeen-settings-sidebar" aria-label="Разделы настроек">
          <TabsList variant="line">
            {settingsSections.map((section) => {
              const Icon = section.icon
              return (
                <TabsTrigger key={section.value} value={section.value}>
                  <Icon className="xkeen-settings-tab-icon" />
                  <span className="min-w-0 text-left">
                    <strong className="block text-sm font-semibold">{section.title}</strong>
                    <span className="text-muted-foreground mt-0.5 block text-xs font-normal whitespace-normal">{section.description}</span>
                  </span>
                </TabsTrigger>
              )
            })}
          </TabsList>
        </aside>

        <ScrollArea className="xkeen-settings-content">
          <div className="mx-auto w-full max-w-6xl px-4 py-2 sm:px-6 sm:py-4">
            <TabsContent value="required">
              <div className="xkeen-settings-intro">
                <div>
                  <div className="font-semibold">Обязательные настройки</div>
                  <div className="text-muted-foreground mt-1 text-xs">
                    Параметры, от которых зависят проверка подписок, журнал, защита панели и восстановление конфигурации.
                  </div>
                </div>
              </div>
              <FieldGroup className="gap-0!">
                <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Xray и подписки</p>
                <PingTestSettingsField
                  key={`${settings.pingTestUrl}\x00${settings.pingTestTimeout}`}
                  pingUrl={settings.pingTestUrl}
                  pingTimeout={settings.pingTestTimeout}
                  onSave={savePingTestSettings}
                  showToast={showToast}
                />
                <Separator />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="ping-mode">Режим проверки Xray</FieldLabel>
                    <FieldDescription className="text-[13px] whitespace-pre-line">
                      Используется при проверке серверов подписок и подключений. Двойной режим отделяет прогрев DNS/MUX от замера.
                    </FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.pingMode}
                    items={Object.fromEntries(pingModeOptions.map((o) => [o.value, o.label]))}
                    onValueChange={setPingMode}
                  >
                    <SelectTrigger id="ping-mode" className="w-45">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {pingModeOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Separator className="my-2" />
                <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Конфигурация</p>
                <ConfigHistorySnapshotsField value={settings.configHistoryMaxSnapshots} onSave={setConfigHistoryMaxSnapshots} />
                <Separator className="my-2" />
                <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Доступ</p>
                <AuthSettingsField authEnabled={settings.authEnabled} onToggle={toggleAuth} showToast={showToast} />
                <Separator className="my-2" />
                <p className="text-muted-foreground pt-1 pb-1 text-xs font-medium tracking-wider uppercase">Система</p>
                <RebootScheduleField
                  enabled={settings.rebootScheduleEnabled}
                  time={settings.rebootScheduleTime}
                  weekdays={settings.rebootScheduleWeekdays}
                  timezone={settings.timezone}
                  onSave={saveRebootSchedule}
                  showToast={showToast}
                />
                <Separator className="my-2" />
                <p className="text-muted-foreground pt-1 pb-1 text-xs font-medium tracking-wider uppercase">Журнал</p>
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="timezone">Часовой пояс</FieldLabel>
                    <FieldDescription className="text-[13px]">Сдвиг времени для записей в журнале</FieldDescription>
                  </FieldContent>
                  <Select
                    value={String(settings.timezone)}
                    items={Object.fromEntries(
                      Array.from({ length: 27 }, (_, i) => {
                        const v = String(i - 12)
                        return [v, `UTC${i - 12 >= 0 ? '+' : ''}${v}`]
                      })
                    )}
                    onValueChange={setTimezone}
                  >
                    <SelectTrigger id="timezone" className="w-30">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {Array.from({ length: 27 }, (_, i) => i - 12).map((offset) => (
                          <SelectItem key={offset} value={String(offset)}>
                            UTC{offset >= 0 ? '+' : ''}
                            {offset}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              </FieldGroup>
            </TabsContent>

            <TabsContent value="xray">
              <XraySettingsPanel />
            </TabsContent>

            <TabsContent value="telegram">
              <TelegramBotSettingsPanel settings={settings} onSave={saveTelegramBot} />
            </TabsContent>

            <TabsContent value="general">
              <AppearancePreview settings={settings} onTheme={setTheme} onAccent={setThemeAccent} onStatusStyle={setStatusBarStyle} />
              <FieldGroup className="gap-0!">
                <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Оформление</p>
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="theme">Тема страницы</FieldLabel>
                    <FieldDescription className="text-[13px]">Ручной режим или синхронизация с системой</FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.theme}
                    items={Object.fromEntries(themeOptions.map((o) => [o.value, o.label]))}
                    onValueChange={setTheme}
                  >
                    <SelectTrigger id="theme" className="w-32">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {themeOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Separator className="my-2" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel>Акцентный цвет</FieldLabel>
                    <FieldDescription className="text-[13px]">Кнопки, активные пункты и подсветка интерфейса</FieldDescription>
                  </FieldContent>
                  <div className="xkeen-theme-swatches" aria-label="Акцентный цвет интерфейса">
                    {themeAccentOptions.map((option) => (
                      <button
                        type="button"
                        key={option.value}
                        data-accent={option.value}
                        data-active={settings.themeAccent === option.value}
                        onClick={() => setThemeAccent(option.value)}
                        aria-label={option.label}
                        title={option.label}
                      />
                    ))}
                  </div>
                </Field>
                <Separator className="my-2" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="theme-scale">Размер интерфейса</FieldLabel>
                    <FieldDescription className="text-[13px]">Компактное размещение или более крупный текст и элементы</FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.themeScale}
                    items={Object.fromEntries(themeScaleOptions.map((option) => [option.value, option.label]))}
                    onValueChange={setThemeScale}
                  >
                    <SelectTrigger id="theme-scale" className="w-42">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {themeScaleOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Separator className="my-2" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="theme-radius">Скругление элементов</FieldLabel>
                    <FieldDescription className="text-[13px]">Форма карточек, окон, полей и кнопок</FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.themeRadius}
                    items={Object.fromEntries(themeRadiusOptions.map((option) => [option.value, option.label]))}
                    onValueChange={setThemeRadius}
                  >
                    <SelectTrigger id="theme-radius" className="w-42">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {themeRadiusOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Separator className="my-2" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="theme-contrast">Контраст</FieldLabel>
                    <FieldDescription className="text-[13px]">Усиливает границы и читаемость второстепенного текста</FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.themeContrast}
                    items={Object.fromEntries(themeContrastOptions.map((option) => [option.value, option.label]))}
                    onValueChange={setThemeContrast}
                  >
                    <SelectTrigger id="theme-contrast" className="w-42">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {themeContrastOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Separator className="my-2" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="theme-motion">Анимации</FieldLabel>
                    <FieldDescription className="text-[13px]">
                      Можно уменьшить движение для слабого устройства или комфортного просмотра
                    </FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.themeMotion}
                    items={Object.fromEntries(themeMotionOptions.map((option) => [option.value, option.label]))}
                    onValueChange={setThemeMotion}
                  >
                    <SelectTrigger id="theme-motion" className="w-42">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {themeMotionOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <div className="flex justify-end py-3">
                  <Button type="button" variant="outline" size="sm" onClick={resetThemePreferences}>
                    Сбросить оформление
                  </Button>
                </div>
                <Separator className="my-2" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="status-bar-style">Стиль статус-бара</FieldLabel>
                    <FieldDescription className="text-[13px]">Оформление рамки состояния сервиса</FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.statusBarStyle}
                    items={Object.fromEntries(statusBarStyleOptions.map((o) => [o.value, o.label]))}
                    onValueChange={setStatusBarStyle}
                  >
                    <SelectTrigger id="status-bar-style" className="w-42">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {statusBarStyleOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                {settings.statusBarStyle === 'accent' && (
                  <Field orientation="horizontal" className="px-0 py-3">
                    <FieldContent>
                      <FieldLabel htmlFor="status-bar-accent-color">Цвет рамки статус-бара</FieldLabel>
                      <FieldDescription className="text-[13px]">Цвет рамки акцентного статус-бара</FieldDescription>
                    </FieldContent>
                    <Select
                      value={settings.statusBarAccentColor}
                      items={Object.fromEntries(statusBarAccentColorOptions.map((o) => [o.value, o.label]))}
                      onValueChange={setStatusBarAccentColor}
                    >
                      <SelectTrigger id="status-bar-accent-color" className="w-42">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {statusBarAccentColorOptions.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                )}
                <Separator className="my-2" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="emoji-font">Шрифт эмоджи</FieldLabel>
                    <FieldDescription className="text-[13px]">
                      Используется для отображения флагов и других эмоджи. Шрифты отличные от Twemoji должны быть установлены в системе.
                    </FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.emojiFont}
                    items={Object.fromEntries(emojiFontOptions.map((o) => [o.value, o.label]))}
                    onValueChange={setEmojiFont}
                  >
                    <SelectTrigger id="emoji-font" className="w-42">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {emojiFontOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Separator className="my-2" />
                <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Редактор</p>
                <HiddenFilesField hiddenFiles={settings.hiddenConfigFiles} onRemoveFile={removeHiddenFile} />
                <Separator className="my-2" />
                <ConfigPathsField
                  xray={settings.appendConfigPathsXray}
                  mihomo={settings.appendConfigPathsMihomo}
                  onSave={saveAppendConfigPaths}
                />
              </FieldGroup>
            </TabsContent>

            <TabsContent value="gui">
              <Alert className="my-2 border-amber-500/20 bg-amber-100 p-2.75 text-yellow-600 dark:bg-[#2a1f0d] dark:text-amber-400">
                <IconAlertCircle className="size-4.5" />
                <AlertDescription className="text-xs leading-4.25 tracking-wide text-yellow-600 dark:text-amber-400">
                  При включении визуализации JSON-коментарии будут утеряны, рекомендуется создать бэкап конфигураций.
                </AlertDescription>
              </Alert>

              <FieldGroup className="gap-0!">
                {guiSettings.map((item, index) => (
                  <Fragment key={item.id}>
                    <SwitchSettingField item={item} checked={settings[item.key]} onToggleSetting={toggleSetting} />
                    {index < guiSettings.length - 1 && <Separator className="my-0" />}
                  </Fragment>
                ))}
              </FieldGroup>
            </TabsContent>

            <TabsContent value="clash-api">
              <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Селекторы</p>
              <FieldGroup className="gap-0!">
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="proxy-label-style">Теги подключений</FieldLabel>
                    <FieldDescription className="text-[13px]">Стиль тегов подключений</FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.proxyLabelStyle}
                    items={Object.fromEntries(proxyLabelStyleOptions.map((o) => [o.value, o.label]))}
                    onValueChange={setProxyLabelStyle}
                  >
                    <SelectTrigger id="proxy-label-style" className="w-32">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {proxyLabelStyleOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Separator className="my-0" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="hide-unavailable">Скрывать недоступные подключения</FieldLabel>
                    <FieldDescription className="text-[13px]">
                      Скрывать подключения из селекторов при наличии нескольких таймаутов подряд в истории проверок
                    </FieldDescription>
                  </FieldContent>
                  <Switch
                    id="hide-unavailable"
                    checked={settings.hideUnavailableProxies}
                    onCheckedChange={toggleHideUnavailable}
                    aria-label="Скрывать недоступные подключения"
                  />
                </Field>
                <Separator className="my-0" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="hide-counter">Порог таймаутов</FieldLabel>
                    <FieldDescription className="text-[13px]">Порог таймаутов подряд для скрытия подключений (1–10)</FieldDescription>
                  </FieldContent>
                  <NumberStepperInput
                    id="hide-counter"
                    value={settings.hideUnavailableProxiesCounter}
                    min={1}
                    max={10}
                    onCommit={setHideCounter}
                    className="w-17 shrink-0"
                    inputClassName="px-2"
                  />
                </Field>
                <Separator className="my-0" />
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="proxy-sort">Сортировка</FieldLabel>
                    <FieldDescription className="text-[13px]">
                      Порядок отображения подключений в списке. Не влияет на fallback логику
                    </FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.proxySortOrder}
                    items={Object.fromEntries(sortOrderOptions.map((o) => [o.value, o.label]))}
                    onValueChange={setProxySortOrder}
                  >
                    <SelectTrigger id="proxy-sort" className="w-39">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {sortOrderOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              </FieldGroup>
              <Separator className="my-2" />
              <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">Соединения</p>
              <FieldGroup className="gap-0!">
                {clashApiSettings.map((item, index) => (
                  <Fragment key={item.id}>
                    <SwitchSettingField item={item} checked={settings[item.key]} onToggleSetting={toggleSetting} />
                    {index < clashApiSettings.length - 1 && <Separator className="my-0" />}
                  </Fragment>
                ))}
                <Separator className="my-0" />
                <p className="text-muted-foreground pt-3 pb-1 text-xs font-medium tracking-wider uppercase">DNS</p>
                <Field orientation="horizontal" className="px-0 py-3">
                  <FieldContent>
                    <FieldLabel htmlFor="auto-dns">Автовключение</FieldLabel>
                    <FieldDescription className="text-[13px]">
                      Автоматически включать управление DNS при ручном старте сервиса
                    </FieldDescription>
                  </FieldContent>
                  <Select
                    value={settings.autoDns}
                    items={{ disabled: 'Выкл', enabled: 'Вкл', with_filter: 'Вкл+Авто' }}
                    onValueChange={(v) => {
                      void saveSetting('clash_api', { auto_dns: v }).then((ok) => {
                        if (ok) dispatch({ type: 'SET_SETTINGS', settings: { autoDns: v as AutoDnsMode } })
                      })
                    }}
                  >
                    <SelectTrigger id="auto-dns" className="w-35">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="disabled">Выкл</SelectItem>
                        <SelectItem value="enabled">Вкл</SelectItem>
                        <SelectItem value="with_filter">Вкл+Авто</SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              </FieldGroup>
            </TabsContent>
          </div>
        </ScrollArea>
      </Tabs>
    </section>
  )
}
