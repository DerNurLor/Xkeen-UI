import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { apiCall } from '@/lib/api'
import {
  IconArrowLeft,
  IconArrowRight,
  IconCheck,
  IconCode,
  IconFileSettings,
  IconInfoCircle,
  IconPlus,
  IconPuzzle,
  IconSettings,
  IconTrash,
} from '@tabler/icons-react'
import { useEffect, useMemo, useState } from 'react'

export type Hook = { command: string; timeoutMs: number }
export type Plugin = {
  id: string
  name: string
  version: string
  description: string
  author: string
  category: string
  enabled: boolean
  permissions: string[]
  hooks: Record<string, Hook>
  configSchema: Record<string, unknown>
  createdAt?: string
  updatedAt?: string
}
export type PluginPackage = { apiVersion: number; manifest: Plugin; config: Record<string, unknown> }
export type ApiSchema = {
  apiVersion: number
  packageFormat: string
  permissions: string[]
  endpoints: string[]
  limits?: Record<string, number>
}

type HookDraft = Hook & { uid: string; name: string }
type FieldType = 'string' | 'number' | 'integer' | 'boolean'
type FieldDraft = { uid: string; name: string; title: string; type: FieldType; required: boolean; value: string | boolean }
type ValidationState = { status: 'idle' | 'checking' | 'ok' | 'error'; message: string; warnings: string[] }

const PERMISSION_INFO: Record<string, { label: string; description: string }> = {
  command: { label: 'Команды', description: 'Запуск обработчиков через BusyBox sh' },
  network: { label: 'Сеть', description: 'Сетевые проверки и внешние запросы' },
  'config:read': { label: 'Чтение конфигурации', description: 'Работа с настройками Xray и XKeen' },
  'config:write': { label: 'Изменение конфигурации', description: 'Создание и изменение файлов настроек' },
  'service:control': { label: 'Управление службами', description: 'Запуск и перезапуск сервисов' },
}

const EMPTY_PLUGIN: Plugin = {
  id: '',
  name: '',
  version: '1.0.0',
  description: '',
  author: '',
  category: 'other',
  enabled: false,
  permissions: ['command'],
  hooks: { run: { command: '', timeoutMs: 10000 } },
  configSchema: { type: 'object', properties: {} },
}

const transliteration: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'ch',
  ш: 'sh',
  щ: 'sch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
}

