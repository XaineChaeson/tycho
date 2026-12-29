import { Radio as BaseRadio, RadioGroup as BaseRadioGroup } from '@base-ui/react'
import { CircleHelp } from 'lucide-react'
import { useState } from 'react'
import type { Entry } from '../../../contracts/api.ts'
import { api, type ApiError } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, Checkbox, Collapsible, INPUT_CLS, Select } from '../ui/index.ts'

type Prompt = {
  id?: string
  question: string
  header?: string
  isSecret?: boolean
  multiSelect?: boolean
  options?: { label: string; description?: string }[]
}
type SchemaProp = { type: string; enum?: string[]; title?: string; description?: string }
type RequestDetail = {
  questions?: Prompt[]
  requestedSchema?: { properties?: Record<string, SchemaProp>; required?: string[] }
}

export function QuestionCard({ entry, onResolved }: { entry: Entry; onResolved?: () => void }) {
  const { tr } = useLocale()
  const detail = (entry.detail ?? {}) as RequestDetail
  const questions = detail.questions ?? []
  const schemaProps = Object.entries(detail.requestedSchema?.properties ?? {})
  const requiredSet = new Set(detail.requestedSchema?.required ?? [])
  const hasForm = questions.length > 0 || schemaProps.length > 0

  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [customText, setCustomText] = useState<Record<string, string>>({})
  const [schemaVals, setSchemaVals] = useState<Record<string, string>>({})
  const [sending, setSending] = useState(false)
  const [doneText, setDoneText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (doneText) return <p className="m-0 py-1 text-caption text-content-secondary">{doneText}</p>

  const readValues = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const q of questions) {
      const key = q.id || q.question
      const picks = [
        ...(selected[key] ?? []),
        ...((customText[key] ?? '').trim() ? [(customText[key] ?? '').trim()] : []),
      ]
      if (!picks.length) throw new Error(tr('请回答「{0}」', q.header || q.question))
      out[key] = q.multiSelect ? picks : picks[0]
    }
    for (const [key, prop] of schemaProps) {
      const raw = (schemaVals[key] ?? '').trim()
      if (!raw) {
        if (requiredSet.has(key)) throw new Error(tr('请回答「{0}」', prop.title || key))
        continue
      }
      if (prop.type === 'boolean') out[key] = raw === 'true'
      else if (prop.type === 'number' || prop.type === 'integer') out[key] = Number(raw)
      else if (prop.type === 'array' || prop.type === 'object') {
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { throw new Error(`${prop.title || key}: ${tr('JSON 格式无效')}`) }
        if ((prop.type === 'array' && !Array.isArray(parsed)) || (prop.type === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)))) {
          throw new Error(`${prop.title || key}: ${tr('JSON 格式无效')}`)
        }
        out[key] = parsed
      } else {
        out[key] = schemaVals[key] ?? ''
      }
    }
    return out
  }

  const submitChoice = async (optId: string, optLabel: string) => {
    if (sending) return
    const isNeg = /^(cancel|deny|decline|reject|abort|dismiss|no|skip)(?:$|[_-])/i.test(optId)
    try {
      const value = hasForm && !isNeg ? readValues() : undefined
      setSending(true)
      setError(null)
      await api('/api/respond', { topic: entry.topic, request: entry.request, choice: optId, value })
      setDoneText(tr('已提交「{0}」，正在等待原生回执。', optLabel))
      onResolved?.()
    } catch (err) {
      if ((err as ApiError)?.status === 409) {
        setDoneText(tr('该原生请求已处理'))
        onResolved?.()
        return
      }
      setError((err as Error).message)
    } finally {
      setSending(false)
    }
  }

  return (
    <form onSubmit={(e) => e.preventDefault()} className="my-2 flex flex-col gap-3 rounded-card border border-status-warning-stroke bg-card p-3.5 text-ui">
      <div className="flex items-center gap-2 font-semibold text-content">
        <CircleHelp className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <span>{entry.text || tr('原生会话请求')}</span>
      </div>

      {entry.detail != null && (
        <Collapsible title={tr('原生详情')} variant="inline">
          <pre className="m-0 max-h-48 overflow-auto rounded-control border border-border-subtle bg-rail p-2 font-code text-caption text-content">
            {JSON.stringify(entry.detail, null, 2)}
          </pre>
        </Collapsible>
      )}

      {questions.map((q) => {
        const key = q.id || q.question
        const cur = selected[key] ?? []
        const opts = q.options ?? []
        return (
          <div key={key} role="group" aria-label={q.question || q.header || key} className="flex flex-col gap-1.5">
            <div className="font-medium text-content">{q.question || q.header || key}</div>
            {opts.length > 0 && (
              q.multiSelect ? (
                <div className="flex flex-col gap-1">
                  {opts.map((o) => (
                    <Checkbox
                      key={o.label}
                      checked={cur.includes(o.label)}
                      label={o.label}
                      description={o.description}
                      className="w-full rounded-control px-2 py-1 hover:bg-hover"
                      onCheckedChange={(checked) => setSelected((p) => ({
                        ...p,
                        [key]: checked ? [...(p[key] ?? []), o.label] : (p[key] ?? []).filter((x) => x !== o.label),
                      }))}
                    />
                  ))}
                </div>
              ) : (
                <BaseRadioGroup
                  aria-label={q.question || q.header || key}
                  value={cur[0] ?? ''}
                  onValueChange={(val) => {
                    setSelected((p) => ({ ...p, [key]: [String(val)] }))
                    setCustomText((p) => ({ ...p, [key]: '' }))
                  }}
                  className="flex flex-col gap-1"
                >
                  {opts.map((o) => (
                    <label key={o.label} className="flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start gap-2 rounded-control px-2 py-1 text-ui select-none hover:bg-hover cursor-pointer">
                      <BaseRadio.Root value={o.label} className="group/radio mt-0.5 inline-flex shrink-0 items-center justify-center rounded-pill [@media(pointer:coarse)]:-m-2.5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] cursor-pointer">
                        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-pill border border-border-strong bg-input transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui group-data-[checked]/radio:border-accent group-data-[checked]/radio:bg-accent">
                          <BaseRadio.Indicator className="h-1.5 w-1.5 rounded-pill bg-on-accent" />
                        </span>
                      </BaseRadio.Root>
                      <span className="flex min-w-0 flex-col text-left">
                        <span className="text-ui text-content">{o.label}</span>
                        {o.description && <span className="text-caption text-content-secondary">{o.description}</span>}
                      </span>
                    </label>
                  ))}
                </BaseRadioGroup>
              )
            )}
            <input
              type={q.isSecret ? 'password' : 'text'}
              autoComplete={q.isSecret ? 'off' : undefined}
              value={customText[key] ?? ''}
              aria-label={tr('补充说明或自定义回答')}
              placeholder={q.options?.length ? tr('或填写自己的回答') : tr('请输入回答')}
              onChange={(e) => {
                const v = e.target.value
                setCustomText((p) => ({ ...p, [key]: v }))
                if (!q.multiSelect && v) setSelected((p) => ({ ...p, [key]: [] }))
              }}
              className={INPUT_CLS}
            />
          </div>
        )
      })}

      {schemaProps.map(([key, prop]) => (
        prop.enum || prop.type === 'boolean' ? (
          <div key={key} className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{prop.title || key}</span>
            <Select
              ariaLabel={prop.title || key}
              value={schemaVals[key] ?? ''}
              options={[
                { value: '', label: tr('请选择') },
                ...(prop.enum ?? ['true', 'false']).map((v) => ({ value: String(v), label: String(v) })),
              ]}
              onValueChange={(val) => setSchemaVals((p) => ({ ...p, [key]: val }))}
            />
            {prop.description && <small className="text-caption text-content-secondary">{prop.description}</small>}
          </div>
        ) : (
          <label key={key} className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{prop.title || key}</span>
            {prop.type === 'array' || prop.type === 'object' ? (
              <textarea
                rows={3}
                spellCheck={false}
                value={schemaVals[key] ?? ''}
                placeholder={prop.type === 'array' ? '["item"]' : '{"key": "value"}'}
                onChange={(e) => setSchemaVals((p) => ({ ...p, [key]: e.target.value }))}
                className="rounded-control border border-border-strong bg-input p-2 font-code text-caption text-content"
              />
            ) : (
              <input
                type={prop.type === 'number' || prop.type === 'integer' ? 'number' : 'text'}
                step={prop.type === 'integer' ? '1' : 'any'}
                value={schemaVals[key] ?? ''}
                onChange={(e) => setSchemaVals((p) => ({ ...p, [key]: e.target.value }))}
                className={INPUT_CLS}
              />
            )}
            {prop.description && <small className="text-caption text-content-secondary">{prop.description}</small>}
          </label>
        )
      ))}

      <div className="flex flex-wrap items-center gap-2">
        {(entry.options ?? []).length ? (
          (entry.options ?? []).map((opt) => {
            const isNeg = /^(cancel|deny|decline|reject|abort|dismiss|no|skip)(?:$|[_-])/i.test(opt.id)
            const isPos = /^(allow|approve|accept|confirm|ok|yes|proceed)(?:$|[_-])/i.test(opt.id)
            return (
              <Button
                key={opt.id}
                variant={isPos ? 'primary' : isNeg ? 'danger' : 'secondary'}
                disabled={sending}
                title={opt.description}
                onClick={() => void submitChoice(opt.id, opt.label)}
              >
                {sending ? tr('正在提交…') : opt.label}
              </Button>
            )
          })
        ) : (
          <span className="text-caption text-content-secondary">{tr('请在原生会话中处理此请求。')}</span>
        )}
      </div>

      {error && <p role="alert" className="m-0 text-caption text-status-danger-fg">{error}</p>}
    </form>
  )
}
