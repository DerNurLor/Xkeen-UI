import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { IconAlertCircle, IconChevronDown, IconLogout, IconPlayerPlayFilled, IconPlayerStopFilled, IconSettings } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { apiCall, capitalize, clashFetch } from '../../lib/api'
import { saveConfigRevision } from '../../lib/config-history'
import { bumpDnsRefresh, fetchDnsStatus, getAppState, syncClashApiPort, useAppContext, useDnsStatusStore } from '../../lib/store'
import { DEFAULT_DNS_CONFIG, ensureDnsEnabled, setDnsEnabled } from '../configuration/mihomo/DnsPanel'

async function applyAutoDns(setupFilter: boolean) {
  const configsResult = await apiCall<{ success: boolean; configs?: { file: string; content: string }[] }>('GET', 'configs')
  const yamlConfig = configsResult.success ? configsResult.configs?.find((c) => c.file.endsWith('/config.yaml')) : undefined
  if (!yamlConfig) return
  const configContent = ensureDnsEnabled(yamlConfig.content, DEFAULT_DNS_CONFIG)
  const result = await apiCall<{ success: boolean; error?: string }>('POST', 'dns', {
    config_content: configContent,
    setup_filter: setupFilter,
  })
  if (!result.success) throw new Error(result.error || 'Не удалось сохранить конфигурацию DNS')
  const historyError = await saveConfigRevision(yamlConfig.file, configContent, undefined, yamlConfig.content)
  if (historyError) throw new Error(`Конфигурация DNS сохранена, но история не записана: ${historyError}`)
}

async function persistDnsEnabled(enabled: boolean) {
  const configsResult = await apiCall<{ success: boolean; configs?: { file: string; content: string }[] }>('GET', 'configs')
  const yamlConfig = configsResult.success ? configsResult.configs?.find((c) => c.file.endsWith('/config.yaml')) : undefined
  if (!yamlConfig) return
  const updated = setDnsEnabled(yamlConfig.content, enabled)
  const result = await apiCall<{ success: boolean; error?: string }>('PUT', 'configs', { file: yamlConfig.file, content: updated })
  if (!result.success) throw new Error(result.error || 'Не удалось сохранить конфигурацию DNS')
  const historyError = await saveConfigRevision(yamlConfig.file, updated, undefined, yamlConfig.content)
  if (historyError) throw new Error(`Конфигурация DNS сохранена, но история не записана: ${historyError}`)
}

