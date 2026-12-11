import faviconUrl from '@/assets/favicon.png'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupText } from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'
import { showToast } from '@/lib/store'
import { IconArrowRight, IconEye, IconEyeOff, IconLock } from '@tabler/icons-react'
import { useState } from 'react'

interface LoginFormProps {
  mode: 'login' | 'setup' | 'change'
  onAuth: (password?: string) => void
  initialCurrentPassword?: string
}

export function LoginForm({ mode, onAuth, initialCurrentPassword = '' }: LoginFormProps) {
  const [password, setPassword] = useState(initialCurrentPassword)
  const [newPassword, setNewPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [visible, setVisible] = useState(false)
  const [remember, setRemember] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.SyntheticEvent) => {
    e.preventDefault()
    const requestedPassword = mode === 'change' ? newPassword : password
    if (!password || !requestedPassword) return
    if (mode !== 'login' && requestedPassword !== confirmation) {
      setInvalid(true)
      showToast('Пароли не совпадают', 'error')
      return
    }
    setLoading(true)
    setInvalid(false)
    try {
      const endpoint = mode === 'setup' ? '/api/auth/setup' : mode === 'change' ? '/api/auth/password' : '/api/auth/login'
      const body = mode === 'change' ? { current_password: password, new_password: newPassword } : { password, remember }
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'same-origin',
      })
      const data = await res.json()
      if (data.success) {
        onAuth(mode === 'login' ? password : undefined)
      } else {
        setInvalid(true)
        showToast(data.error ?? 'Ошибка', 'error')
      }
    } catch {
      showToast('Ошибка соединения', 'error')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="bg-muted dark:bg-background flex min-h-dvh items-center justify-center p-4">
      <div className="bg-card ring-foreground/10 mx-auto w-full max-w-md space-y-6 rounded-2xl border p-6 shadow-lg">
        <div className="space-y-2 text-left">
          <div className="flex items-center gap-3">
            <img src={faviconUrl} alt="XKeen UI" className="size-9" />
            <h1 className="text-3xl font-semibold">XKeen UI</h1>
          </div>
          <p className="text-muted-foreground pt-1 text-sm text-pretty">
            {mode === 'setup'
              ? 'Установите пароль для доступа к панели'
              : mode === 'change'
                ? 'Смените первоначальный пароль, чтобы продолжить'
                : 'Введите пароль для входа'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-5">
          <FieldGroup>
            <Field data-invalid={invalid || undefined}>
              <FieldLabel htmlFor="password">{mode === 'change' ? 'Текущий пароль' : 'Пароль'}</FieldLabel>
              <InputGroup>
                <InputGroupAddon className="pl-2.5">
                  <InputGroupText className="text-muted-foreground/80">
                    <IconLock size={16} aria-hidden="true" />
                  </InputGroupText>
                </InputGroupAddon>
                <InputGroupInput
                  id="password"
                  placeholder="Введите пароль..."
                  type={visible ? 'text' : 'password'}
                  minLength={5}
                  maxLength={128}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value)
                    setInvalid(false)
                  }}
                  aria-invalid={invalid || undefined}
                  autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
                  autoFocus={!initialCurrentPassword}
                  required
                />
                <InputGroupAddon align="inline-end" className="pr-2.5">
                  <InputGroupButton
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    onClick={() => setVisible((v) => !v)}
                    aria-label={visible ? 'Скрыть пароль' : 'Показать пароль'}
                    aria-pressed={visible}
                    className="text-muted-foreground/80 hover:text-foreground"
                  >
                    {visible ? <IconEyeOff size={16} aria-hidden="true" /> : <IconEye size={16} aria-hidden="true" />}
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            </Field>
            {mode === 'change' && (
              <Field data-invalid={invalid || undefined}>
                <FieldLabel htmlFor="new-password">Новый пароль</FieldLabel>
                <InputGroup>
                  <InputGroupAddon className="pl-2.5">
                    <InputGroupText className="text-muted-foreground/80">
                      <IconLock size={16} aria-hidden="true" />
                    </InputGroupText>
                  </InputGroupAddon>
                  <InputGroupInput
                    id="new-password"
                    placeholder="Новый пароль..."
                    type={visible ? 'text' : 'password'}
                    minLength={5}
                    maxLength={128}
                    value={newPassword}
                    onChange={(e) => {
                      setNewPassword(e.target.value)
                      setInvalid(false)
                    }}
                    aria-invalid={invalid || undefined}
                    autoComplete="new-password"
                    autoFocus={Boolean(initialCurrentPassword)}
                    required
                  />
                </InputGroup>
              </Field>
            )}
            {mode !== 'login' && (
              <Field data-invalid={invalid || undefined}>
                <FieldLabel htmlFor="password-confirmation">Повторите пароль</FieldLabel>
                <InputGroup>
                  <InputGroupAddon className="pl-2.5">
                    <InputGroupText className="text-muted-foreground/80">
                      <IconLock size={16} aria-hidden="true" />
                    </InputGroupText>
                  </InputGroupAddon>
                  <InputGroupInput
                    id="password-confirmation"
                    placeholder="Повторите пароль..."
                    type={visible ? 'text' : 'password'}
                    minLength={5}
                    maxLength={128}
                    value={confirmation}
                    onChange={(e) => {
                      setConfirmation(e.target.value)
                      setInvalid(false)
                    }}
                    aria-invalid={invalid || undefined}
                    autoComplete="new-password"
                    required
                  />
                </InputGroup>
              </Field>
            )}
          </FieldGroup>

          {mode === 'login' && (
            <div className="flex items-center gap-2">
              <Checkbox id="remember" checked={remember} onCheckedChange={(v) => setRemember(!!v)} />
              <Label htmlFor="remember">Запомнить меня</Label>
            </div>
          )}

          <Button type="submit" className="w-full" disabled={loading}>
            {loading ? '...' : mode === 'setup' ? 'Установить пароль' : mode === 'change' ? 'Сменить пароль' : 'Войти'}
            {!loading && <IconArrowRight size={16} />}
          </Button>
        </form>
      </div>
    </div>
  )
}
