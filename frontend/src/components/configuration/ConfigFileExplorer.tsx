import {
  IconChevronDown,
  IconChevronRight,
  IconFileText,
  IconFolder,
  IconFolderOpen,
  IconFolders,
  IconLock,
  IconRefresh,
  IconSearch,
  IconX,
} from '@tabler/icons-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiCall } from '../../lib/api'
import { cn } from '../../lib/utils'
import { Input } from '../ui/input'

type ExplorerEntry = {
  name: string
  path: string
  kind: 'directory' | 'file'
}

type ExplorerRoot = {
  name: string
  path: string
}

type ExplorerResponse = {
  success: boolean
  error?: string
  roots?: ExplorerRoot[]
  entries?: ExplorerEntry[]
}

interface Props {
  activeFile?: string
  onOpenFile: (path: string) => void
  onError: (message: string) => void
}

export function ConfigFileExplorer({ activeFile, onOpenFile, onError }: Props) {
  const [roots, setRoots] = useState<ExplorerRoot[]>([])
  const [children, setChildren] = useState<Record<string, ExplorerEntry[]>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')

  const loadDirectory = useCallback(
    async (path: string) => {
      setLoading((current) => new Set(current).add(path))
      const result = await apiCall<ExplorerResponse>('GET', `config-files?path=${encodeURIComponent(path)}`)
      setLoading((current) => {
        const next = new Set(current)
        next.delete(path)
        return next
      })
      if (!result.success) {
        onError(result.error || 'Не удалось открыть папку')
        return
      }
      if (result.roots) setRoots(result.roots)
      setChildren((current) => ({ ...current, [path]: result.entries ?? [] }))
    },
    [onError]
  )

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const result = await apiCall<ExplorerResponse>('GET', 'config-files')
      if (cancelled) return
      if (!result.success || !result.roots) {
        onError(result.error || 'Не удалось загрузить файлы')
        return
      }
      setRoots(result.roots)
      const opened = new Set(result.roots.map((root) => root.path))
      setExpanded(opened)
      setChildren((current) => ({ ...current, [result.roots![0].path]: result.entries ?? [] }))
      await Promise.all(result.roots.slice(1).map((root) => loadDirectory(root.path)))
    })()
    return () => {
      cancelled = true
    }
  }, [loadDirectory, onError])

  const toggleDirectory = useCallback(
    (path: string) => {
      setExpanded((current) => {
        const next = new Set(current)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        return next
      })
      if (!children[path]) void loadDirectory(path)
    },
    [children, loadDirectory]
  )

  const refresh = useCallback(() => {
    for (const path of expanded) void loadDirectory(path)
  }, [expanded, loadDirectory])

  const normalizedQuery = query.trim().toLowerCase()
  const visibleRoots = useMemo(() => {
    if (!normalizedQuery) return roots
    return roots.filter((root) => {
      if (root.name.toLowerCase().includes(normalizedQuery)) return true
      return (children[root.path] ?? []).some((entry) => `${entry.name} ${entry.path}`.toLowerCase().includes(normalizedQuery))
    })
  }, [children, normalizedQuery, roots])

  const renderEntry = (entry: ExplorerEntry, depth: number) => {
    const isDirectory = entry.kind === 'directory'
    const isExpanded = expanded.has(entry.path)
    const isLoading = loading.has(entry.path)
    const childEntries = children[entry.path] ?? []
    const visibleChildren = normalizedQuery
      ? childEntries.filter((child) => child.kind === 'directory' || `${child.name} ${child.path}`.toLowerCase().includes(normalizedQuery))
      : childEntries
    if (normalizedQuery && !isDirectory && !`${entry.name} ${entry.path}`.toLowerCase().includes(normalizedQuery)) return null
    return (
      <div key={entry.path}>
        <button
          type="button"
          title={entry.path}
          className={cn(
            'text-muted-foreground hover:bg-muted/60 hover:text-foreground flex h-8 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-[13px] transition-colors',
            depth === 0 && isDirectory && 'text-foreground font-medium',
            activeFile === entry.path && 'bg-primary/10 text-foreground ring-primary/20 ring-1'
          )}
          style={{ paddingLeft: `${8 + depth * 14}px` }}
          onClick={() => (isDirectory ? toggleDirectory(entry.path) : onOpenFile(entry.path))}
        >
          {isDirectory ? (
            <>
              {isExpanded ? (
                <IconChevronDown size={14} className="text-muted-foreground" />
              ) : (
                <IconChevronRight size={14} className="text-muted-foreground" />
              )}
              {isExpanded ? (
                <IconFolderOpen size={16} className="shrink-0 text-amber-500/90" />
              ) : (
                <IconFolder size={16} className="shrink-0 text-amber-500/90" />
              )}
            </>
          ) : (
            <>
              <span className="w-3.5 shrink-0" />
              <IconFileText size={16} className="text-primary/80 shrink-0" />
            </>
          )}
          <span className="truncate">{entry.name}</span>
          {isLoading && <span className="ml-auto animate-pulse text-[10px]">•••</span>}
        </button>
        {isDirectory && (isExpanded || normalizedQuery) && visibleChildren.map((child) => renderEntry(child, depth + 1))}
      </div>
    )
  }

  return (
    <aside className="xkeen-config-explorer absolute inset-y-4 left-4 z-10 flex w-56 flex-col overflow-hidden md:w-60">
      <div className="border-border flex shrink-0 items-center justify-between border-b px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-sky-400/10 text-sky-400">
            <IconFolders size={16} />
          </span>
          <div className="min-w-0">
            <div className="text-foreground truncate text-[13px] font-semibold">Конфигурация</div>
            <div className="text-muted-foreground text-[10px]">Xray и XKeen · {roots.length} раздела</div>
          </div>
        </div>
        <button
          type="button"
          className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-7 place-items-center rounded-md transition-colors"
          title="Обновить дерево"
          onClick={refresh}
        >
          <IconRefresh size={15} />
        </button>
      </div>
      <div className="border-border border-b p-2">
        <div className="relative">
          <IconSearch className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2" size={14} />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-8 pr-8 pl-8 text-xs"
            placeholder="Найти файл"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 grid size-5 -translate-y-1/2 place-items-center"
              aria-label="Очистить поиск"
            >
              <IconX size={13} />
            </button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1 scrollbar-thin overflow-auto p-1.5">
        {visibleRoots.map((root) =>
          renderEntry(
            {
              name: root.name,
              path: root.path,
              kind: 'directory',
            },
            0
          )
        )}
        {visibleRoots.length === 0 && <div className="text-muted-foreground px-3 py-8 text-center text-xs">Файлы не найдены</div>}
      </div>
      <div className="text-muted-foreground border-border bg-muted/10 flex items-start gap-1.5 border-t px-3 py-2 text-[11px] leading-tight">
        <IconLock size={13} className="mt-px shrink-0" />
        <span>Только текстовые файлы Xray и Xkeen</span>
      </div>
    </aside>
  )
}
