import {
  Calendar, FileCode2, Save, SlidersHorizontal, Sparkles, Tag, Type, X,
} from 'lucide-react'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isMap, parseDocument } from 'yaml'
import type { Project } from '../../../contracts/api.ts'
import { api, isImeEvent } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Field } from '../settings/shared.tsx'
import {
  Button, Collapsible, INPUT_CLS, Lozenge, SegmentedControl, SkeletonCard,
  Switch, Tooltip, cn, toast,
} from '../ui/index.ts'
import {
  derivePageAudienceProjects, formatWikiProjectLabel, humanizeFolderPath,
  parsePageFrontmatter, serializePageFrontmatter, wt,
  type FrontmatterFields, type FullPage, type PageSummary, type Vault,
} from './wiki-helpers.ts'

const WikiWysiwygEditor = lazy(() => import('../ui/WikiWysiwygEditor.tsx'))
const MarkdownEditor = lazy(() => import('../ui/MarkdownEditor.tsx'))

const ICO = 'h-3.5 w-3.5'
const FRONT_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m

type EditorMode = 'wysiwyg' | 'source'

export type WikiPageEditorProps = {
  vault: Vault
  page?: FullPage
  targetPath: string
  initialTitle?: string
  allPages: PageSummary[]
  folderLabels: Readonly<Record<string, string>>
  project?: Project
  projects?: Project[]
  onSaved: (savedPath: string, status?: string) => Promise<void>
  onCancel: () => void
  onDirtyChange?: (dirty: boolean) => void
}

function validateSourceYaml(raw: string): boolean {
  const m = FRONT_RE.exec(raw)
  if (!m || m.index !== 0) return true
  try {
    const doc = parseDocument(m[1]!, { prettyErrors: false })
    return !doc.errors.length && (!doc.contents || isMap(doc.contents))
  } catch {
    return false
  }
}

