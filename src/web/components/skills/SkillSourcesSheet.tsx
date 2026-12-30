import { FolderGit2, GitBranch, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useAsyncForm } from '../../lib/ui-helpers.ts'
import { Field } from '../settings/shared.tsx'
import {
  Button, EmptyState, INPUT_CLS, IdChip, Lozenge, SettingsGroup, Sheet, cn, toast,
} from '../ui/index.ts'
import { ICO, SPIN_CLS, type Grant, type Source } from './skills-types.ts'

export type SkillSourcesSheetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  sources: ReadonlyArray<Source>
  grants: ReadonlyArray<Grant>
  busyKey: string | null
  refreshingAll: boolean
  onRefreshOne: (src: Source) => Promise<void>
  onRefreshAll: () => Promise<void>
  onRemoveSource: (src: Source) => void
  onRegistered: () => Promise<void>
  onInspectSource?: (sourceId: string) => void
}

type RegForm = { name: string; remote: string; branch: string; subpath: string }
const EMPTY_FORM: RegForm = { name: '', remote: '', branch: 'main', subpath: '' }

export function SkillSourcesSheet({
  open,
  onOpenChange,
  sources,
  grants,
  busyKey,
  refreshingAll,
  onRefreshOne,
  onRefreshAll,
  onRemoveSource,
  onRegistered,
  onInspectSource,
}: SkillSourcesSheetProps) {
  const { tr, trLabel, fmtDate } = useLocale()
  const regFormCtrl = useAsyncForm()
  const [showAdd, setShowAdd] = useState(false)
  const [form, setForm] = useState<RegForm>(EMPTY_FORM)

  const openAddForm = () => {
    regFormCtrl.reset()
    setForm(EMPTY_FORM)
    setShowAdd(true)
  }

  const submitRegister = async () => {
    const res = await regFormCtrl.run(() =>
      api('/api/skill-sources', {
        action: 'register',
        name: form.name.trim(),
        remote: form.remote.trim(),
        branch: form.branch.trim() || 'main',
        subpath: form.subpath.trim(),
      }),
    )
    if (res !== undefined) {
      setShowAdd(false)
      setForm(EMPTY_FORM)
      toast({ title: trLabel(undefined, '已登记技能仓库源'), tone: 'success' })
      await onRegistered()
    }
  }

  const formVisible = showAdd || sources.length === 0

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setShowAdd(false)
          regFormCtrl.reset()
        }
        onOpenChange(next)
      }}
      title={trLabel(undefined, '管理仓库源')}
      description={trLabel(
        'Fetched from Git on registration and manual refresh; when upstream updates, preview the diff and adopt & sync to authorized machines in one click',
        '仅在登记和手动更新时从 Git 读取。上游有更新时，可预览差异后一键采纳并同步到已授权机器。',
      )}
      widthClass="sm:w-[min(640px,94vw)]"
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-caption text-content-secondary tabular">
            {trLabel(undefined, '已登记 Git 仓库')} · {sources.length}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {sources.length > 0 && (
              <Button
                size="sm"
                disabled={refreshingAll || busyKey !== null}
                onClick={() => void onRefreshAll()}
              >
                <RefreshCw
                  className={cn(ICO, refreshingAll && SPIN_CLS)}
                  aria-hidden="true"
                />
                {tr('刷新全部源')}
              </Button>
            )}
            {!formVisible && (
              <Button size="sm" variant="primary" onClick={openAddForm}>
                <Plus className={ICO} aria-hidden="true" />
                {tr('登记技能源')}
              </Button>
            )}
          </div>
        </div>

        {formVisible && (
          <SettingsGroup
            icon={<Plus className="h-4 w-4" />}
            title={tr('登记个人技能源')}
            description={tr('请使用主机已有的 Git 登录。只读取已提交的文件。')}
            footer={
              <>
                {sources.length > 0 && (
                  <Button
                    size="sm"
                    disabled={regFormCtrl.busy}
                    onClick={() => {
                      setShowAdd(false)
                      regFormCtrl.reset()
                    }}
                  >
                    {tr('取消')}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  disabled={regFormCtrl.busy || !form.name.trim() || !form.remote.trim()}
                  onClick={() => void submitRegister()}
                >
                  {tr('登记并读取')}
                </Button>
              </>
            }
          >
            <div className="flex flex-col gap-3 px-4 py-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={tr('名称')}>
                  <input
                    value={form.name}
                    placeholder={tr('个人技能库')}
                    className={INPUT_CLS}
                    onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                  />
                </Field>
                <Field label={tr('分支')}>
                  <input
                    value={form.branch}
                    placeholder="main"
                    className={INPUT_CLS}
                    onChange={(e) => setForm((p) => ({ ...p, branch: e.target.value }))}
                  />
                </Field>
              </div>
              <Field label={tr('Git 仓库')}>
                <input
                  value={form.remote}
                  placeholder={tr('HTTPS、SSH 或主机上的绝对路径')}
                  className={INPUT_CLS}
                  onChange={(e) => setForm((p) => ({ ...p, remote: e.target.value }))}
                />
              </Field>
              <Field label={tr('技能子目录')}>
                <input
                  value={form.subpath}
                  placeholder={tr('留空使用仓库根目录')}
                  className={INPUT_CLS}
                  onChange={(e) => setForm((p) => ({ ...p, subpath: e.target.value }))}
                />
              </Field>
              {regFormCtrl.error && (
                <p
                  role="alert"
                  className="m-0 rounded-control border border-status-danger-stroke bg-status-danger-bg px-3 py-2 text-caption text-status-danger-fg"
                >
                  {regFormCtrl.error}
                </p>
              )}
            </div>
          </SettingsGroup>
        )}

        {sources.length === 0 ? (
          <EmptyState
            icon={<FolderGit2 className="h-5 w-5" aria-hidden="true" />}
            title={tr('还没有登记个人技能源。')}
            description={tr('请使用主机已有的 Git 登录。只读取已提交的文件。')}
          />
        ) : (
          <div className="flex flex-col gap-3">
            {sources.map((src) => {
              const srcGrants = grants.filter((g) => g.source === src.id)
              const enabledInSrc = srcGrants.filter((g) => g.machines.length > 0).length
              const pendingInSrc = srcGrants.filter((g) => {
                const cur = src.skills.find((sk) => sk.slug === g.slug)
                return Boolean(
                  g.pendingRevision ||
                    g.removedUpstream ||
                    !cur ||
                    (g.revision && g.revision !== cur.revision),
                )
              }).length
              const isUnfetched = src.skills.some((sk) => sk.files === 0 && sk.bytes === 0)
              const isRefreshing = busyKey === `refresh:${src.id}`

              return (
                <SettingsGroup
                  key={src.id}
                  icon={<GitBranch className="h-4 w-4" />}
                  title={src.name}
                  description={`${src.remote} · ${src.branch} · ${src.subpath || tr('根目录')}`}
                  badge={
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Lozenge tone="neutral" className="tabular">
                        {tr('{0} 项', src.skills.length)}
                      </Lozenge>
                      {enabledInSrc > 0 && (
                        <Lozenge tone="success" className="tabular">
                          {tr('已启用')} {enabledInSrc}
                        </Lozenge>
                      )}
                      {isUnfetched && (
                        <Lozenge tone="warning">{tr('尚未拉取远端，点击刷新同步')}</Lozenge>
                      )}
                      {pendingInSrc > 0 && (
                        <Lozenge tone="warning" className="tabular">
                          {`${tr('待审核更新')} (${pendingInSrc})`}
                        </Lozenge>
                      )}
                    </div>
                  }
                  actions={
                    <div className="flex flex-wrap items-center gap-1.5">
                      {onInspectSource && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            onInspectSource(src.id)
                            onOpenChange(false)
                          }}
                        >
                          {trLabel(undefined, '浏览仓库')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        disabled={isRefreshing || refreshingAll || busyKey !== null}
                        onClick={() => void onRefreshOne(src)}
                      >
                        <RefreshCw
                          className={cn(ICO, isRefreshing && SPIN_CLS)}
                          aria-hidden="true"
                        />
                        {tr('手动更新')}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busyKey !== null}
                        aria-label={`${tr('移除 ')}${src.name}`}
                        onClick={() => onRemoveSource(src)}
                      >
                        <Trash2 className={ICO} aria-hidden="true" />
                      </Button>
                    </div>
                  }
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-caption text-content-secondary tabular">
                    <div className="flex flex-wrap items-center gap-2">
                      {src.commit && (
                        <IdChip id={src.commit} label={src.commit.slice(0, 12)} />
                      )}
                      {src.updated > 0 && <span>{fmtDate(src.updated)}</span>}
                    </div>
                    <span>{src.subpath || tr('根目录')}</span>
                  </div>
                </SettingsGroup>
              )
            })}
          </div>
        )}
      </div>
    </Sheet>
  )
}