export function StatusBar({
  onOpenCoreManage,
  onOpenSettings,
  onRefreshStatus,
  onLogout,
}: {
  onOpenCoreManage: () => void
  onOpenSettings: () => void
  onRefreshStatus: () => void
  onLogout: () => void
}) {
  const { state, dispatch, showToast } = useAppContext({ includeSettings: true })
  const { serviceStatus, pendingText, currentCore, isConfigsLoading, settings } = state
  const authEnabled = settings.authEnabled

  const isRunning = serviceStatus === 'running'
  const isPending = serviceStatus === 'pending' || serviceStatus === 'loading'
  const statusLabel = isPending ? pendingText || 'Проверяем VPN…' : isRunning ? 'VPN работает' : 'VPN выключен'
  const coreLabel = currentCore === 'xray' ? 'Xray' : capitalize(currentCore)

  const [dnsWarningOpen, setDnsWarningOpen] = useState(false)
  useEffect(() => {
    if (currentCore === 'mihomo') fetchDnsStatus().catch(() => {})
  }, [currentCore])

  const prevServiceStatusRef = useRef(serviceStatus)
  useEffect(() => {
    const prev = prevServiceStatusRef.current
    prevServiceStatusRef.current = serviceStatus
    if (prev === 'pending' && serviceStatus === 'running' && currentCore === 'mihomo') {
      fetchDnsStatus().catch(() => {})
    }
  }, [serviceStatus, currentCore])

  useEffect(() => {
    const interval = setInterval(() => {
      if (!document.hidden && state.serviceStatus !== 'pending') onRefreshStatus()
    }, 3000)
    return () => clearInterval(interval)
  }, [state.serviceStatus, onRefreshStatus])

  function setPending(text: string) {
    dispatch({
      type: 'SET_SERVICE_STATUS',
      status: 'pending',
      pendingText: text,
    })
  }

  async function startService() {
    setPending('Запуск...')
    const result = await apiCall<any>('POST', 'control', { action: 'start' }).catch((e) => ({
      success: false,
      error: e instanceof Error ? e.message : String(e),
    }))
    showToast(result.success ? 'XKeen запущен' : `${result.output || result.error}`, result.success ? 'success' : 'error')
    if (!result.success) {
      dispatch({ type: 'SET_SERVICE_STATUS', status: 'stopped' })
      onRefreshStatus()
      return
    }
    syncClashApiPort()
    if (settings.autoDns !== 'disabled' && state.currentCore === 'mihomo') {
      try {
        await applyAutoDns(settings.autoDns === 'with_filter')
        const { clashApiPort, clashApiSecret, clashApiUnix } = getAppState()
        await clashFetch(clashApiPort ?? '', 'configs', {
          method: 'PUT',
          secret: clashApiSecret,
          unix: clashApiUnix,
          body: {},
        })
        bumpDnsRefresh()
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        showToast(`XKeen запущен, но авто-включение DNS не удалось: ${msg}`, 'error')
      }
    }
    dispatch({ type: 'SET_SERVICE_STATUS', status: 'running' })
    syncClashApiPort(200)
    onRefreshStatus()
  }

  async function stopService() {
    const cached = useDnsStatusStore.getState().status
    const enabled = currentCore === 'mihomo' && !!cached && cached.dnsOverride && cached.dnsMihomo
    if (enabled) {
      setDnsWarningOpen(true)
      return
    }
    setPending('Остановка...')
    const result = await apiCall<any>('POST', 'control', { action: 'stop' })
    showToast(result.success ? 'XKeen остановлен' : `${result.output || result.error}`, result.success ? 'success' : 'error')
    onRefreshStatus()
  }

  async function disableDnsAndStop() {
    setPending('Остановка...')
    const stopResult = await apiCall<any>('POST', 'control', { action: 'stop' })
    showToast(
      stopResult.success ? 'XKeen остановлен' : `${stopResult.output || stopResult.error}`,
      stopResult.success ? 'success' : 'error'
    )
    if (!stopResult.success) {
      onRefreshStatus()
      return
    }
    try {
      await persistDnsEnabled(false)
      const result = await apiCall<{ success: boolean; error?: string }>('DELETE', 'dns', {})
      if (result.success) {
        showToast('Управление DNS отключено')
      } else {
        showToast(`Ошибка DNS: ${result.error}`, 'error')
      }
    } catch {
      showToast('Ошибка отключения DNS', 'error')
    }
    onRefreshStatus()
  }

  return (
    <>
      <TooltipProvider delayDuration={400}>
        <div data-slot="status-bar" className="xkeen-header-actions">
          <Button
            variant="outline"
            className="xkeen-service-summary"
            data-running={isRunning}
            data-pending={isPending}
            onClick={onOpenCoreManage}
            disabled={isPending || isConfigsLoading}
            aria-haspopup="dialog"
            aria-label={`${statusLabel} · ${coreLabel} — выбрать ядро VPN`}
          >
            <span className="xkeen-service-dot" aria-hidden="true" />
            <span className="xkeen-service-copy">
              <strong>{statusLabel}</strong>
              <small>{coreLabel}</small>
            </span>
            <IconChevronDown data-icon="inline-end" aria-hidden="true" className="text-muted-foreground" />
          </Button>

          {!isConfigsLoading && (
            <Tooltip>
              <TooltipTrigger
                render={
                  isRunning ? (
                    <Button
                      variant="outline"
                      size="icon-sm"
                      className="xkeen-service-control text-destructive hover:text-destructive/80"
                      onClick={stopService}
                      disabled={isPending}
                      aria-label="Остановить VPN"
                    >
                      {isPending ? <Spinner className="size-3.5" /> : <IconPlayerStopFilled className="size-3.5" />}
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="icon-sm"
                      className="xkeen-service-control text-emerald-500"
                      onClick={startService}
                      disabled={isPending}
                      aria-label="Запустить VPN"
                    >
                      {isPending ? <Spinner className="size-3.5" /> : <IconPlayerPlayFilled className="size-3.5" />}
                    </Button>
                  )
                }
              />
              <TooltipContent>{isRunning ? 'Остановить VPN' : 'Запустить VPN'}</TooltipContent>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button variant="ghost" size="icon-sm" onClick={onOpenSettings} aria-label="Настройки">
                  <IconSettings className="size-4.5" />
                </Button>
              }
            />
            <TooltipContent>Настройки</TooltipContent>
          </Tooltip>

          {authEnabled && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button variant="ghost" size="icon-sm" onClick={onLogout} aria-label="Выйти">
                    <IconLogout className="size-4.5" />
                  </Button>
                }
              />
              <TooltipContent>Выйти</TooltipContent>
            </Tooltip>
          )}
        </div>
      </TooltipProvider>

      <AlertDialog open={dnsWarningOpen} onOpenChange={setDnsWarningOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <IconAlertCircle size={18} className="text-amber-400" /> Внимание
            </AlertDialogTitle>
            <AlertDialogDescription>После остановки XKeen будет отключено управление DNS. Продолжить?</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDnsWarningOpen(false)}>Отмена</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setDnsWarningOpen(false)
                disableDnsAndStop()
              }}
            >
              Продолжить
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