export function WikiPageEditor(props: WikiPageEditorProps) {
  const {
    vault, page, targetPath, initialTitle, allPages, folderLabels, project, projects = [],
    onSaved, onCancel, onDirtyChange,
  } = props
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) =>
    wt(trLabel, lang, zh, en, ...vals)

  const initialParsed = useMemo(() => {
    if (page?.content) return parsePageFrontmatter(page.content, page.title)
    return {
      title: initialTitle?.trim() || '',
      summary: '',
      tags: [] as string[],
      alwaysLoad: false,
      reviewAfter: '',
      hasFrontmatter: false,
      body: '',
      rawMeta: {},
    }
  }, [page?.content, page?.title, initialTitle])

  const [mode, setMode] = useState<EditorMode>('wysiwyg')
  const [propsOpen, setPropsOpen] = useState(false)
  const [fields, setFields] = useState<FrontmatterFields>(() => ({
    title: initialParsed.title,
    summary: initialParsed.summary,
    tags: initialParsed.tags,
    alwaysLoad: initialParsed.alwaysLoad,
    reviewAfter: initialParsed.reviewAfter,
  }))
  const [body, setBody] = useState<string>(() => initialParsed.body)
  const [rawBase, setRawBase] = useState<string | undefined>(() => page?.content)
  const [sourceText, setSourceText] = useState<string>(() =>
    page?.content ?? serializePageFrontmatter(undefined, {
      title: initialParsed.title,
      summary: '',
      tags: [],
      alwaysLoad: false,
      reviewAfter: '',
    }, ''),
  )
  const [tagDraft, setTagDraft] = useState('')
  const [rationale, setRationale] = useState('')
  const [saveBusy, setSaveBusy] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const saveInFlightRef = useRef(false)

  const initialFields = useMemo<FrontmatterFields>(() => ({
    title: initialParsed.title,
    summary: initialParsed.summary,
    tags: initialParsed.tags,
    alwaysLoad: initialParsed.alwaysLoad,
    reviewAfter: initialParsed.reviewAfter,
  }), [initialParsed])

  const normalizedBaselineRef = useRef<string>(
    serializePageFrontmatter(page?.content, initialFields, initialParsed.body),
  )
  const rawBaselineRef = useRef<string>(page?.content ?? normalizedBaselineRef.current)

  const currentSerialized = useMemo(() => {
    if (mode === 'source') return sourceText
    return serializePageFrontmatter(rawBase, fields, body)
  }, [mode, sourceText, rawBase, fields, body])

  const isDirty = mode === 'source'
    ? sourceText !== rawBaselineRef.current && sourceText !== normalizedBaselineRef.current
    : currentSerialized !== normalizedBaselineRef.current

  useEffect(() => {
    onDirtyChange?.(isDirty)
  }, [isDirty, onDirtyChange])

  const linkOptions = useMemo(
    () => allPages.map((p) => ({ path: p.path, title: p.title, summary: p.summary })),
    [allPages],
  )

  const handleModeChange = (next: EditorMode) => {
    if (next === mode) return
    setSaveErr(null)
    if (next === 'source') {
      setSourceText(
        !isDirty && rawBase !== undefined
          ? rawBase
          : serializePageFrontmatter(rawBase, fields, body),
      )
      setMode('source')
      return
    }
    if (!validateSourceYaml(sourceText)) {
      toast({
        title: t('YAML 文件头格式有误，请修正后再切换所见即所得模式', 'Fix YAML frontmatter syntax before switching to Visual mode'),
        tone: 'danger',
      })
      return
    }
    const parsed = parsePageFrontmatter(sourceText, page?.title ?? initialTitle ?? '')
    setRawBase(sourceText)
    setFields({
      title: parsed.title,
      summary: parsed.summary,
      tags: parsed.tags,
      alwaysLoad: parsed.alwaysLoad,
      reviewAfter: parsed.reviewAfter,
    })
    setBody(parsed.body)
    setMode('wysiwyg')
  }

  const addTag = (raw: string) => {
    const clean = raw.trim().replace(/^#+/, '').replace(/[,，]+/g, '')
    if (!clean) return
    setFields((prev) =>
      prev.tags.includes(clean) ? prev : { ...prev, tags: [...prev.tags, clean] },
    )
    setTagDraft('')
  }

  const removeTag = (tag: string) => {
    setFields((prev) => ({ ...prev, tags: prev.tags.filter((x) => x !== tag) }))
  }

  const handleSave = useCallback(async () => {
    if (saveInFlightRef.current || saveBusy) return
    saveInFlightRef.current = true
    const pendingTag = tagDraft.trim().replace(/^#+/, '').replace(/[,，]+/g, '')
    const effectiveFields = pendingTag && !fields.tags.includes(pendingTag)
      ? { ...fields, tags: [...fields.tags, pendingTag] }
      : fields
    const content = mode === 'source'
      ? sourceText
      : (!isDirty && !pendingTag && rawBase !== undefined
          ? rawBase
          : serializePageFrontmatter(rawBase, effectiveFields, body))
    const fallbackTitle = effectiveFields.title.trim() || page?.title || targetPath.split('/').pop()?.replace(/\.md$/i, '') || 'page'
    const autoRationale = page
      ? t('更新 {0}', 'Update {0}', fallbackTitle)
      : t('新建 {0}', 'Create {0}', fallbackTitle)

    setSaveBusy(true)
    setSaveErr(null)
    try {
      const saved = await api<{ path: string; status?: string }>('/api/wiki/page', {
        vault_id: vault.id,
        path: targetPath,
        content,
        rationale: rationale.trim() || autoRationale,
        ...(page
          ? {
              ...(page.content_sha256 ? { base_content_sha256: page.content_sha256 } : {}),
              base_blob: page.blob,
              base_commit: page.commit,
            }
          : {}),
        ...(project ? { project: project.id } : {}),
      })
      toast({ title: t('已保存页面', 'Page saved'), tone: 'success' })
      await onSaved(saved.path || targetPath, saved.status)
    } catch (err) {
      setSaveErr((err as Error).message)
    } finally {
      saveInFlightRef.current = false
      setSaveBusy(false)
    }
  }, [saveBusy, isDirty, tagDraft, mode, sourceText, rawBase, fields, body, page, targetPath, rationale, vault.id, project, onSaved, t])

  // Global Mod+S save shortcut while editor is open
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || isImeEvent(e)) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void handleSave()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleSave])

  const folderDir = targetPath.split('/').slice(0, -1).join('/')
  const folderHuman = humanizeFolderPath(folderDir, folderLabels, lang)
  const audienceProjects = useMemo(
    () => (fields.alwaysLoad
      ? derivePageAudienceProjects(targetPath, vault, projects, page?.path === targetPath ? page.audienceProjects : undefined)
      : []),
    [fields.alwaysLoad, targetPath, vault, projects, page?.path, page?.audienceProjects],
  )
  const propSummaryCount =
    fields.tags.length +
    (fields.summary.trim() ? 1 : 0) +
    (fields.alwaysLoad ? 1 : 0) +
    (fields.reviewAfter.trim() ? 1 : 0)

  const autoPlaceholder = page
    ? t('变更说明（可选，留空自动记录「更新 {0}」）', 'Change note (optional; defaults to “Update {0}”)', fields.title.trim() || page.title)
    : t('变更说明（可选，留空自动记录「新建页面」）', 'Change note (optional; defaults to “Create page”)')

  return (
    <div className="mx-auto flex w-full max-w-[920px] flex-col gap-3.5">
      {/* Top Bar: Folder Context + Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-caption text-content-secondary">
          <span className="font-medium text-content">{folderHuman}</span>
          <span aria-hidden="true">/</span>
          <code translate="no" className="truncate font-code text-content-tertiary">
            {targetPath.split('/').pop()}
          </code>
          {isDirty && <Lozenge tone="warning">{tr('未保存的修改')}</Lozenge>}
        </div>

        <SegmentedControl<EditorMode>
          size="sm"
          ariaLabel={t('编辑模式', 'Editor mode')}
          value={mode}
          onValueChange={handleModeChange}
          options={[
            { value: 'wysiwyg', label: t('所见即所得', 'Visual'), icon: <Type className={ICO} /> },
            { value: 'source', label: t('源码模式', 'Source'), icon: <FileCode2 className={ICO} /> },
          ]}
        />
      </div>

      {/* Editorial Title + Collapsible Visual Properties Bar (WYSIWYG mode) */}
      {mode === 'wysiwyg' && (
        <div className="flex flex-col gap-2.5">
          <input
            value={fields.title}
            onChange={(e) => setFields((prev) => ({ ...prev, title: e.target.value }))}
            aria-label={t('页面标题', 'Page title')}
            placeholder={t('输入页面标题…', 'Untitled page…')}
            className={cn(
              'w-full rounded-control border border-transparent bg-transparent px-1 py-1 text-page font-semibold',
              'tracking-[var(--tracking-tight)] text-content placeholder:text-content-tertiary',
              'hover:border-border-subtle focus-visible:border-border-strong focus-visible:bg-input',
            )}
          />

          <Collapsible
            variant="inline"
            open={propsOpen}
            onOpenChange={setPropsOpen}
            title={
              <span className="inline-flex items-center gap-1.5">
                <SlidersHorizontal className={ICO} aria-hidden="true" />
                <span>{t('页面属性（摘要、标签、AI 加载）', 'Page properties (summary, tags, AI loading)')}</span>
              </span>
            }
            badge={
              <div className="flex items-center gap-1.5">
                {fields.alwaysLoad && <Lozenge tone="info">{t('AI 自动加载', 'AI auto-load')}</Lozenge>}
                {propSummaryCount > 0 && (
                  <Lozenge tone="neutral" className="tabular">{propSummaryCount}</Lozenge>
                )}
              </div>
            }
          >
            <div className="grid grid-cols-1 gap-3 rounded-card border border-border-subtle bg-rail/50 p-3.5 sm:grid-cols-2">
              <Field label={t('页面摘要', 'Summary')} className="sm:col-span-2">
                <input
                  value={fields.summary}
                  onChange={(e) => setFields((prev) => ({ ...prev, summary: e.target.value }))}
                  placeholder={t('一句话概述页面主题，方便检索与卡片展示', 'Short summary for search and overview cards')}
                  className={INPUT_CLS}
                />
              </Field>

              <div className="flex flex-col gap-1 sm:col-span-2">
                <span className="inline-flex items-center gap-1 text-caption font-medium text-content-secondary">
                  <Tag className={ICO} aria-hidden="true" />
                  <span>{t('标签', 'Tags')}</span>
                </span>
                <div className="flex min-h-[var(--control-md)] flex-wrap items-center gap-1.5 rounded-control border border-border-strong bg-input px-2 py-1 focus-within:border-accent focus-within:shadow-ring">
                  {fields.tags.map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-2 py-0.5 text-caption text-content"
                    >
                      <span>{tag}</span>
                      <button
                        type="button"
                        aria-label={t('移除标签 {0}', 'Remove tag {0}', tag)}
                        onClick={() => removeTag(tag)}
                        className="inline-flex h-4 w-4 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-chip text-content-secondary hover:bg-hover hover:text-content cursor-pointer"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                  <input
                    value={tagDraft}
                    onChange={(e) => setTagDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeEvent(e)) return
                      if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
                        e.preventDefault()
                        addTag(tagDraft)
                      } else if (e.key === 'Backspace' && !tagDraft && fields.tags.length > 0) {
                        removeTag(fields.tags[fields.tags.length - 1]!)
                      }
                    }}
                    onBlur={() => { if (tagDraft.trim()) addTag(tagDraft) }}
                    aria-label={t('添加标签', 'Add tag')}
                    placeholder={fields.tags.length ? t('继续输入并回车…', 'Add another…') : t('输入标签后按回车或逗号添加', 'Type tag and press Enter')}
                    className="min-w-[140px] flex-1 border-0 bg-transparent py-0.5 text-ui text-content outline-none"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-2 rounded-control border border-border-subtle bg-card px-3 py-2">
                <div className="flex items-center justify-between gap-3">
                  <Tooltip content={t('开启后，该页面会自动带入关联项目的 AI 对话上下文', 'Automatically included in linked project AI context')}>
                    <div className="flex min-w-0 items-center gap-2">
                      <Sparkles className={`${ICO} shrink-0 text-status-info-fg`} aria-hidden="true" />
                      <div className="min-w-0">
                        <div className="text-ui font-medium text-content">{t('AI 自动加载', 'AI auto-load')}</div>
                        <div className="text-micro text-content-secondary">
                          {t('自动带入关联项目的 AI 上下文', 'Auto-load into project AI chats')}
                        </div>
                      </div>
                    </div>
                  </Tooltip>
                  <Switch
                    checked={fields.alwaysLoad}
                    onCheckedChange={(checked) => setFields((prev) => ({ ...prev, alwaysLoad: checked }))}
                    ariaLabel={t('AI 自动加载', 'AI auto-load')}
                  />
                </div>
                {fields.alwaysLoad && (
                  <div className="flex flex-wrap items-center gap-1 border-t border-border-subtle pt-2 text-micro">
                    <span className="text-content-secondary">{t('生效项目：', 'Applies to:')}</span>
                    {audienceProjects.length > 0 ? (
                      <>
                        {audienceProjects.slice(0, 6).map((ap) => (
                          <span
                            key={ap.id}
                            className="inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-content"
                          >
                            <span>{formatWikiProjectLabel(ap, projects)}</span>
                            {ap.mode === 'inherited' && (
                              <span className="text-content-tertiary">{t('继承', 'inherited')}</span>
                            )}
                          </span>
                        ))}
                        {audienceProjects.length > 6 && (
                          <span className="text-content-tertiary tabular">{`+${audienceProjects.length - 6}`}</span>
                        )}
                      </>
                    ) : (
                      <span className="text-content-tertiary">
                        {t('暂无项目可读此目录', 'No projects can read this folder')}
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-1">
                <span className="inline-flex items-center gap-1 text-caption font-medium text-content-secondary">
                  <Calendar className={ICO} aria-hidden="true" />
                  <span>{t('复核日期（可选）', 'Review date (optional)')}</span>
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="date"
                    value={fields.reviewAfter}
                    onChange={(e) => setFields((prev) => ({ ...prev, reviewAfter: e.target.value }))}
                    aria-label={t('复核日期', 'Review date')}
                    className={cn(INPUT_CLS, 'flex-1 tabular')}
                  />
                  {fields.reviewAfter && (
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={tr('清空')}
                      onClick={() => setFields((prev) => ({ ...prev, reviewAfter: '' }))}
                    >
                      <X className={ICO} aria-hidden="true" />
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </Collapsible>
        </div>
      )}

      {/* Editor Surface */}
      {mode === 'wysiwyg' ? (
        <Suspense fallback={<SkeletonCard rows={6} />}>
          <WikiWysiwygEditor
            value={body}
            onChange={setBody}
            onSave={() => void handleSave()}
            pages={linkOptions}
            placeholder={t('开始编写内容… 输入 [[ 插入页面双链', 'Start writing… Type [[ to insert a page link')}
            ariaLabel={t('知识库富文本编辑器', 'Wiki rich text editor')}
          />
        </Suspense>
      ) : (
        <Suspense fallback={<SkeletonCard rows={6} />}>
          <MarkdownEditor
            value={sourceText}
            onChange={setSourceText}
            onSave={() => void handleSave()}
            pages={linkOptions}
            minHeight="480px"
            ariaLabel={tr('Markdown 正文和 YAML 文件头')}
          />
        </Suspense>
      )}

      {saveErr && (
        <div
          role="alert"
          className="rounded-control border border-status-danger-stroke bg-status-danger-bg px-3 py-2 text-caption text-status-danger-fg"
        >
          {saveErr}
        </div>
      )}

      {/* Frictionless Save Bar */}
      <div className="flex flex-col gap-2.5 rounded-card border border-border-subtle bg-rail/70 p-3 sm:flex-row sm:items-center">
        <input
          value={rationale}
          onChange={(e) => setRationale(e.target.value)}
          aria-label={t('变更说明（可选）', 'Change note (optional)')}
          placeholder={autoPlaceholder}
          className={cn(INPUT_CLS, 'min-w-0 flex-1')}
        />
        <div className="flex shrink-0 items-center justify-end gap-2">
          <Button disabled={saveBusy} onClick={onCancel}>{tr('取消')}</Button>
          <Button variant="primary" disabled={saveBusy} onClick={() => void handleSave()}>
            <Save className={ICO} aria-hidden="true" />
            <span>{tr('保存')}</span>
          </Button>
        </div>
      </div>
    </div>
  )
}
