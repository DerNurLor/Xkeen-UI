import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { apiCall } from '@/lib/api'
import { useAppContext } from '@/lib/store'
import {
  IconApi,
  IconBox,
  IconCheck,
  IconCopy,
  IconDownload,
  IconFileImport,
  IconHistory,
  IconPlayerPlay,
  IconPlus,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTemplate,
  IconTerminal2,
  IconTrash,
} from '@tabler/icons-react'
import { motion } from 'framer-motion'
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { PluginEditor, type ApiSchema, type Plugin, type PluginPackage } from './PluginEditor'

type PluginEvent = { at: string; hook: string; code: number; durationMs: number; stdout?: string; stderr?: string }

function downloadJson(filename: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

export function PluginsPage() {
  const { state, dispatch, showToast } = useAppContext({ includeSettings: true })
  const [plugins, setPlugins] = useState<Plugin[]>([])
  const [templates, setTemplates] = useState<PluginPackage[]>([])
  const [schema, setSchema] = useState<ApiSchema>({ apiVersion: 1, packageFormat: 'xkeen-plugin+json', permissions: [], endpoints: [] })
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [loading, setLoading] = useState(true)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editorPackage, setEditorPackage] = useState<PluginPackage>()
  const [editingId, setEditingId] = useState<string>()
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [logsOpen, setLogsOpen] = useState(false)
  const [logs, setLogs] = useState<PluginEvent[]>([])
  const [logsPlugin, setLogsPlugin] = useState<Plugin>()
  const [runnerPlugin, setRunnerPlugin] = useState<Plugin>()
  const [runnerHook, setRunnerHook] = useState('run')
  const [runnerInput, setRunnerInput] = useState('{}')
  const [runnerOutput, setRunnerOutput] = useState('')
  const [runnerRunning, setRunnerRunning] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = async () => {
    setLoading(true)
    try {
      const [list, templateList, api] = await Promise.all([
        apiCall<{ success: boolean; plugins?: Plugin[]; error?: string }>('GET', 'plugins'),
        apiCall<{ success: boolean; templates?: PluginPackage[] }>('GET', 'plugins/templates'),
        apiCall<ApiSchema & { success: boolean }>('GET', 'plugins/schema'),
      ])
      if (!list.success) showToast(list.error || 'Не удалось загрузить плагины', 'error')
      setPlugins(list.plugins ?? [])
      setTemplates(templateList.templates ?? [])
      if (api.success) setSchema(api)
    } catch (reason) {
      showToast(reason instanceof Error ? reason.message : 'Менеджер плагинов недоступен', 'error')
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    void load()
  }, [])

  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase('ru')
    return plugins.filter((plugin) => {
      if (filter === 'enabled' && !plugin.enabled) return false
      if (filter === 'disabled' && plugin.enabled) return false
      return !needle || `${plugin.name} ${plugin.id} ${plugin.description} ${plugin.category}`.toLocaleLowerCase('ru').includes(needle)
    })
  }, [filter, plugins, query])

  const toggle = async (plugin: Plugin, enabled: boolean) => {
    setPlugins((current) => current.map((item) => (item.id === plugin.id ? { ...item, enabled } : item)))
    const result = await apiCall<{ success: boolean; error?: string }>('POST', `plugins/${plugin.id}/${enabled ? 'enable' : 'disable'}`, {})
    if (!result.success) {
      showToast(result.error || 'Не удалось изменить состояние', 'error')
      void load()
    }
  }
  const toggleMultiRouter = async (enabled: boolean) => {
    const result = await apiCall<{ success: boolean; error?: string }>('PATCH', 'settings', { plugins: { multi_router: enabled } })
    if (result.success) dispatch({ type: 'SET_SETTINGS', settings: { multiRouter: enabled } })
    else showToast(result.error || 'Не удалось сохранить настройку', 'error')
  }
  const edit = async (plugin: Plugin) => {
    const result = await apiCall<{ success: boolean; plugin: Plugin; config: Record<string, unknown> }>('GET', `plugins/${plugin.id}`)
    if (!result.success) {
      showToast('Не удалось открыть плагин', 'error')
      return
    }
    setEditorPackage({ apiVersion: schema.apiVersion, manifest: result.plugin, config: result.config })
    setEditingId(plugin.id)
    setEditorOpen(true)
  }
  const remove = async (plugin: Plugin) => {
    if (!window.confirm(`Удалить плагин «${plugin.name}»?`)) return
    const result = await apiCall<{ success: boolean; error?: string }>('DELETE', `plugins/${plugin.id}`, {})
    if (result.success) {
      setPlugins((current) => current.filter((item) => item.id !== plugin.id))
      showToast('Плагин удалён')
    } else showToast(result.error || 'Не удалось удалить плагин', 'error')
  }
  const duplicate = async (plugin: Plugin) => {
    const result = await apiCall<{ success: boolean; error?: string }>('POST', `plugins/${plugin.id}/duplicate`, {})
    if (result.success) {
      showToast('Копия создана')
      void load()
    } else showToast(result.error || 'Не удалось создать копию', 'error')
  }
  const exportPlugin = async (plugin: Plugin) => {
    const result = await apiCall<{ success: boolean; package: PluginPackage; error?: string }>('GET', `plugins/${plugin.id}/export`)
    if (result.success) downloadJson(`${plugin.id}.xkeen-plugin.json`, result.package)
    else showToast(result.error || 'Не удалось экспортировать плагин', 'error')
  }
  const importPlugin = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      if (file.size > 256 * 1024) throw new Error('Файл плагина превышает 256 КБ')
      const packageValue = JSON.parse(await file.text()) as PluginPackage
      const validation = await apiCall<{ success: boolean; error?: string }>('POST', 'plugins/validate', packageValue)
      if (!validation.success) throw new Error(validation.error || 'Пакет не прошёл проверку')
      const result = await apiCall<{ success: boolean; error?: string }>('POST', 'plugins/import', packageValue)
      if (!result.success) throw new Error(result.error)
      showToast('Плагин импортирован')
      void load()
    } catch (reason) {
      showToast(reason instanceof Error ? reason.message : 'Некорректный файл плагина', 'error')
    }
  }
  const createFromTemplate = async (template: PluginPackage) => {
    setEditorPackage(structuredClone(template))
    setEditingId(undefined)
    setTemplatesOpen(false)
    setEditorOpen(true)
  }
  const openRunner = (plugin: Plugin) => {
    setRunnerPlugin(plugin)
    setRunnerHook(Object.keys(plugin.hooks).includes('run') ? 'run' : (Object.keys(plugin.hooks)[0] ?? ''))
    setRunnerInput('{}')
    setRunnerOutput('')
  }
  const run = async () => {
    if (!runnerPlugin) return
    setRunnerRunning(true)
    setRunnerOutput('Выполняется…')
    try {
      const input = JSON.parse(runnerInput)
      const result = await apiCall<{
        success: boolean
        code?: number
        durationMs?: number
        stdout?: string
        stderr?: string
        error?: string
      }>('POST', `plugins/${runnerPlugin.id}/run`, { hook: runnerHook, input })
      const output = result.success
        ? result.stdout?.trim() || `Завершено, код ${result.code ?? 0}`
        : result.error || result.stderr || 'Ошибка выполнения'
      setRunnerOutput(`${output}${result.durationMs !== undefined ? `\n\nВремя: ${result.durationMs} мс` : ''}`)
    } catch (reason) {
      setRunnerOutput(reason instanceof Error ? reason.message : 'Некорректный JSON')
    } finally {
      setRunnerRunning(false)
    }
  }
  const openLogs = async (plugin: Plugin) => {
    const result = await apiCall<{ success: boolean; events?: PluginEvent[] }>('GET', `plugins/${plugin.id}/logs`)
    setLogsPlugin(plugin)
    setLogs(result.events ?? [])
    setLogsOpen(true)
  }
  const clearLogs = async () => {
    if (!logsPlugin) return
    const result = await apiCall<{ success: boolean; error?: string }>('DELETE', `plugins/${logsPlugin.id}/logs`, {})
    if (result.success) {
      setLogs([])
      showToast('Журнал очищен')
    } else showToast(result.error || 'Не удалось очистить журнал', 'error')
  }

  return (
    <motion.section
      className="xkeen-plugins-page"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22 }}
    >
      <header className="xkeen-plugins-heading">
        <div>
          <span className="xkeen-eyebrow">Расширения XKeen</span>
          <h1>Плагины</h1>
          <p>Создание, импорт, настройка и запуск локальных расширений роутера.</p>
        </div>
        <div className="xkeen-plugins-actions">
          <input
            ref={fileRef}
            type="file"
            accept=".json,.xkeen-plugin.json"
            className="hidden"
            onChange={(event) => void importPlugin(event)}
          />
          <Button variant="outline" onClick={() => fileRef.current?.click()}>
            <IconFileImport /> Импорт
          </Button>
          <Button variant="outline" onClick={() => setTemplatesOpen(true)}>
            <IconTemplate /> Шаблоны
          </Button>
          <Button
            onClick={() => {
              setEditorPackage(undefined)
              setEditingId(undefined)
              setEditorOpen(true)
            }}
          >
            <IconPlus /> Создать
          </Button>
        </div>
      </header>

      <div className="xkeen-plugin-metrics">
        <Card>
          <CardHeader>
            <CardDescription>Установлено</CardDescription>
            <CardTitle>{plugins.length}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Включено</CardDescription>
            <CardTitle>{plugins.filter((item) => item.enabled).length}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Шаблоны</CardDescription>
            <CardTitle>{templates.length}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Plugin API</CardDescription>
            <CardTitle>v{schema.apiVersion}</CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Tabs defaultValue="catalog" className="min-h-0">
        <TabsList>
          <TabsTrigger value="catalog">
            <IconPuzzle /> Каталог
          </TabsTrigger>
          <TabsTrigger value="builtin">
            <IconSettings /> Встроенные
          </TabsTrigger>
          <TabsTrigger value="api">
            <IconApi /> API
          </TabsTrigger>
        </TabsList>
        <TabsContent value="catalog" className="grid gap-4 pt-4">
          <div className="xkeen-plugin-toolbar">
            <label className="xkeen-plugin-search">
              <IconSearch />
              <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Название, ID, категория" />
            </label>
            <Select
              value={filter}
              items={{ all: 'Все плагины', enabled: 'Включённые', disabled: 'Выключенные' }}
              onValueChange={(value) => value && setFilter(value)}
            >
              <SelectTrigger className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Все плагины</SelectItem>
                <SelectItem value="enabled">Включённые</SelectItem>
                <SelectItem value="disabled">Выключенные</SelectItem>
              </SelectContent>
            </Select>
            <Button variant="outline" size="icon" onClick={() => void load()} aria-label="Обновить">
              <IconRefresh />
            </Button>
          </div>
          {loading ? (
            <div className="xkeen-plugin-empty">Загрузка плагинов…</div>
          ) : visible.length === 0 ? (
            <div className="xkeen-plugin-empty">
              <IconBox />
              <h2>{plugins.length ? 'Ничего не найдено' : 'Плагинов пока нет'}</h2>
              <p>
                {plugins.length ? 'Измените запрос или фильтр.' : 'Создайте плагин вручную, импортируйте пакет или используйте шаблон.'}
              </p>
            </div>
          ) : (
            <div className="xkeen-plugin-grid">
              {visible.map((plugin) => (
                <Card key={plugin.id} className="xkeen-plugin-card">
                  <CardHeader>
                    <div className="xkeen-plugin-card-title">
                      <span className="xkeen-plugin-logo">
                        <IconPuzzle />
                      </span>
                      <div className="min-w-0">
                        <CardTitle className="truncate">{plugin.name}</CardTitle>
                        <CardDescription>
                          {plugin.id} · v{plugin.version}
                        </CardDescription>
                      </div>
                      <Switch
                        checked={plugin.enabled}
                        onCheckedChange={(value) => void toggle(plugin, value)}
                        aria-label={`Включить ${plugin.name}`}
                      />
                    </div>
                  </CardHeader>
                  <CardContent className="grid gap-4">
                    <p className="xkeen-plugin-description">{plugin.description || 'Описание не добавлено'}</p>
                    <div className="flex flex-wrap gap-1.5">
                      <Badge variant="outline">{plugin.category || 'other'}</Badge>
                      <Badge variant="outline">{Object.keys(plugin.hooks).length} действий</Badge>
                      {plugin.permissions.slice(0, 3).map((permission) => (
                        <Badge key={permission} variant="secondary">
                          {permission}
                        </Badge>
                      ))}
                    </div>
                    <div className="xkeen-plugin-card-actions">
                      <Button
                        size="sm"
                        disabled={!plugin.enabled || Object.keys(plugin.hooks).length === 0}
                        onClick={() => openRunner(plugin)}
                      >
                        <IconPlayerPlay /> Запустить
                      </Button>
                      <Button size="icon-sm" variant="outline" onClick={() => void edit(plugin)} aria-label="Редактировать">
                        <IconSettings />
                      </Button>
                      <Button size="icon-sm" variant="outline" onClick={() => void openLogs(plugin)} aria-label="Журнал">
                        <IconHistory />
                      </Button>
                      <Button size="icon-sm" variant="outline" onClick={() => void exportPlugin(plugin)} aria-label="Экспорт">
                        <IconDownload />
                      </Button>
                      <Button size="icon-sm" variant="outline" onClick={() => void duplicate(plugin)} aria-label="Создать копию">
                        <IconCopy />
                      </Button>
                      <Button size="icon-sm" variant="outline" onClick={() => void remove(plugin)} aria-label="Удалить">
                        <IconTrash />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>
        <TabsContent value="builtin" className="pt-4">
          <Card>
            <CardHeader>
              <CardTitle>Встроенные возможности</CardTitle>
              <CardDescription>Функции панели, работающие через общий раздел расширений.</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="xkeen-plugin-setting">
                <div>
                  <strong>Несколько роутеров</strong>
                  <p>Сохранение, применение и резервное копирование конфигураций на выбранные роутеры.</p>
                </div>
                <Switch checked={state.settings.multiRouter} onCheckedChange={(value) => void toggleMultiRouter(value)} />
              </div>
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="api" className="pt-4">
          <Card>
            <CardHeader>
              <CardTitle>Plugin API v{schema.apiVersion}</CardTitle>
              <CardDescription>Формат {schema.packageFormat}. Все методы защищены авторизацией панели.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-5">
              {schema.limits && (
                <div>
                  <h3 className="mb-2 font-semibold">Ограничения пакета</h3>
                  <div className="xkeen-plugin-limits">
                    {Object.entries(schema.limits).map(([name, value]) => (
                      <div key={name}>
                        <small>{name}</small>
                        <strong>{Math.round(value / 1024)} КБ</strong>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <div>
                <h3 className="mb-2 font-semibold">Разрешения</h3>
                <div className="flex flex-wrap gap-2">
                  {schema.permissions.map((permission) => (
                    <Badge key={permission} variant="secondary">
                      {permission}
                    </Badge>
                  ))}
                </div>
              </div>
              <div>
                <h3 className="mb-2 font-semibold">Методы</h3>
                <div className="xkeen-api-list">
                  {schema.endpoints.map((endpoint) => (
                    <code key={endpoint}>{endpoint}</code>
                  ))}
                </div>
              </div>
              <Button variant="outline" className="justify-self-start" onClick={() => downloadJson('xkeen-plugin-api-schema.json', schema)}>
                <IconDownload /> Экспорт описания API
              </Button>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <PluginEditor
        open={editorOpen}
        draft={editorPackage}
        editingId={editingId}
        apiVersion={schema.apiVersion}
        permissions={schema.permissions}
        onOpenChange={setEditorOpen}
        onSaved={() => {
          showToast(editingId ? 'Изменения сохранены' : 'Плагин создан')
          void load()
        }}
      />
      <Dialog open={templatesOpen} onOpenChange={setTemplatesOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Шаблоны плагинов</DialogTitle>
            <DialogDescription>Выберите основу, затем настройте название, команды, разрешения и параметры в мастере.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            {templates.map((template) => (
              <button
                type="button"
                key={template.manifest.id}
                className="xkeen-plugin-template"
                onClick={() => void createFromTemplate(template)}
              >
                <span>
                  <IconTemplate />
                </span>
                <strong>{template.manifest.name}</strong>
                <p>{template.manifest.description}</p>
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={logsOpen} onOpenChange={setLogsOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Журнал: {logsPlugin?.name}</DialogTitle>
            <DialogDescription>Последние запуски обработчиков и их вывод.</DialogDescription>
          </DialogHeader>
          <ScrollArea className="max-h-[55dvh]">
            <div className="grid gap-2">
              {logs.length === 0 ? (
                <div className="xkeen-plugin-empty py-10">Запусков пока нет</div>
              ) : (
                logs
                  .slice()
                  .reverse()
                  .map((event, index) => (
                    <div key={`${event.at}-${index}`} className="xkeen-plugin-event">
                      <div>
                        <Badge variant={event.code === 0 ? 'secondary' : 'destructive'}>
                          {event.code === 0 ? <IconCheck /> : `Код ${event.code}`}
                        </Badge>
                        <strong>{event.hook}</strong>
                        <time>{new Date(event.at).toLocaleString('ru-RU')}</time>
                        <span>{event.durationMs} мс</span>
                      </div>
                      {(event.stdout || event.stderr) && <pre>{event.stdout || event.stderr}</pre>}
                    </div>
                  ))
              )}
            </div>
          </ScrollArea>
          <DialogFooter>
            <Button variant="outline" onClick={() => void clearLogs()} disabled={logs.length === 0}>
              <IconTrash /> Очистить журнал
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!runnerPlugin}
        onOpenChange={(open) => {
          if (!open) setRunnerPlugin(undefined)
        }}
      >
        <DialogContent className="xkeen-plugin-runner max-w-2xl">
          <DialogHeader>
            <DialogTitle>Запуск: {runnerPlugin?.name}</DialogTitle>
            <DialogDescription>Выберите обработчик и передайте ему входные данные в JSON. Результат появится ниже.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            <label>
              Обработчик
              <Select
                value={runnerHook}
                items={Object.fromEntries(Object.keys(runnerPlugin?.hooks ?? {}).map((hook) => [hook, hook]))}
                onValueChange={(value) => value && setRunnerHook(value)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.keys(runnerPlugin?.hooks ?? {}).map((hook) => (
                    <SelectItem key={hook} value={hook}>
                      {hook}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label>
              Входные данные
              <Textarea
                className="min-h-32 font-mono text-xs"
                value={runnerInput}
                onChange={(event) => setRunnerInput(event.target.value)}
              />
            </label>
            {runnerOutput && (
              <div className="xkeen-plugin-run-result">
                <div>
                  <IconTerminal2 />
                  <strong>Результат</strong>
                </div>
                <pre>{runnerOutput}</pre>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRunnerPlugin(undefined)}>
              Закрыть
            </Button>
            <Button onClick={() => void run()} disabled={runnerRunning || !runnerHook}>
              <IconPlayerPlay /> {runnerRunning ? 'Выполняется…' : 'Запустить'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </motion.section>
  )
}
