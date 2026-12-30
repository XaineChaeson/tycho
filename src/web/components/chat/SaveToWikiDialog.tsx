import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, BookOpen, CheckCircle2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api, isImeEvent } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Field } from '../settings/shared.tsx'
import {
  Button, Dialog, EmptyState, INPUT_CLS, LoadingState, Select, cn, toast, type SelectOption,
} from '../ui/index.ts'
import {
  buildFolderLabels, buildPagePath, extractFolderOptions, getProjectDefaultFolder,
  isProjectVaultReadOnly, parsePageFrontmatter, resolveEffectiveAccess,
  serializePageFrontmatter, slugifyTitle, wt,
  type PageSummary, type Vault,
} from '../wiki/wiki-helpers.ts'

const NEW_FOLDER_VAL = '__tycho_save_new_folder__'

export type SaveToWikiDialogProps = {
  open: boolean; onOpenChange: (open: boolean) => void
  filename: string; content: string; sourcePath?: string; project?: Project
}

export function SaveToWikiDialog({ open, onOpenChange, filename, content, sourcePath, project }: SaveToWikiDialogProps) {
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)
  const state = useStateSnapshot()
  const qc = useQueryClient()

  const stem = useMemo(() => filename.replace(/\.(?:md|markdown|mdx)$/i, '') || 'untitled', [filename])
  const parsed = useMemo(() => parsePageFrontmatter(content, stem), [content, stem])
  const [vaultId, setVaultId] = useState('')
  const [title, setTitle] = useState('')
  const [folder, setFolder] = useState('')
  const [customFolder, setCustomFolder] = useState('')
  const [slug, setSlug] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [savedPath, setSavedPath] = useState<string | null>(null)

  const vaultsQ = useQuery({
    queryKey: ['wiki-vaults', 'global'],
    queryFn: () => api<{ vaults: Vault[] }>('/api/wiki'),
    enabled: open,
  })
  const vaults = vaultsQ.data?.vaults ?? []

  useEffect(() => {
    if (!open) return
    setTitle(parsed.title || stem); setSlug(slugifyTitle(stem))
    setCustomFolder(''); setErr(null); setSavedPath(null)
  }, [open, parsed.title, stem])

  useEffect(() => {
    if (!open || !vaults.length || vaults.some((v) => v.id === vaultId)) return
    const pref = project
      ? vaults.find((v) => resolveEffectiveAccess(v, project, state.projects).mode !== 'none')
      : undefined
    setVaultId(pref?.id ?? vaults[0]!.id)
  }, [open, vaults, vaultId, project, state.projects])

  const vault = vaults.find((v) => v.id === vaultId)
  const scopedProjectId =
    project && vault && resolveEffectiveAccess(vault, project, state.projects).mode !== 'none'
      ? project.id
      : undefined
  const readOnly = useMemo(
    () => (scopedProjectId ? isProjectVaultReadOnly(vault, project, state.projects) : false),
    [scopedProjectId, vault, project, state.projects],
  )
  const defaultFolder = useMemo(
    () => (scopedProjectId ? getProjectDefaultFolder(vault, project, state.projects) : ''),
    [scopedProjectId, vault, project, state.projects],
  )

  const pagesQ = useQuery({
    queryKey: ['wiki-pages', scopedProjectId ?? 'global', vaultId, false],
    queryFn: () => {
      const qs = new URLSearchParams({ vault_id: vaultId, include_deprecated: 'false' })
      if (scopedProjectId) qs.set('project', scopedProjectId)
      return api<{ pages?: PageSummary[]; items?: PageSummary[] }>(`/api/wiki/pages?${qs}`)
    },
    enabled: open && Boolean(vaultId),
  })
  const pages = pagesQ.data?.pages ?? pagesQ.data?.items ?? []
  const folderLabels = useMemo(() => buildFolderLabels(state.projects, lang, pages), [state.projects, lang, pages])
  const folderOptions = useMemo(
    () => extractFolderOptions(pages, folderLabels, lang, defaultFolder ? [defaultFolder] : undefined),
    [pages, folderLabels, lang, defaultFolder],
  )

  useEffect(() => {
    if (!open || !vaultId) return
    const hasOpt = folderOptions.some((o) => o.value === defaultFolder)
    setFolder(hasOpt ? defaultFolder : defaultFolder ? NEW_FOLDER_VAL : '')
    setCustomFolder(hasOpt ? '' : defaultFolder)
  }, [open, vaultId, defaultFolder, folderOptions.length])

  const vaultOpts = useMemo<SelectOption[]>(() => vaults.map((v) => ({ value: v.id, label: v.name, description: v.branch })), [vaults])
  const folderOpts = useMemo<SelectOption[]>(
    () => [...folderOptions.map((o) => ({ value: o.value, label: o.label })), { value: NEW_FOLDER_VAL, label: tr('新建目录…') }],
    [folderOptions, tr],
  )
  const targetPath = buildPagePath(folder === NEW_FOLDER_VAL ? customFolder.trim() : folder, slug.trim() || title.trim() || stem)

  const handleSave = async () => {
    if (!vault || readOnly || !title.trim() || busy) return
    setBusy(true); setErr(null)
    try {
      const finalContent = serializePageFrontmatter(content, { ...parsed, title: title.trim() }, parsed.body)
      const saved = await api<{ path?: string }>('/api/wiki/page', {
        vault_id: vault.id, path: targetPath, content: finalContent,
        rationale: sourcePath ? `Save ${filename} from ${sourcePath}` : `Save ${title.trim()}`,
        ...(scopedProjectId ? { project: scopedProjectId } : {}),
      })
      const finalPath = saved.path || targetPath
      setSavedPath(finalPath)
      toast({ title: t('已保存到知识库', 'Saved to Wiki'), description: finalPath, tone: 'success' })
      await Promise.all(['wiki-vaults', 'wiki-pages', 'wiki-home-search'].map((k) => qc.invalidateQueries({ queryKey: [k] })))
    } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }

  return (
    <Dialog
      open={open} onOpenChange={onOpenChange} title={t('保存到知识库', 'Save to Wiki')} description={filename} error={err}
      footer={savedPath ? (
        <>
          <Button onClick={() => onOpenChange(false)}>{tr('关闭')}</Button>
          <Button
            variant="primary"
            onClick={() => {
              const qs = new URLSearchParams({ ...(vault ? { vault: vault.id } : {}), path: savedPath })
              window.location.hash = `#wiki?${qs.toString()}`
              onOpenChange(false)
            }}
          >
            <span>{t('在知识库中打开', 'Open in Wiki')}</span><ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </>
      ) : (
        <>
          <Button disabled={busy} onClick={() => onOpenChange(false)}>{tr('取消')}</Button>
          <Button variant="primary" disabled={busy || !vault || readOnly || !title.trim()} onClick={() => void handleSave()}>
            {busy ? tr('正在读取…') : tr('保存')}
          </Button>
        </>
      )}
    >
      {vaultsQ.isLoading ? <LoadingState /> : !vaults.length ? (
        <EmptyState
          icon={<BookOpen className="h-5 w-5" aria-hidden="true" />} title={tr('连接 Git 仓库，开始整理知识')}
          description={t('当前尚未连接任何知识库，请先前往知识库页面配置。', 'No Wiki vaults connected yet.')}
          action={
            <Button size="sm" variant="primary" onClick={() => { window.location.hash = '#wiki'; onOpenChange(false) }}>
              <span>{t('前往知识库', 'Open Wiki')}</span><ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          }
        />
      ) : savedPath ? (
        <div className="flex items-start gap-2.5 rounded-card border border-status-success-stroke bg-status-success-bg px-3.5 py-3 text-ui text-status-success-fg">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="font-medium">{t('已保存到知识库', 'Saved to Wiki')}</div>
            <code translate="no" className="mt-1 block break-all font-code text-caption">{savedPath}</code>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('选择知识库')}</span>
            <Select ariaLabel={tr('选择知识库')} value={vaultId} options={vaultOpts} onValueChange={setVaultId} />
          </div>
          {readOnly && (
            <p role="status" className="m-0 rounded-control border border-status-warning-stroke bg-status-warning-bg px-3 py-2 text-caption text-status-warning-fg">
              {t('当前项目对此知识库仅有只读权限。', 'Read-only access to this vault.')}
            </p>
          )}
          <Field label={tr('页面标题')}>
            <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} className={INPUT_CLS}
              onKeyDown={(e) => { if (e.key === 'Enter' && !isImeEvent(e) && title.trim() && !readOnly) void handleSave() }} />
          </Field>
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('所属空间 / 目录')}</span>
            <Select ariaLabel={tr('所属空间 / 目录')} value={folder} options={folderOpts} onValueChange={setFolder} />
          </div>
          {folder === NEW_FOLDER_VAL && (
            <Field label={t('新目录名称', 'New folder name')}>
              <input value={customFolder} placeholder="playbooks" onChange={(e) => setCustomFolder(e.target.value)} className={cn(INPUT_CLS, 'font-code text-caption')} />
            </Field>
          )}
          <Field label={tr('文件名')}>
            <input value={slug} placeholder={slugifyTitle(stem)} onChange={(e) => setSlug(e.target.value)} className={cn(INPUT_CLS, 'font-code text-caption')} />
          </Field>
          <div className="rounded-control border border-border-subtle bg-rail/60 px-3 py-2 text-caption text-content-secondary">
            <span>{tr('文件路径：')}</span><code translate="no" className="break-all font-code text-content">{targetPath}</code>
          </div>
        </div>
      )}
    </Dialog>
  )
}