export function pluginSlug(value: string) {
  return value
    .toLowerCase()
    .trim()
    .split('')
    .map((letter) => transliteration[letter] ?? letter)
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function uid() {
  return Math.random().toString(36).slice(2, 10)
}

function hooksFrom(plugin: Plugin): HookDraft[] {
  const hooks = Object.entries(plugin.hooks).map(([name, hook]) => ({ uid: uid(), name, ...hook }))
  return hooks.length ? hooks : [{ uid: uid(), name: 'run', command: '', timeoutMs: 10000 }]
}

function fieldsFrom(packageValue: PluginPackage): FieldDraft[] {
  const schema = packageValue.manifest.configSchema as {
    properties?: Record<string, { title?: string; type?: string; default?: unknown }>
    required?: string[]
  }
  return Object.entries(schema.properties ?? {}).flatMap(([name, rule]) => {
    const type = rule.type as FieldType
    if (!['string', 'number', 'integer', 'boolean'].includes(type)) return []
    const value = packageValue.config[name] ?? rule.default ?? (type === 'boolean' ? false : '')
    return [
      {
        uid: uid(),
        name,
        title: rule.title ?? name,
        type,
        required: schema.required?.includes(name) ?? false,
        value: typeof value === 'boolean' ? value : String(value),
      },
    ]
  })
}

function visualPackage(fields: FieldDraft[]) {
  const properties: Record<string, Record<string, unknown>> = {}
  const config: Record<string, unknown> = {}
  const required: string[] = []
  for (const field of fields) {
    const name = field.name.trim()
    if (!name) continue
    properties[name] = { type: field.type, title: field.title.trim() || name }
    if (field.required) required.push(name)
    if (field.type === 'boolean') config[name] = field.value === true
    else if (field.type === 'number' || field.type === 'integer') config[name] = field.value === '' ? 0 : Number(field.value)
    else config[name] = String(field.value)
  }
  return { schema: { type: 'object', properties, ...(required.length ? { required } : {}) }, config }
}

const steps = [
  { label: 'Основное', hint: 'Карточка и доступ', icon: IconInfoCircle },
  { label: 'Обработчики', hint: 'Команды запуска', icon: IconCode },
  { label: 'Настройки', hint: 'Параметры плагина', icon: IconFileSettings },
  { label: 'Проверка', hint: 'Готовность пакета', icon: IconCheck },
]

export function PluginEditor({
  open,
  draft,
  editingId,
  apiVersion,
  permissions,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  draft?: PluginPackage
  editingId?: string
  apiVersion: number
  permissions: string[]
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
  const [step, setStep] = useState(0)
  const [manifest, setManifest] = useState<Plugin>(EMPTY_PLUGIN)
  const [hooks, setHooks] = useState<HookDraft[]>([])
  const [fields, setFields] = useState<FieldDraft[]>([])
  const [configMode, setConfigMode] = useState<'visual' | 'json'>('visual')
  const [configText, setConfigText] = useState('{}')
  const [schemaText, setSchemaText] = useState('{}')
  const [validation, setValidation] = useState<ValidationState>({ status: 'idle', message: '', warnings: [] })
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    const packageValue = structuredClone(draft ?? { apiVersion, manifest: EMPTY_PLUGIN, config: {} })
    setManifest(packageValue.manifest)
    setHooks(hooksFrom(packageValue.manifest))
    const nextFields = fieldsFrom(packageValue)
    setFields(nextFields)
    setConfigMode(nextFields.length || !Object.keys(packageValue.config).length ? 'visual' : 'json')
    setConfigText(JSON.stringify(packageValue.config, null, 2))
    setSchemaText(JSON.stringify(packageValue.manifest.configSchema, null, 2))
    setValidation({ status: 'idle', message: '', warnings: [] })
    setStep(0)
  }, [apiVersion, draft, open])

  const set = <K extends keyof Plugin>(key: K, value: Plugin[K]) => {
    setManifest((current) => ({ ...current, [key]: value }))
    setValidation({ status: 'idle', message: '', warnings: [] })
  }
  const updateHook = (id: string, patch: Partial<HookDraft>) => {
    setHooks((current) => current.map((hook) => (hook.uid === id ? { ...hook, ...patch } : hook)))
    setValidation({ status: 'idle', message: '', warnings: [] })
  }
  const updateField = (id: string, patch: Partial<FieldDraft>) => {
    setFields((current) => current.map((field) => (field.uid === id ? { ...field, ...patch } : field)))
    setValidation({ status: 'idle', message: '', warnings: [] })
  }
  const togglePermission = (permission: string, checked: boolean) =>
    set(
      'permissions',
      checked ? [...new Set([...manifest.permissions, permission])] : manifest.permissions.filter((item) => item !== permission)
    )

  const switchConfigMode = (next: 'visual' | 'json') => {
    if (next === configMode) return
    if (next === 'json') {
      const visual = visualPackage(fields)
      setConfigText(JSON.stringify(visual.config, null, 2))
      setSchemaText(JSON.stringify(visual.schema, null, 2))
    } else {
      try {
        const nextConfig = JSON.parse(configText) as Record<string, unknown>
        const nextSchema = JSON.parse(schemaText) as Record<string, unknown>
        setFields(fieldsFrom({ apiVersion, manifest: { ...manifest, configSchema: nextSchema }, config: nextConfig }))
      } catch {
        setValidation({ status: 'error', message: 'Сначала исправьте JSON конфигурации и схемы', warnings: [] })
        return
      }
    }
    setConfigMode(next)
    setValidation({ status: 'idle', message: '', warnings: [] })
  }

  const packageValue = useMemo((): PluginPackage | null => {
    try {
      const visual = visualPackage(fields)
      const config = configMode === 'visual' ? visual.config : JSON.parse(configText)
      const configSchema = configMode === 'visual' ? visual.schema : JSON.parse(schemaText)
      const normalizedHooks = Object.fromEntries(
        hooks.filter((hook) => hook.name.trim()).map((hook) => [hook.name.trim(), { command: hook.command, timeoutMs: hook.timeoutMs }])
      )
      return {
        apiVersion,
        manifest: { ...manifest, id: manifest.id || pluginSlug(manifest.name), hooks: normalizedHooks, configSchema },
        config,
      }
    } catch {
      return null
    }
  }, [apiVersion, configMode, configText, fields, hooks, manifest, schemaText])

  const validate = async () => {
    if (!packageValue) {
      setValidation({ status: 'error', message: 'Исправьте JSON конфигурации и схемы', warnings: [] })
      return false
    }
    const hookNames = hooks.map((hook) => hook.name.trim()).filter(Boolean)
    if (new Set(hookNames).size !== hookNames.length) {
      setValidation({ status: 'error', message: 'Имена обработчиков не должны повторяться', warnings: [] })
      return false
    }
    const fieldNames = fields.map((field) => field.name.trim()).filter(Boolean)
    if (configMode === 'visual' && new Set(fieldNames).size !== fieldNames.length) {
      setValidation({ status: 'error', message: 'Ключи параметров не должны повторяться', warnings: [] })
      return false
    }
    if (
      configMode === 'visual' &&
      fields.some((field) => (field.type === 'number' || field.type === 'integer') && !Number.isFinite(Number(field.value)))
    ) {
      setValidation({ status: 'error', message: 'Числовые параметры содержат некорректные значения', warnings: [] })
      return false
    }
    setValidation({ status: 'checking', message: 'Проверяем пакет…', warnings: [] })
    try {
      const result = await apiCall<{ success: boolean; error?: string; warnings?: string[] }>('POST', 'plugins/validate', packageValue)
      if (!result.success) throw new Error(result.error || 'Проверка не пройдена')
      setValidation({ status: 'ok', message: 'Манифест, обработчики и конфигурация корректны', warnings: result.warnings ?? [] })
      return true
    } catch (reason) {
      setValidation({ status: 'error', message: reason instanceof Error ? reason.message : 'Проверка не пройдена', warnings: [] })
      return false
    }
  }

  const save = async () => {
    setSaving(true)
    try {
      if (!(await validate()) || !packageValue) return
      const endpoint = editingId ? `plugins/${editingId}` : 'plugins'
      const result = await apiCall<{ success: boolean; error?: string }>(editingId ? 'PUT' : 'POST', endpoint, packageValue)
      if (!result.success) throw new Error(result.error || 'Не удалось сохранить плагин')
      onOpenChange(false)
      onSaved()
    } catch (reason) {
      setValidation({ status: 'error', message: reason instanceof Error ? reason.message : 'Не удалось сохранить плагин', warnings: [] })
    } finally {
      setSaving(false)
    }
  }

  const goNext = async () => {
    if (step < 3) setStep(step + 1)
    if (step === 2) await validate()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="xkeen-plugin-editor overflow-hidden p-0" overlayClassName="xkeen-plugin-editor-overlay">
        <DialogHeader className="xkeen-plugin-editor-header">
          <span className="xkeen-plugin-editor-header-icon">
            <IconPuzzle />
          </span>
          <div>
            <DialogTitle>{editingId ? 'Редактирование плагина' : draft ? 'Новый плагин из шаблона' : 'Создание плагина'}</DialogTitle>
            <DialogDescription>Настройте расширение — пакет будет проверен перед сохранением.</DialogDescription>
          </div>
          <Badge variant="outline">Plugin API v{apiVersion}</Badge>
        </DialogHeader>
        <div className="xkeen-plugin-editor-layout">
          <nav className="xkeen-plugin-editor-steps" aria-label="Этапы создания плагина">
            {steps.map((item, index) => {
              const Icon = item.icon
              return (
                <button
                  key={item.label}
                  type="button"
                  data-active={step === index}
                  data-complete={step > index}
                  onClick={() => setStep(index)}
                  aria-current={step === index ? 'step' : undefined}
                >
                  <span>{step > index ? <IconCheck /> : <Icon />}</span>
                  <div>
                    <strong>{item.label}</strong>
                    <small>{item.hint}</small>
                  </div>
                </button>
              )
            })}
          </nav>
          <ScrollArea className="xkeen-plugin-editor-content">
            <div className="xkeen-plugin-editor-body">
              {step === 0 && (
                <div className="grid gap-5">
                  <div className="xkeen-plugin-editor-section">
                    <div>
                      <h3>Карточка плагина</h3>
                      <p>Эти данные увидит пользователь в каталоге.</p>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label>
                        Название
                        <Input
                          value={manifest.name}
                          onChange={(event) => set('name', event.target.value)}
                          placeholder="Проверка маршрута"
                        />
                      </label>
                      <label>
                        ID
                        <Input
                          disabled={!!editingId}
                          value={manifest.id}
                          onChange={(event) => set('id', pluginSlug(event.target.value))}
                          placeholder={pluginSlug(manifest.name) || 'route-check'}
                        />
                        <small>Только a-z, цифры и дефисы</small>
                      </label>
                      <label>
                        Версия
                        <Input value={manifest.version} onChange={(event) => set('version', event.target.value)} placeholder="1.0.0" />
                      </label>
                      <label>
                        Категория
                        <Input
                          value={manifest.category}
                          onChange={(event) => set('category', event.target.value)}
                          placeholder="monitoring"
                        />
                      </label>
                      <label className="sm:col-span-2">
                        Автор
                        <Input
                          value={manifest.author}
                          onChange={(event) => set('author', event.target.value)}
                          placeholder="Имя или организация"
                        />
                      </label>
                      <label className="sm:col-span-2">
                        Описание
                        <Textarea
                          value={manifest.description}
                          onChange={(event) => set('description', event.target.value)}
                          placeholder="Что делает плагин и когда он полезен"
                        />
                      </label>
                    </div>
                  </div>
                  <div className="xkeen-plugin-editor-section">
                    <div>
                      <h3>Разрешения</h3>
                      <p>Декларируют возможности плагина и показываются перед включением.</p>
                    </div>
                    <div className="xkeen-plugin-permissions">
                      {(permissions.length ? permissions : Object.keys(PERMISSION_INFO)).map((permission) => {
                        const info = PERMISSION_INFO[permission] ?? { label: permission, description: permission }
                        return (
                          <label key={permission} data-active={manifest.permissions.includes(permission)}>
                            <Checkbox
                              checked={manifest.permissions.includes(permission)}
                              onCheckedChange={(value) => togglePermission(permission, value === true)}
                            />
                            <span>
                              <strong>{info.label}</strong>
                              <small>{info.description}</small>
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  </div>
                  <div className="xkeen-plugin-editor-toggle">
                    <div>
                      <strong>Включить после создания</strong>
                      <p>Оставьте выключенным, если сначала хотите проверить команды и настройки.</p>
                    </div>
                    <Switch checked={manifest.enabled} onCheckedChange={(value) => set('enabled', value)} />
                  </div>
                </div>
              )}

              {step === 1 && (
                <div className="grid gap-4">
                  <div className="xkeen-plugin-editor-section">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <h3>Обработчики</h3>
                        <p>У одного плагина может быть несколько действий: проверка, запуск, очистка или резервная копия.</p>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setHooks((current) => [
                            ...current,
                            { uid: uid(), name: `action-${current.length + 1}`, command: '', timeoutMs: 10000 },
                          ])
                        }
                      >
                        <IconPlus /> Добавить
                      </Button>
                    </div>
                  </div>
                  {hooks.map((hook, index) => (
                    <div className="xkeen-plugin-hook" key={hook.uid}>
                      <div className="xkeen-plugin-hook-header">
                        <span>
                          <IconCode />
                        </span>
                        <strong>Обработчик {index + 1}</strong>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          disabled={hooks.length === 1}
                          onClick={() => setHooks((current) => current.filter((item) => item.uid !== hook.uid))}
                          aria-label="Удалить обработчик"
                        >
                          <IconTrash />
                        </Button>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
                        <label>
                          Имя
                          <Input
                            value={hook.name}
                            onChange={(event) => updateHook(hook.uid, { name: pluginSlug(event.target.value).replaceAll('-', '_') })}
                            placeholder="run"
                          />
                        </label>
                        <label>
                          Тайм-аут, мс
                          <Input
                            type="number"
                            min={250}
                            max={60000}
                            value={hook.timeoutMs}
                            onChange={(event) => updateHook(hook.uid, { timeoutMs: Number(event.target.value) })}
                          />
                        </label>
                      </div>
                      <label>
                        Команда
                        <Textarea
                          className="min-h-28 font-mono text-xs"
                          value={hook.command}
                          onChange={(event) => updateHook(hook.uid, { command: event.target.value })}
                          placeholder="ping -c 1 -W 3 1.1.1.1"
                        />
                      </label>
                      <div className="xkeen-plugin-env">
                        <code>$XKEEN_PLUGIN_CONFIG</code>
                        <code>$XKEEN_PLUGIN_INPUT</code>
                        <code>$XKEEN_PLUGIN_ID</code>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {step === 2 && (
                <div className="grid gap-4">
                  <Tabs value={configMode} onValueChange={(value) => switchConfigMode(value as 'visual' | 'json')}>
                    <TabsList>
                      <TabsTrigger value="visual">
                        <IconSettings /> Визуально
                      </TabsTrigger>
                      <TabsTrigger value="json">
                        <IconCode /> JSON
                      </TabsTrigger>
                    </TabsList>
                    <TabsContent value="visual" className="grid gap-4 pt-4">
                      <div className="xkeen-plugin-editor-section">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <h3>Поля настроек</h3>
                            <p>Для простых параметров схема и начальная конфигурация создаются автоматически.</p>
                          </div>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setFields((current) => [
                                ...current,
                                {
                                  uid: uid(),
                                  name: `option_${current.length + 1}`,
                                  title: 'Новый параметр',
                                  type: 'string',
                                  required: false,
                                  value: '',
                                },
                              ])
                            }
                          >
                            <IconPlus /> Поле
                          </Button>
                        </div>
                      </div>
                      {fields.length === 0 ? (
                        <button
                          type="button"
                          className="xkeen-plugin-field-empty"
                          onClick={() =>
                            setFields([
                              {
                                uid: uid(),
                                name: 'url',
                                title: 'URL проверки',
                                type: 'string',
                                required: true,
                                value: 'https://example.com',
                              },
                            ])
                          }
                        >
                          <IconPlus />
                          <strong>Добавить первое поле</strong>
                          <span>Например URL, интервал, переключатель или число повторов</span>
                        </button>
                      ) : (
                        fields.map((field) => (
                          <div className="xkeen-plugin-config-field" key={field.uid}>
                            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                              <label>
                                Ключ
                                <Input
                                  value={field.name}
                                  onChange={(event) =>
                                    updateField(field.uid, { name: pluginSlug(event.target.value).replaceAll('-', '_') })
                                  }
                                />
                              </label>
                              <label>
                                Название
                                <Input value={field.title} onChange={(event) => updateField(field.uid, { title: event.target.value })} />
                              </label>
                              <label>
                                Тип
                                <Select
                                  value={field.type}
                                  items={{ string: 'Строка', number: 'Число', integer: 'Целое число', boolean: 'Переключатель' }}
                                  onValueChange={(value) =>
                                    value && updateField(field.uid, { type: value as FieldType, value: value === 'boolean' ? false : '' })
                                  }
                                >
                                  <SelectTrigger>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="string">Строка</SelectItem>
                                    <SelectItem value="number">Число</SelectItem>
                                    <SelectItem value="integer">Целое число</SelectItem>
                                    <SelectItem value="boolean">Переключатель</SelectItem>
                                  </SelectContent>
                                </Select>
                              </label>
                              <label>
                                Начальное значение
                                {field.type === 'boolean' ? (
                                  <div className="flex h-9 items-center">
                                    <Switch checked={field.value === true} onCheckedChange={(value) => updateField(field.uid, { value })} />
                                  </div>
                                ) : (
                                  <Input
                                    type={field.type === 'string' ? 'text' : 'number'}
                                    value={String(field.value)}
                                    onChange={(event) => updateField(field.uid, { value: event.target.value })}
                                  />
                                )}
                              </label>
                            </div>
                            <div className="flex items-center justify-between">
                              <label className="flex items-center gap-2 text-xs">
                                <Checkbox
                                  checked={field.required}
                                  onCheckedChange={(value) => updateField(field.uid, { required: value === true })}
                                />
                                Обязательное поле
                              </label>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setFields((current) => current.filter((item) => item.uid !== field.uid))}
                              >
                                <IconTrash /> Удалить
                              </Button>
                            </div>
                          </div>
                        ))
                      )}
                    </TabsContent>
                    <TabsContent value="json" className="grid gap-4 pt-4 lg:grid-cols-2">
                      <label className="grid gap-1.5 text-sm font-medium">
                        Начальная конфигурация
                        <Textarea
                          className="min-h-80 font-mono text-xs"
                          value={configText}
                          onChange={(event) => {
                            setConfigText(event.target.value)
                            setValidation({ status: 'idle', message: '', warnings: [] })
                          }}
                        />
                      </label>
                      <label className="grid gap-1.5 text-sm font-medium">
                        JSON Schema
                        <Textarea
                          className="min-h-80 font-mono text-xs"
                          value={schemaText}
                          onChange={(event) => {
                            setSchemaText(event.target.value)
                            setValidation({ status: 'idle', message: '', warnings: [] })
                          }}
                        />
                      </label>
                    </TabsContent>
                  </Tabs>
                </div>
              )}

              {step === 3 && (
                <div className="grid gap-4">
                  <div className="xkeen-plugin-review">
                    <span>
                      <IconPuzzle />
                    </span>
                    <div>
                      <small>
                        {packageValue?.manifest.id || 'ID не задан'} · v{packageValue?.manifest.version}
                      </small>
                      <h3>{packageValue?.manifest.name || 'Без названия'}</h3>
                      <p>{packageValue?.manifest.description || 'Описание не добавлено'}</p>
                    </div>
                    <Badge variant={packageValue?.manifest.enabled ? 'default' : 'secondary'}>
                      {packageValue?.manifest.enabled ? 'Будет включён' : 'Будет выключен'}
                    </Badge>
                  </div>
                  <div className="xkeen-plugin-review-grid">
                    <div>
                      <small>Обработчики</small>
                      <strong>{packageValue ? Object.keys(packageValue.manifest.hooks).length : 0}</strong>
                      <p>{packageValue ? Object.keys(packageValue.manifest.hooks).join(', ') || 'Нет' : 'Ошибка JSON'}</p>
                    </div>
                    <div>
                      <small>Разрешения</small>
                      <strong>{packageValue?.manifest.permissions.length ?? 0}</strong>
                      <p>{packageValue?.manifest.permissions.join(', ') || 'Нет'}</p>
                    </div>
                    <div>
                      <small>Параметры</small>
                      <strong>{packageValue ? Object.keys(packageValue.config).length : 0}</strong>
                      <p>{configMode === 'visual' ? 'Визуальная схема' : 'Расширенный JSON'}</p>
                    </div>
                  </div>
                  <div className="xkeen-plugin-validation" data-status={validation.status}>
                    <span>
                      {validation.status === 'ok' ? (
                        <IconCheck />
                      ) : validation.status === 'checking' ? (
                        <IconSettings className="animate-spin" />
                      ) : (
                        <IconInfoCircle />
                      )}
                    </span>
                    <div>
                      <strong>{validation.status === 'idle' ? 'Пакет ещё не проверен' : validation.message}</strong>
                      <p>{validation.status === 'idle' ? 'Запустите проверку перед сохранением.' : validation.warnings.join(' · ')}</p>
                    </div>
                    <Button variant="outline" onClick={() => void validate()} disabled={validation.status === 'checking'}>
                      {validation.status === 'checking' ? 'Проверка…' : 'Проверить'}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </ScrollArea>
        </div>
        <DialogFooter className="xkeen-plugin-editor-footer">
          <div className="xkeen-plugin-editor-progress">
            <span>
              {step + 1} / {steps.length}
            </span>
            <div>
              <i style={{ width: `${((step + 1) / steps.length) * 100}%` }} />
            </div>
            {packageValue?.manifest.id && <code>{packageValue.manifest.id}</code>}
          </div>
          <div className="xkeen-plugin-editor-footer-actions">
            <Button variant="ghost" onClick={() => (step === 0 ? onOpenChange(false) : setStep(step - 1))}>
              {step === 0 ? (
                'Отмена'
              ) : (
                <>
                  <IconArrowLeft /> Назад
                </>
              )}
            </Button>
            {step < 3 ? (
              <Button onClick={() => void goNext()}>
                Продолжить <IconArrowRight />
              </Button>
            ) : (
              <Button onClick={() => void save()} disabled={saving || validation.status === 'checking'}>
                <IconCheck /> {saving ? 'Сохранение…' : editingId ? 'Сохранить' : 'Создать плагин'}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
