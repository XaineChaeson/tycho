import { useQuery, useQueryClient } from '@tanstack/react-query'
import { MoonStar, Send } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import {
  Button, ErrorState, Lozenge, SettingRow, SettingsGroup, SkeletonCard, StatusDot, Switch,
  TimezoneSelect, toast,
} from '../ui/index.ts'
import { Field, INPUT_CLS } from './shared.tsx'

type DndCfg = {
  enabled: boolean
  start: string
  end: string
  utcOffsetMinutes?: number
  tz?: string
  digestWindowMs?: number
  allowUrgent?: boolean
}
type DndReply = {
  config: DndCfg
  quiet: boolean
  pending: { key: string; items: { id: string }[] }[]
}

const fmtZone = (c: DndCfg) =>
  c.tz ||
  (!(c.utcOffsetMinutes ?? 0)
    ? 'UTC'
    : `UTC${c.utcOffsetMinutes! > 0 ? '+' : '-'}${Math.floor(Math.abs(c.utcOffsetMinutes!) / 60)}${
        Math.abs(c.utcOffsetMinutes!) % 60
          ? `:${String(Math.abs(c.utcOffsetMinutes!) % 60).padStart(2, '0')}`
          : ''
      }`)

export function NotificationsTab() {
  const { tr } = useLocale()
  const qc = useQueryClient()
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['im-dnd'],
    queryFn: () => api<DndReply>('/api/im/dnd'),
  })

  const [f, setF] = useState({
    enabled: false,
    allowUrgent: true,
    start: '22:00',
    end: '08:00',
    tz: 'UTC',
    digestMin: '0',
  })
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!data?.config) return
    const c = data.config
    setF({
      enabled: Boolean(c.enabled),
      allowUrgent: c.allowUrgent !== false,
      start: c.start || '22:00',
      end: c.end || '08:00',
      tz: fmtZone(c),
      digestMin: String(Math.round((c.digestWindowMs ?? 0) / 60000)),
    })
  }, [data])

  if (isLoading) return <SkeletonCard rows={3} />
  if (error) return <ErrorState message={(error as Error).message} onRetry={() => void refetch()} />
  if (!data) return null

  const run = async (payload: object, msg: (r: any) => string) => {
    setBusy(true)
    try {
      const r = await api('/api/im/dnd', payload)
      toast({ title: msg(r), tone: 'success' })
      await qc.invalidateQueries({ queryKey: ['im-dnd'] })
    } catch (e) {
      toast(e as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsGroup
      icon={<MoonStar className="h-4 w-4" />}
      title={tr('免打扰与摘要')}
      description={`${f.start} – ${f.end} · ${f.tz || 'UTC'}`}
      badge={
        <StatusDot
          tone={data.quiet ? 'warn' : data.config.enabled ? 'ok' : 'muted'}
          label={data.quiet ? tr('当前免打扰中') : data.config.enabled ? tr('已启用') : tr('未启用')}
        />
      }
      actions={
        data.pending.length > 0 ? (
          <>
            <Lozenge tone="warning">{tr('待发摘要 {0} 组', data.pending.length)}</Lozenge>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(
                  { action: 'flush', force: true },
                  (r) => tr('已发送 {0} 组摘要', r?.flushed ?? 0),
                )
              }
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tr('立即发送摘要')}</span>
            </Button>
          </>
        ) : undefined
      }
      footer={
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() =>
            void run(
              {
                enabled: f.enabled,
                start: f.start,
                end: f.end,
                tz: f.tz.trim() || 'UTC',
                allowUrgent: f.allowUrgent,
                digestWindowMs: Math.max(0, Math.min(1440, Math.round(Number(f.digestMin || 0)))) * 60000,
              },
              () => tr('已保存免打扰设置'),
            )
          }
        >
          {tr('保存免打扰设置')}
        </Button>
      }
    >
      <SettingRow label={tr('启用免打扰时段')}>
        <Switch
          ariaLabel={tr('启用免打扰时段')}
          checked={f.enabled}
          onCheckedChange={(enabled) => setF((p) => ({ ...p, enabled }))}
        />
      </SettingRow>
      <SettingRow label={tr('允许紧急报警突破免打扰')}>
        <Switch
          ariaLabel={tr('允许紧急报警突破免打扰')}
          checked={f.allowUrgent}
          onCheckedChange={(allowUrgent) => setF((p) => ({ ...p, allowUrgent }))}
        />
      </SettingRow>
      <div className="grid grid-cols-1 gap-3.5 p-4 sm:grid-cols-2">
        <Field label={tr('开始时间')}>
          <input
            type="time"
            value={f.start}
            onChange={(e) => setF((p) => ({ ...p, start: e.target.value }))}
            className={INPUT_CLS}
          />
        </Field>
        <Field label={tr('结束时间')}>
          <input
            type="time"
            value={f.end}
            onChange={(e) => setF((p) => ({ ...p, end: e.target.value }))}
            className={INPUT_CLS}
          />
        </Field>
        <div className="flex flex-col gap-1">
          <span className="text-caption font-medium text-content-secondary">{tr('时区')}</span>
          <TimezoneSelect
            ariaLabel={tr('时区')}
            value={f.tz}
            onValueChange={(tz) => setF((p) => ({ ...p, tz }))}
          />
        </div>
        <Field label={tr('摘要聚合窗口（分钟）')}>
          <input
            type="number"
            min={0}
            max={1440}
            value={f.digestMin}
            onChange={(e) => setF((p) => ({ ...p, digestMin: e.target.value }))}
            className={INPUT_CLS}
          />
        </Field>
      </div>
    </SettingsGroup>
  )
}
