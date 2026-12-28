import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { Project, Topic } from '../../../contracts/api.ts'
import { api, randomId } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import {
  Button, Collapsible, Dialog, ErrorState, IdChip, LoadingState, Lozenge,
  PageHeader, Select, SettingsGroup, cn, toast, type StatusTone,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, TEXTAREA_CLS, useConfirm } from '../settings/shared.tsx'

type Note = { id: string; kind: string; text: string; at: number; ref?: string; by: string }
type Work = {
  id: string
  name: string
  project: string
  topic?: string
  notes: Note[]
  state: string
  version: number
  at: number
  holder?: string
  scope?: string
  acceptance?: string
  verdict?: string
}
type Continuity = {
  text: string
  truncated?: boolean
  onDemand?: { label: string }[]
  receipted?: { state?: string }[]
}
type WorkModal =
  | { kind: 'create'; name: string; text: string; topic: string }
  | { kind: 'note'; work: Work; title: string; action: string; ref?: string; text: string }
  | { kind: 'rename'; work: Work; name: string }
  | { kind: 'bind'; work: Work; topic: string }
  | { kind: 'cont'; topic: Topic; text: string; truncated?: boolean; unresolved?: boolean; onDemand?: string[] }

const toneOf = (s: string): StatusTone => (
  s === 'done' ? 'success' : s === 'active' ? 'info' : s === 'paused' ? 'warning' : s === 'cancelled' ? 'danger' : 'neutral'
)

