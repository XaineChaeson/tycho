import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore } from '../../lib/store.ts'
import { TychoLogo } from '../ui/BrandMark.tsx'
import { Button, Checkbox, INPUT_CLS, SegmentedControl } from '../ui/index.ts'

export function LoginGate({ initialError }: { initialError: string }) {
  const { tr, trLabel, lang, setLanguage, fmtDate } = useLocale()
  const [mode, setMode] = useState<'key' | 'code'>('key')
  const [password, setPassword] = useState('')
  const [usePassphrase, setUsePassphrase] = useState(false)
  const [remember, setRemember] = useState(false)
  const [device, setDevice] = useState('')
  const [admission, setAdmission] = useState<{ id: string; code: string; expiresAt: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(initialError)
  const pollRef = useRef(0)

  useEffect(() => { setError(initialError) }, [initialError])
  useEffect(() => () => { clearTimeout(pollRef.current) }, [])
  const stopPoll = () => { clearTimeout(pollRef.current); pollRef.current = 0 }

  const submitKey = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!password || busy) return
    setBusy(true)
    setError('')
    try {
      await api('/api/login', { [usePassphrase ? 'passphrase' : 'secret']: password, remember })
      setPassword('')
      await sessionStore.connect()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const startAdmission = async () => {
    stopPoll()
    setBusy(true)
    setError('')
    try {
      const created = await api<{ id: string; code: string; expiresAt: number }>('/api/admissions', {
        kind: 'browser',
        device: device.trim() || navigator.userAgent.slice(0, 120),
        remember,
      })
      setAdmission(created)
      const poll = async () => {
        try {
          const claim = await api<{ state: string; ok?: boolean }>('/api/admissions/claim', {
            id: created.id,
            code: created.code,
          })
          if (claim.state === 'claimed' || claim.ok) {
            stopPoll()
            await sessionStore.connect()
            return
          }
          if (Date.now() >= created.expiresAt) {
            throw new Error(tr('设备准入已过期或被拒绝，请重新获取。'))
          }
          pollRef.current = window.setTimeout(() => void poll(), 2000)
        } catch (err) {
          stopPoll()
          setError((err as Error).message || tr('设备准入已过期或被拒绝，请重新获取。'))
        }
      }
      pollRef.current = window.setTimeout(() => void poll(), 1500)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const formattedCode = admission
    ? admission.code.length === 6
      ? `${admission.code.slice(0, 3)} ${admission.code.slice(3)}`
      : admission.code
    : ''

  return (
    <div id="gate" className="flex h-dvh w-full items-center justify-center bg-rail p-4">
      <form
        id="login"
        onSubmit={submitKey}
        className="flex w-full max-w-[400px] flex-col gap-4 rounded-panel border border-border bg-panel p-6 shadow-modal"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <TychoLogo size={26} />
            <b className="text-subtitle font-semibold tracking-[var(--tracking-tight)] text-content">tycho</b>
          </div>
          <Button
            variant="ghost"
            size="sm"
            aria-label={tr('切换到英文')}
            onClick={() => setLanguage(lang === 'en' ? 'zh-CN' : 'en')}
          >
            {lang === 'en' ? 'EN' : '中'}
          </Button>
        </div>

        <h1 className="m-0 text-dialog font-semibold text-content">{tr('连接工作台')}</h1>

        <SegmentedControl<'key' | 'code'>
          fullWidth
          ariaLabel={tr('连接工作台')}
          value={mode}
          onValueChange={(m) => { stopPoll(); setMode(m); setError('') }}
          options={[
            { value: 'key', label: tr('密钥登录') },
            { value: 'code', label: tr('6位设备码') },
          ]}
        />

        {mode === 'key' ? (
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('连接密钥')}</span>
              <input
                name="password"
                type="password"
                autoComplete="current-password"
                required
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={INPUT_CLS}
              />
            </label>
            <Checkbox checked={usePassphrase} onCheckedChange={setUsePassphrase} label={tr('使用登录口令')} />
            <Checkbox checked={remember} onCheckedChange={setRemember} label={tr('保持登录 30 天')} />
            <Button type="submit" variant="primary" size="lg" disabled={busy}>
              {tr('连接')}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <input
              name="device"
              autoComplete="off"
              value={device}
              aria-label={tr('设备名称')}
              placeholder={tr('设备名称（可选）')}
              onChange={(e) => setDevice(e.target.value)}
              className={INPUT_CLS}
            />
            <Checkbox checked={remember} onCheckedChange={setRemember} label={tr('保持登录 30 天')} />
            {admission && (
              <div className="flex flex-col items-center gap-1 rounded-card border border-border-subtle bg-subtle p-4 text-center">
                <div className="admission-code font-code text-page font-semibold tracking-[var(--tracking-pin)] text-content tabular">
                  {formattedCode}
                </div>
                <small className="text-caption text-content-secondary">
                  {trLabel(
                    'Approve this device in Settings → Security on a signed-in console',
                    '请在已登录的控制台「设置 → 安全」页批准此设备。',
                  )}
                </small>
                <small className="text-caption text-content-tertiary tabular">
                  {tr('设备码有效至 {0}', fmtDate(admission.expiresAt))}
                </small>
              </div>
            )}
            <Button variant="primary" size="lg" disabled={busy} onClick={() => void startAdmission()}>
              {admission ? tr('重新获取设备码') : tr('获取 6 位设备码')}
            </Button>
          </div>
        )}

        {error && (
          <p
            id="login-error"
            role="alert"
            className="m-0 rounded-control border border-status-danger-stroke bg-status-danger-bg px-3 py-2 text-caption text-status-danger-fg"
          >
            {error}
          </p>
        )}
      </form>
    </div>
  )
}
