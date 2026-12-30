import { Bell, FileText, Inbox, Plus, Shield, ShieldCheck, Sparkles, Trash2, Zap } from 'lucide-react'
import { useEffect, useMemo, useRef, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import type { Project, Topic } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { formatProjectLabel, formatProjectNameById } from '../../lib/ui-helpers.ts'
import {
  Button, Checkbox, Collapsible, Lozenge, RadioCardGroup,
  SegmentedControl, Select, Sheet, Switch, type SelectOption,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, TEXTAREA_CLS } from './shared.tsx'

export type SourceKind = 'tycho-v1' | 'standard-webhooks' | 'github'
export type SourceMode = 'session' | 'notify' | 'record' | 'external'
export type TopicMode = 'new' | 'fixed'
export type AuthMode = 'hmac' | 'bearer'
export type LeadRoute = { project: string; topic?: string; binding?: string }
export type LeadRow = { key: string; project: string; topic: string }

export type WebhookSource = {
  id: string; name: string; kind: SourceKind; project: string; topic: string; topicMode: TopicMode
  mode: SourceMode; authMode: AuthMode; enabled: boolean; needsSecret: boolean; path: string
  binding?: string; instruction?: string; reply?: boolean; repo?: string; retiresAt?: number
  projects?: string[]; leadRoutes?: Record<string, LeadRoute>; broadcastGroups?: boolean
  broadcastGroupIds?: string[]; pushFinal?: boolean; queue?: string; session?: string
}
export type ImBinding = { id: string; chat: string; actor: string; group: boolean; project: string; topic: string }
export type SourceForm = {
  name: string; project: string; mode: SourceMode; topicMode: TopicMode; topicId: string; authMode: AuthMode
  protocol: SourceKind; repo: string; instruction: string; binding: string; pushFinal: boolean
  broadcastGroupIds: string[]; queueName: string; readback: boolean; enabled: boolean; leadRows: LeadRow[]
}

export const makeInitialForm = (defaultProject: string): SourceForm => ({
  name: '', project: defaultProject, mode: 'session', topicMode: 'new', topicId: '', authMode: 'hmac',
  protocol: 'tycho-v1', repo: '', instruction: '', binding: '', pushFinal: false, broadcastGroupIds: [],
  queueName: '', readback: false, enabled: true, leadRows: [],
})

export function formFromSource(s: WebhookSource, opts?: { enablePushFinal?: boolean }): SourceForm {
  return {
    name: s.name, project: s.project, mode: s.mode, topicMode: s.topicMode ?? (s.topic ? 'fixed' : 'new'),
    topicId: s.topic || '', authMode: s.authMode ?? 'hmac', protocol: s.kind, repo: s.repo ?? '',
    instruction: s.instruction ?? '', binding: s.binding ?? '',
    pushFinal: opts?.enablePushFinal ? true : Boolean(s.pushFinal),
    broadcastGroupIds: s.broadcastGroupIds ?? [], queueName: s.queue ?? '', readback: Boolean(s.reply),
    enabled: s.enabled !== false,
    leadRows: Object.entries(s.leadRoutes ?? {}).map(([key, r]) => ({ key, project: r.project, topic: r.topic ?? '' })),
  }
}

export function eligibleWebhookGroupBindings(
  projectId: string,
  projects: ReadonlyArray<Project>,
  bindings: ReadonlyArray<ImBinding>,
  extraProjectIds: ReadonlyArray<string> = [],
): ImBinding[] {
  const allowed = new Set<string>()
  const addWithParent = (pid: string) => {
    if (!pid) return
    allowed.add(pid)
    const proj = projects.find((p) => p.id === pid)
    if (proj?.parent) allowed.add(proj.parent)
  }
  addWithParent(projectId)
  for (const pid of extraProjectIds) addWithParent(pid)
  return bindings.filter((b) => b.group && allowed.has(b.project))
}

export function validateWebhookForm(
  form: SourceForm,
  projects: ReadonlyArray<Project>,
  bindings: ReadonlyArray<ImBinding>,
  tr: (k: any, ...v: (string | number)[]) => string,
  trLabel: (key: string | undefined, fallback: string) => string,
): { error?: string; payload?: Record<string, unknown> } {
  if (!form.name.trim()) return { error: tr('请填写来源名称') }
  if (!form.project) return { error: tr('请先创建至少一个项目。') }
  if (form.mode === 'session' && !form.instruction.trim()) {
    return { error: trLabel('Please enter a Trigger Prompt', '请填写「触发处理 Prompt」') }
  }
  const eligible = eligibleWebhookGroupBindings(form.project, projects, bindings, form.leadRows.map((r) => r.project))
  const validSet = new Set(eligible.map((b) => b.id))
  const chosenGroups = form.broadcastGroupIds.filter((gid) => validSet.has(gid))
  if (form.mode === 'session' && form.pushFinal && chosenGroups.length === 0) {
    return { error: trLabel('Select at least one group to push to, or turn off group push', '请至少选择一个推送群聊，或先关闭群聊推送开关') }
  }
  if (form.mode === 'notify' && chosenGroups.length === 0 && !form.binding) {
    return { error: trLabel('Select at least one target group or binding', '请至少选择一个转发群聊或绑定目标') }
  }
  if ((form.mode === 'session' || form.mode === 'record') && form.topicMode === 'fixed' && !form.topicId) {
    return { error: tr('此项目暂无话题，可先新建对话或改选「每次新建对话」。') }
  }
  if (form.authMode === 'hmac' && form.protocol === 'github' && !form.repo.trim()) {
    return { error: tr('请回答「{0}」', tr('GitHub 仓库')) }
  }

  const leadRoutes: Record<string, LeadRoute> = {}
  for (const row of form.leadRows) {
    if (row.key.trim() && row.project) {
      leadRoutes[row.key.trim()] = { project: row.project, ...(row.topic ? { topic: row.topic } : {}) }
    }
  }
  const isNotify = form.mode === 'notify'
  const isExternal = form.mode === 'external'
  return {
    payload: {
      name: form.name.trim(), project: form.project, mode: form.mode,
      topicMode: isNotify || isExternal ? 'fixed' : form.topicMode,
      topic: isNotify ? '' : isExternal ? (form.topicId || '') : (form.topicMode === 'new' ? '' : form.topicId),
      authMode: form.authMode, instruction: form.instruction.trim() || '',
      reply: (form.mode === 'session' || isExternal) && form.protocol === 'tycho-v1' && form.readback,
      enabled: form.enabled, pushFinal: form.mode === 'session' ? form.pushFinal : false,
      broadcastGroupIds: form.mode === 'session' || isNotify ? chosenGroups : [],
      binding: isNotify ? (form.binding || null) : null, leadRoutes,
      ...(form.protocol === 'github' ? { repo: form.repo.trim() } : {}),
      ...(isExternal ? { queue: form.queueName.trim() || '' } : {}),
    },
  }
}

const FieldBlock = ({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) => (
  <div className="flex flex-col gap-1">
    <span className="text-caption font-medium text-content-secondary">{label}</span>
    {children}
    {hint && <span className="text-caption text-content-tertiary">{hint}</span>}
  </div>
)

type WebhookEditDialogProps = {
  open: boolean; onOpenChange: (open: boolean) => void; editingId: string | null
  form: SourceForm; setForm: Dispatch<SetStateAction<SourceForm>>; busy: boolean; error: string | null
  focusBroadcast?: boolean; projects: Project[]; activeProjects: Project[]; activeTopics: Topic[]
  bindings: ImBinding[]
  effectivePerm: (projectId: string, topicId?: string, topicMode?: TopicMode) => { text: string; risky: boolean }
  topicFullName: (projectId?: string, topicId?: string) => string; topicOnlyName: (id?: string) => string
  onSubmit: () => Promise<void>
}

export function WebhookEditDialog(props: WebhookEditDialogProps) {
  const {
    open, onOpenChange, editingId, form, setForm, busy, error, focusBroadcast,
    projects, activeProjects, activeTopics, bindings, effectivePerm,
    topicFullName, topicOnlyName, onSubmit,
  } = props
  const { tr, trLabel } = useLocale()
  const broadcastRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open || !focusBroadcast) return
    const id = window.setTimeout(() => broadcastRef.current?.scrollIntoView({ block: 'nearest' }), 60)
    return () => window.clearTimeout(id)
  }, [open, focusBroadcast])

  const selectedProject = useMemo(() => projects.find((p) => p.id === form.project), [projects, form.project])
  const projectTopics = useMemo(() => activeTopics.filter((t) => t.project === form.project), [activeTopics, form.project])
  const projectBindings = useMemo(() => bindings.filter((b) => b.project === form.project), [bindings, form.project])
  const groupBindings = useMemo(
    () => eligibleWebhookGroupBindings(form.project, projects, bindings, form.leadRows.map((r) => r.project)),
    [form.project, projects, bindings, form.leadRows],
  )
  const projectOptions: SelectOption[] = useMemo(
    () => activeProjects.map((p) => ({ value: p.id, label: formatProjectLabel(p, projects) })),
    [activeProjects, projects],
  )
  const topicOptions: SelectOption[] = useMemo(() => projectTopics.map((t) => ({ value: t.id, label: t.name })), [projectTopics])
  const externalTopicOptions: SelectOption[] = useMemo(() => [{ value: '', label: tr('暂不关联') }, ...topicOptions], [topicOptions, tr])
  const bindingOptions: SelectOption[] = useMemo(() => [
    { value: '', label: tr('暂不关联') },
    ...projectBindings.map((b) => ({
      value: b.id, label: `${b.group ? tr('群聊') : tr('私聊')} · ${b.chat}`, description: topicOnlyName(b.topic),
    })),
  ], [projectBindings, tr, topicOnlyName])

  const isLegacyMode = form.mode === 'record' || form.mode === 'external'
  const showDirectBindingSelect = projectBindings.some((b) => !b.group) || Boolean(form.binding)
  const selectMode = (mode: SourceMode) => setForm((p) => ({
    ...p,
    mode,
    ...((mode === 'session' || mode === 'record') && p.topicMode === 'fixed' && !p.topicId && projectTopics[0]
      ? { topicId: projectTopics[0].id }
      : {}),
  }))

  useEffect(() => {
    if (!open || !projectTopics.length) return
    if ((form.mode === 'session' || form.mode === 'record') && form.topicMode === 'fixed' && !form.topicId) {
      setForm((p) => (
        (p.mode === 'session' || p.mode === 'record') && p.topicMode === 'fixed' && !p.topicId
          ? { ...p, topicId: projectTopics[0]!.id }
          : p
      ))
    }
  }, [open, form.mode, form.topicMode, form.topicId, projectTopics, setForm])
  const updateLeadRow = (idx: number, patch: Partial<LeadRow>) => setForm((p) => ({
    ...p, leadRows: p.leadRows.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
  }))
  const toggleGroup = (gid: string, checked: boolean) => setForm((p) => ({
    ...p,
    broadcastGroupIds: checked ? [...new Set([...p.broadcastGroupIds, gid])] : p.broadcastGroupIds.filter((x) => x !== gid),
  }))
  const groupDescription = (gb: ImBinding) => (
    gb.project !== form.project && gb.project === selectedProject?.parent
      ? `${formatProjectNameById(gb.project, projects)} · ${trLabel('Parent project group', '主项目群')}`
      : topicFullName(gb.project, gb.topic)
  )

  return (
    <Sheet
      open={open} onOpenChange={onOpenChange} widthClass="sm:w-[min(580px,94vw)]"
      title={editingId ? tr('编辑事件来源') : tr('添加事件来源')} error={error}
      footer={
        <>
          <Button disabled={busy} onClick={() => onOpenChange(false)}>{tr('取消')}</Button>
          <Button variant="primary" disabled={busy || activeProjects.length === 0} onClick={() => void onSubmit()}>
            {editingId ? tr('保存') : tr('创建并显示密钥')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {activeProjects.length === 0 && <Callout tone="warning"><span>{tr('请先创建至少一个项目。')}</span></Callout>}

        <Field label={tr('来源名称')}>
          <input
            value={form.name} placeholder={tr('例如每日运行检查')} className={INPUT_CLS}
            onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
          />
        </Field>

        <FieldBlock label={tr('目标项目')}>
          <Select
            ariaLabel={tr('目标项目')} value={form.project} disabled={activeProjects.length === 0}
            options={projectOptions} placeholder={tr('选择项目')}
            onValueChange={(nextProj) => {
              const nextTopics = activeTopics.filter((t) => t.project === nextProj)
              const nextGroups = new Set(eligibleWebhookGroupBindings(nextProj, projects, bindings).map((b) => b.id))
              setForm((p) => ({
                ...p, project: nextProj, topicId: nextTopics[0]?.id ?? '', binding: '',
                broadcastGroupIds: p.broadcastGroupIds.filter((id) => nextGroups.has(id)),
              }))
            }}
          />
        </FieldBlock>

        {form.project && form.mode !== 'notify' && (() => {
          const ep = effectivePerm(form.project, form.topicId || undefined, form.mode === 'external' ? 'fixed' : form.topicMode)
          return (
            <Callout tone={ep.risky ? 'warning' : 'info'}>
              <span data-testid="webhook-editor-permission" className="inline-flex items-center gap-1.5 text-caption">
                {ep.risky ? <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <Shield className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                <span>{ep.text}</span>
              </span>
            </Callout>
          )
        })()}

        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-1 text-caption font-medium text-content-secondary">{tr('触发模式')}</legend>
          <RadioCardGroup<SourceMode>
            ariaLabel={tr('触发模式')} columns={2} value={form.mode}
            onValueChange={selectMode}
            options={[
              {
                value: 'session', label: trLabel('Handle with AI', '交给 AI 处理'),
                description: trLabel('Wake the project AI with your prompt and Wiki knowledge', '唤醒项目 AI，结合下方 Prompt 与知识库自动分析处理'),
                icon: <Sparkles className="h-4 w-4" />,
              },
              {
                value: 'notify', label: trLabel('Forward notification only', '仅转发通知'),
                description: trLabel('Forward payloads directly to IM groups without waking AI', '直接转发到已选企微/微信群，无需会话也不唤醒 AI'),
                icon: <Bell className="h-4 w-4" />,
              },
            ]}
          />
          {isLegacyMode && (
            <Callout tone="info">
              <span className="inline-flex items-center gap-1.5 text-caption">
                {form.mode === 'record' ? <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <Inbox className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                <span>
                  {form.mode === 'record'
                    ? trLabel('Compatibility mode: record to timeline only', '兼容模式：仅记录到时间线（不唤醒 AI）')
                    : trLabel('Compatibility mode: external worker queue', '兼容模式：写入外部队列（供外部 Worker 轮询）')}
                </span>
              </span>
              <Button size="sm" onClick={() => selectMode('session')}>
                {trLabel('Switch to AI mode', '切回 AI 处理')}
              </Button>
            </Callout>
          )}
        </fieldset>

        {form.mode === 'session' && (
          <Field
            label={<span>{trLabel('Trigger Prompt', '触发处理 Prompt')}<span className="ml-1 text-status-danger-fg" aria-hidden="true">*</span></span>}
            hint={trLabel('Instructs the AI how to process this specific webhook alongside project Wiki knowledge', '明确告诉 AI 如何处理此 Webhook（与项目 Wiki 知识库协同生效）')}
          >
            <textarea
              rows={3} required value={form.instruction} className={TEXTAREA_CLS}
              onChange={(e) => setForm((p) => ({ ...p, instruction: e.target.value }))}
              placeholder={trLabel('Example: triage alert root cause, check recent logs, and summarize remediation steps', '例如：收到告警后先检索集群状态与近期日志，归纳根因并给出可执行修复建议')}
            />
          </Field>
        )}

        {(form.mode === 'session' || form.mode === 'record') && (
          <div className="flex flex-col gap-2.5">
            <FieldBlock
              label={trLabel('Target conversation', '目标会话')}
              hint={form.topicMode === 'new' ? trLabel('Recommended for clean context isolation on every trigger', '推荐：每次触发上下文独立隔离，避免不同事件互相干扰') : undefined}
            >
              <SegmentedControl<TopicMode>
                fullWidth ariaLabel={trLabel('Target conversation', '目标会话')} value={form.topicMode}
                onValueChange={(topicMode) => setForm((p) => ({
                  ...p, topicMode, topicId: topicMode === 'fixed' ? (p.topicId || projectTopics[0]?.id || '') : '',
                }))}
                options={[
                  { value: 'new', label: trLabel('New isolated chat per trigger', '每次触发新建独立会话') },
                  { value: 'fixed', label: trLabel('Deliver to existing chat', '投递到指定已有会话') },
                ]}
              />
            </FieldBlock>
            {form.topicMode === 'fixed' && (
              projectTopics.length > 0 ? (
                <FieldBlock label={tr('目标话题')}>
                  <Select
                    ariaLabel={tr('目标话题')} value={form.topicId || projectTopics[0]!.id}
                    options={topicOptions} onValueChange={(topicId) => setForm((p) => ({ ...p, topicId }))}
                  />
                </FieldBlock>
              ) : <Callout tone="warning"><span>{tr('此项目暂无话题，可先新建对话或改选「每次新建对话」。')}</span></Callout>
            )}
          </div>
        )}

        {form.mode === 'external' && (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FieldBlock label={tr('目标话题')}>
                <Select ariaLabel={tr('目标话题')} value={form.topicId} options={externalTopicOptions} onValueChange={(topicId) => setForm((p) => ({ ...p, topicId }))} />
              </FieldBlock>
              <Field label={tr('外部队列名称（可选）')}>
                <input value={form.queueName} onChange={(e) => setForm((p) => ({ ...p, queueName: e.target.value }))} className={INPUT_CLS} />
              </Field>
            </div>
            <Field label={tr('固定处理指令')}>
              <textarea
                rows={2} value={form.instruction} className={TEXTAREA_CLS}
                onChange={(e) => setForm((p) => ({ ...p, instruction: e.target.value }))}
                placeholder={tr('例如：汇总告警根因、排查日志并给出修复建议')}
              />
            </Field>
          </>
        )}

        {form.mode === 'session' && (
          <div ref={broadcastRef} className="flex flex-col gap-3 rounded-card border border-border bg-subtle/40 p-3.5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-ui font-medium text-content">{trLabel('Push AI result to WeCom groups', '将 AI 处理结果推送到企微群')}</span>
                    <Lozenge tone={form.pushFinal ? 'info' : 'neutral'}>
                      {form.pushFinal ? trLabel('Outbound push ON', '已开启群推送') : trLabel('Chat only', '仅会话内')}
                    </Lozenge>
                  </div>
                  <p className="mt-1 mb-0 text-caption text-content-secondary">
                    {trLabel('When enabled, AI sends its final conclusion to selected groups; toggle off anytime in the list for privacy so processing stays strictly inside Tycho', '开启后，AI 完成分析会把最终结论发送到已选群聊；如需防泄密可随时在列表一键关闭，仅保留 Tycho 会话内处理。')}
                  </p>
                </div>
              </div>
              <Switch
                checked={form.pushFinal}
                ariaLabel={trLabel('Push AI result to WeCom groups', '将 AI 处理结果推送到企微群')}
                onCheckedChange={(checked) => setForm((p) => ({
                  ...p, pushFinal: checked,
                  broadcastGroupIds: checked && p.broadcastGroupIds.length === 0 && groupBindings.length === 1 ? [groupBindings[0]!.id] : p.broadcastGroupIds,
                }))}
              />
            </div>

            {form.pushFinal && (
              groupBindings.length > 0 ? (
                <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-2.5">
                  <span className="text-caption font-medium text-content-secondary">{trLabel('Select target groups', '选择推送群聊')}</span>
                  {groupBindings.map((gb) => (
                    <Checkbox
                      key={gb.id} checked={form.broadcastGroupIds.includes(gb.id)}
                      onCheckedChange={(checked) => toggleGroup(gb.id, checked)}
                      label={`${tr('群聊')} · ${gb.chat}`} description={groupDescription(gb)}
                    />
                  ))}
                </div>
              ) : (
                <Callout tone="info">
                  <span className="text-caption">{trLabel('No WeCom or Weixin group is bound to this project or its parent yet — bind a group in Channels first', '当前项目及其主项目尚未绑定企微/微信群聊，请先在「消息渠道」绑定群聊。')}</span>
                </Callout>
              )
            )}
          </div>
        )}

        {form.mode === 'notify' && (
          <div className="flex flex-col gap-3 rounded-card border border-border bg-subtle/40 p-3.5">
            <span className="text-ui font-medium text-content">{trLabel('Target IM groups', '转发目标群聊')}</span>
            {groupBindings.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {groupBindings.map((gb) => (
                  <Checkbox
                    key={gb.id} checked={form.broadcastGroupIds.includes(gb.id)}
                    onCheckedChange={(checked) => toggleGroup(gb.id, checked)}
                    label={`${tr('群聊')} · ${gb.chat}`} description={groupDescription(gb)}
                  />
                ))}
              </div>
            ) : !showDirectBindingSelect ? (
              <Callout tone="warning">
                <span className="text-caption">{trLabel('No WeCom or Weixin group is bound to this project or its parent yet — bind a group in Channels first', '当前项目及其主项目尚未绑定企微/微信群聊，请先在「消息渠道」绑定群聊。')}</span>
              </Callout>
            ) : null}

            {showDirectBindingSelect && (
              <FieldBlock label={tr('绑定目标')}>
                <Select ariaLabel={tr('绑定目标')} value={form.binding} options={bindingOptions} onValueChange={(binding) => setForm((p) => ({ ...p, binding }))} />
              </FieldBlock>
            )}
          </div>
        )}

        <div className="flex flex-col gap-2.5">
          <FieldBlock label={tr('鉴权方式')} hint={tr('HMAC 签名适合自定义或标准 Webhook；Bearer 令牌适合单行 cURL 与监控工具。')}>
            <SegmentedControl<AuthMode>
              fullWidth ariaLabel={tr('鉴权方式')} value={form.authMode}
              onValueChange={(authMode) => setForm((p) => ({
                ...p, authMode, ...(!editingId && authMode === 'bearer' ? { protocol: 'tycho-v1', repo: '' } : {}),
              }))}
              options={[{ value: 'hmac', label: tr('HMAC 签名') }, { value: 'bearer', label: tr('Bearer 令牌') }]}
            />
          </FieldBlock>
          {form.authMode === 'hmac' && (
            <div className="flex flex-col gap-2.5">
              <FieldBlock label={tr('签名协议')}>
                <SegmentedControl<SourceKind>
                  fullWidth disabled={Boolean(editingId)} ariaLabel={tr('签名协议')} value={form.protocol}
                  onValueChange={(protocol) => setForm((p) => ({ ...p, protocol }))}
                  options={[{ value: 'tycho-v1', label: 'Tycho v1' }, { value: 'standard-webhooks', label: 'Standard' }, { value: 'github', label: 'GitHub' }]}
                />
              </FieldBlock>
              {form.protocol === 'github' && (
                <Field label={tr('GitHub 仓库')}>
                  <input value={form.repo} placeholder={tr('组织名/仓库名')} className={INPUT_CLS} onChange={(e) => setForm((p) => ({ ...p, repo: e.target.value }))} />
                </Field>
              )}
            </div>
          )}
        </div>

        <Collapsible title={tr('高级路由与回读')} defaultOpen={isLegacyMode} variant="card">
          <div className="flex flex-col gap-3.5">
            <Switch checked={form.enabled} onCheckedChange={(enabled) => setForm((p) => ({ ...p, enabled }))} label={tr('启用此事件来源')} />
            {(form.mode === 'session' || form.mode === 'external') && form.protocol === 'tycho-v1' && (
              <Checkbox checked={form.readback} onCheckedChange={(readback) => setForm((p) => ({ ...p, readback }))} label={tr('允许来源回读带本次编号的公开答复')} />
            )}

            <div className="flex flex-col gap-1.5">
              <span className="text-caption font-medium text-content-secondary">{trLabel('Other trigger modes', '其他兼容模式')}</span>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" active={form.mode === 'record'} onClick={() => selectMode('record')}>
                  <FileText className="h-3.5 w-3.5" aria-hidden="true" />{tr('仅记录到时间线')}
                </Button>
                <Button size="sm" active={form.mode === 'external'} onClick={() => setForm((p) => ({ ...p, mode: 'external' }))}>
                  <Inbox className="h-3.5 w-3.5" aria-hidden="true" />{tr('写入外部队列')}
                </Button>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption font-medium text-content-secondary">{tr('多项目与子项目路由')}</span>
                <Button size="sm" onClick={() => setForm((p) => ({ ...p, leadRows: [...p.leadRows, { key: '', project: activeProjects[0]?.id ?? '', topic: '' }] }))}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('新建')}
                </Button>
              </div>
              <p className="m-0 text-caption text-content-tertiary">
                {trLabel('Matches header x-tycho-lead / x-tycho-route or JSON body lead / route field', '按请求头 x-tycho-lead / x-tycho-route 或 JSON 请求体中的 lead / route 字段匹配')}
              </p>
              {form.leadRows.map((row, idx) => {
                const rowTopics = activeTopics.filter((t) => t.project === row.project)
                return (
                  <div key={idx} className="grid grid-cols-1 gap-2 rounded-control border border-border-subtle bg-subtle/40 p-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
                    <input
                      value={row.key} aria-label={trLabel('Route key', '路由键')} placeholder="x-tycho-lead / lead"
                      className={INPUT_CLS} onChange={(e) => updateLeadRow(idx, { key: e.target.value })}
                    />
                    <Select size="sm" ariaLabel={tr('目标项目')} value={row.project} options={projectOptions} onValueChange={(val) => updateLeadRow(idx, { project: val, topic: '' })} />
                    <Select
                      size="sm" ariaLabel={tr('目标话题')} value={row.topic}
                      options={[{ value: '', label: tr('每次新建对话') }, ...rowTopics.map((t) => ({ value: t.id, label: t.name }))]}
                      onValueChange={(val) => updateLeadRow(idx, { topic: val })}
                    />
                    <Button size="icon" variant="ghost" aria-label={tr('删除')} onClick={() => setForm((p) => ({ ...p, leadRows: p.leadRows.filter((_, i) => i !== idx) }))}>
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                )
              })}
            </div>
          </div>
        </Collapsible>
      </div>
    </Sheet>
  )
}