export function WorkView({ project, compact }: { project: Project; compact?: boolean }) {
  const { tr, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const q = useQuery({
    queryKey: ['work', project.id],
    queryFn: () => api<Work[]>(`/api/work?project=${encodeURIComponent(project.id)}`),
  })
  const threads = state.topics.filter((t) => t.project === project.id && !t.archived)
  const [modal, setModal] = useState<WorkModal | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const refresh = () => qc.invalidateQueries({ queryKey: ['work', project.id] })
  const act = async (w: Work, action: string, extra: Record<string, unknown> = {}) => {
    try {
      await api('/api/work', { project: w.project, id: w.id, action, version: w.version, ...extra })
      await refresh()
    } catch (e) {
      toast(e as Error)
    }
  }
  const openModal = (m: WorkModal) => { setErr(null); setModal(m) }
  const openContinuity = async (t: Topic) => {
    try {
      const p = await api<Continuity>(`/api/continuity?topic=${encodeURIComponent(t.id)}`)
      openModal({
        kind: 'cont',
        topic: t,
        text: p.text,
        truncated: p.truncated,
        unresolved: (p.receipted ?? []).some((r) => r.state === 'unconfirmed' || r.state === 'failed'),
        onDemand: p.onDemand?.map((o) => o.label),
      })
    } catch (e) {
      toast(e as Error)
    }
  }

  const submit = async () => {
    if (!modal) return
    setBusy(true)
    setErr(null)
    try {
      if (modal.kind === 'create') {
        await api('/api/work', {
          action: 'create',
          name: modal.name.trim(),
          text: modal.text,
          project: project.id,
          topic: modal.topic || undefined,
        })
      } else if (modal.kind === 'note') {
        await api('/api/work', {
          project: modal.work.project,
          id: modal.work.id,
          action: modal.action,
          version: modal.work.version,
          text: modal.text,
          ref: modal.ref,
        })
      } else if (modal.kind === 'rename') {
        await api('/api/work', {
          project: modal.work.project,
          id: modal.work.id,
          action: 'rename',
          version: modal.work.version,
          name: modal.name.trim(),
        })
      } else if (modal.kind === 'bind') {
        await api('/api/work', {
          project: modal.work.project,
          id: modal.work.id,
          version: modal.work.version,
          ...(modal.topic ? { action: 'bind', topic: modal.topic } : { action: 'unbind' }),
        })
      } else {
        await api('/api/send', {
          topic: modal.topic.id,
          id: randomId(),
          text: modal.text,
          revision: modal.topic.revision ?? 0,
        })
        const t = modal.topic
        setModal(null)
        navigateProject(t.project, t.id, 'chat')
        return
      }
      setModal(null)
      await refresh()
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const stateLabel = (s: string) => ({
    open: tr('未接手'),
    active: tr('进行中'),
    done: tr('已完成'),
    cancelled: tr('已取消'),
    paused: tr('已暂停'),
  }[s] ?? s)
  const works = [...(q.data ?? [])].sort((a, b) => b.at - a.at)
  const canSubmit = modal?.kind === 'create'
    ? Boolean(modal.name.trim() && modal.text.trim())
    : modal?.kind === 'note'
      ? Boolean(modal.text.trim())
      : modal?.kind === 'rename'
        ? Boolean(modal.name.trim())
        : true

  return (
    <div className={cn('@container mx-auto flex w-full max-w-[1040px] flex-col gap-5', compact ? 'px-3 py-4' : 'px-4 py-6 sm:px-6')}>
      <PageHeader
        title={tr('工作记录')}
        actions={
          <Button size="sm" variant="primary" onClick={() => openModal({ kind: 'create', name: '', text: '', topic: '' })}>
            {tr('新建工作')}
          </Button>
        }
      />

      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
      ) : (
        <>
          {works.length === 0 ? (
            <div className="rounded-card border border-border bg-card px-4 py-4 text-caption text-content-secondary">
              {tr('尚无工作记录')}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {works.map((w) => {
                const retired = new Set(w.notes.map((n) => n.ref))
                const linked = threads.find((t) => t.id === w.topic)
                const done = w.state === 'done' || w.state === 'cancelled'
                return (
                  <section key={w.id} className="flex flex-col gap-3 rounded-card border border-border bg-card p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="m-0 text-subtitle font-semibold text-content">{w.name}</h2>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {w.holder && <Lozenge tone="info">{`${tr('负责人')}: ${w.holder}`}</Lozenge>}
                        <Lozenge tone={toneOf(w.state)}>{stateLabel(w.state)}</Lozenge>
                      </div>
                    </div>

                    {(w.scope || w.acceptance || w.verdict) && (
                      <div className="grid grid-cols-1 gap-2 @[560px]:grid-cols-3">
                        {w.scope && (
                          <div className="min-w-0 rounded-control bg-subtle px-3 py-2">
                            <div className="text-caption text-content-secondary">{tr('范围')}</div>
                            <div className="break-words text-ui text-content">{w.scope}</div>
                          </div>
                        )}
                        {w.acceptance && (
                          <div className="min-w-0 rounded-control bg-subtle px-3 py-2">
                            <div className="text-caption text-content-secondary">{tr('验收标准')}</div>
                            <div className="break-words text-ui text-content">{w.acceptance}</div>
                          </div>
                        )}
                        {w.verdict && (
                          <div className="min-w-0 rounded-control bg-subtle px-3 py-2">
                            <div className="text-caption text-content-secondary">{tr('结论')}</div>
                            <div className="break-words text-ui text-content">{w.verdict}</div>
                          </div>
                        )}
                      </div>
                    )}

                    <Collapsible title={tr('{0} 条原文和进度', w.notes.length)} variant="inline">
                      <div className="flex flex-col divide-y divide-border-subtle">
                        {w.notes.map((n) => {
                          const valid = !retired.has(n.id)
                          return (
                            <div key={n.id} className="flex flex-col gap-1 py-2">
                              <div className="text-caption text-content-secondary tabular">
                                {`${fmtDate(n.at)} · ${n.by}${valid ? '' : ` · ${tr('已失效')}`}`}
                              </div>
                              <p className={cn('m-0 text-ui', valid ? 'text-content' : 'text-content-tertiary line-through')}>
                                {n.text}
                              </p>
                              {valid && ['request', 'revision'].includes(n.kind) && (
                                <div className="flex items-center gap-1.5 pt-1">
                                  <Button
                                    size="sm"
                                    onClick={() => openModal({
                                      kind: 'note',
                                      work: w,
                                      title: tr('更正要求'),
                                      action: 'revision',
                                      ref: n.id,
                                      text: n.text,
                                    })}
                                  >
                                    {tr('更正')}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="danger"
                                    onClick={() => ask({
                                      title: tr('撤回要求'),
                                      desc: tr('撤回这条要求？历史记录将保留。'),
                                      label: tr('撤回'),
                                      danger: true,
                                      run: () => act(w, 'withdraw', { ref: n.id }),
                                    })}
                                  >
                                    {tr('撤回')}
                                  </Button>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </Collapsible>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {linked && (
                        <Button size="sm" variant="primary" onClick={() => navigateProject(linked.project, linked.id, 'chat')}>
                          {tr('打开话题')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        disabled={!threads.length && !w.topic}
                        onClick={() => openModal({ kind: 'bind', work: w, topic: w.topic ?? (threads[0]?.id ?? '') })}
                      >
                        {tr('关联话题')}
                      </Button>
                      {w.topic && <Button size="sm" onClick={() => void act(w, 'unbind')}>{tr('解除关联话题')}</Button>}
                      <Button size="sm" onClick={() => openModal({ kind: 'rename', work: w, name: w.name })}>{tr('重命名')}</Button>
                      {w.state === 'open' && <Button size="sm" onClick={() => void act(w, 'claim')}>{tr('接手')}</Button>}
                      {w.holder && (
                        <>
                          <Button size="sm" onClick={() => void act(w, 'release')}>{tr('交还')}</Button>
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => ask({
                              title: tr('确认强制回收接手权'),
                              desc: tr('强制释放「{0}」的当前接手租约？仅在原接手方失联时使用。', w.name),
                              label: tr('强制回收'),
                              danger: true,
                              run: () => act(w, 'forceRecover'),
                            })}
                          >
                            {tr('强制回收')}
                          </Button>
                        </>
                      )}
                      {done || w.state === 'paused' ? (
                        <Button size="sm" onClick={() => void act(w, 'resume')}>{tr('恢复')}</Button>
                      ) : (
                        <>
                          <Button size="sm" onClick={() => void act(w, 'pause')}>{tr('暂停')}</Button>
                          <Button size="sm" onClick={() => openModal({ kind: 'note', work: w, title: tr('补充要求'), action: 'request', text: '' })}>
                            {tr('补充')}
                          </Button>
                          <Button size="sm" onClick={() => openModal({ kind: 'note', work: w, title: tr('记录进度'), action: 'progress', text: '' })}>
                            {tr('记录进度')}
                          </Button>
                          <Button size="sm" onClick={() => openModal({ kind: 'note', work: w, title: tr('记录报告'), action: 'report', text: '' })}>
                            {tr('报告')}
                          </Button>
                          <Button size="sm" variant="primary" onClick={() => void act(w, 'complete')}>{tr('完成')}</Button>
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => ask({
                              title: tr('确认取消工作'),
                              desc: tr('取消「{0}」？历史记录将保留，可随时恢复。', w.name),
                              label: tr('取消工作'),
                              danger: true,
                              run: () => act(w, 'cancel'),
                            })}
                          >
                            {tr('取消工作')}
                          </Button>
                        </>
                      )}
                    </div>
                  </section>
                )
              })}
            </div>
          )}

          <SettingsGroup title={tr('原生会话')}>
            {threads.length === 0 ? (
              <div className="px-4 py-4 text-caption text-content-secondary">{tr('暂无对话')}</div>
            ) : (
              threads.map((t) => {
                const prev = threads.find((x) => x.id === t.from)
                return (
                  <div key={t.id} className="flex flex-col gap-2 px-4 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-content">{t.name}</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button size="sm" onClick={() => navigateProject(t.project, t.id, 'chat')}>{tr('查看对话')}</Button>
                        {prev && (
                          <>
                            <Button size="sm" onClick={() => navigateProject(prev.project, prev.id, 'chat')}>{tr('返回原话题')}</Button>
                            <Button size="sm" onClick={() => void openContinuity(t)}>{tr('预览交接内容')}</Button>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-caption text-content-secondary">
                      <span>{t.driver}</span>
                      {t.thread ? <IdChip id={t.thread} /> : <Lozenge tone="neutral">{tr('尚未绑定')}</Lozenge>}
                      <code className="font-code text-content-secondary break-all">{t.cwd}</code>
                    </div>
                  </div>
                )
              })
            )}
          </SettingsGroup>
        </>
      )}

      <Dialog
        open={Boolean(modal)}
        onOpenChange={(o) => { if (!o) setModal(null) }}
        title={
          modal?.kind === 'create'
            ? tr('记录工作')
            : modal?.kind === 'note'
              ? modal.title
              : modal?.kind === 'rename'
                ? tr('重命名工作')
                : modal?.kind === 'bind'
                  ? tr('关联已有话题')
                  : modal
                    ? tr('交接到「{0}」', modal.topic.name)
                    : ''
        }
        size={modal?.kind === 'cont' ? 'lg' : 'md'}
        error={err}
        footer={
          <>
            <Button disabled={busy} onClick={() => setModal(null)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
              {modal?.kind === 'cont' ? tr('发送交接内容') : tr('保存')}
            </Button>
          </>
        }
      >
        {modal?.kind === 'create' && (
          <div className="flex flex-col gap-3">
            <Field label={tr('名称')}>
              <input
                value={modal.name}
                onChange={(e) => setModal((p) => (p?.kind === 'create' ? { ...p, name: e.target.value } : p))}
                placeholder={tr('工作名称')}
                className={INPUT_CLS}
              />
            </Field>
            <Field label={tr('原始要求')}>
              <textarea
                rows={4}
                value={modal.text}
                onChange={(e) => setModal((p) => (p?.kind === 'create' ? { ...p, text: e.target.value } : p))}
                className={TEXTAREA_CLS}
              />
            </Field>
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('关联话题')}</span>
              <Select
                ariaLabel={tr('关联话题')}
                value={modal.topic}
                options={[
                  { value: '', label: tr('暂不关联') },
                  ...threads.map((t) => ({ value: t.id, label: t.name })),
                ]}
                onValueChange={(val) => setModal((p) => (p?.kind === 'create' ? { ...p, topic: val } : p))}
              />
              <span className="text-caption text-content-tertiary">{tr('创建记录不会启动模型。')}</span>
            </div>
          </div>
        )}

        {modal?.kind === 'note' && (
          <Field label={tr('内容')}>
            <textarea
              rows={4}
              value={modal.text}
              onChange={(e) => setModal((p) => (p?.kind === 'note' ? { ...p, text: e.target.value } : p))}
              className={TEXTAREA_CLS}
            />
          </Field>
        )}

        {modal?.kind === 'rename' && (
          <Field label={tr('名称')}>
            <input
              value={modal.name}
              onChange={(e) => setModal((p) => (p?.kind === 'rename' ? { ...p, name: e.target.value } : p))}
              className={INPUT_CLS}
            />
          </Field>
        )}

        {modal?.kind === 'bind' && (
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('话题')}</span>
            <Select
              ariaLabel={tr('话题')}
              value={modal.topic}
              options={[
                ...(modal.work.topic ? [{ value: '', label: tr('解除关联话题') }] : []),
                ...threads.map((t) => ({ value: t.id, label: t.name })),
              ]}
              onValueChange={(val) => setModal((p) => (p?.kind === 'bind' ? { ...p, topic: val } : p))}
            />
          </div>
        )}

        {modal?.kind === 'cont' && (
          <div className="flex flex-col gap-3">
            {modal.truncated && <Callout tone="warning"><span>{tr('上下文已截断')}</span></Callout>}
            {modal.unresolved && <Callout tone="warning"><span>{tr('存在未确认回执')}</span></Callout>}
            {(modal.onDemand?.length ?? 0) > 0 && <Callout tone="info"><span>{modal.onDemand!.join(' · ')}</span></Callout>}
            <Field label={tr('可编辑。确认后只发送到当前话题。')}>
              <textarea
                rows={12}
                value={modal.text}
                onChange={(e) => setModal((p) => (p?.kind === 'cont' ? { ...p, text: e.target.value } : p))}
                className={TEXTAREA_CLS}
              />
            </Field>
          </div>
        )}
      </Dialog>

      {confirmDialog}
    </div>
  )
}
