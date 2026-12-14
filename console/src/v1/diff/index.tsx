// Orca-style Side-by-Side Code Diff (`V1DiffPanel`) for Console v1.
// Solves classic `task-diff-panel.tsx` long-path tab wrapping completely:
// - Left collapsible 256px changed-file tree (28px dense rows, font-mono text-xs, +N/-M counts,
//   status letters A/M/D/R, Viewed check marks, top filter, path-compressed folders).
// - Right continuous scrollable patch stream with sticky per-file headers, Unified/Split toggle,
//   click-to-jump sync, per-(taskId, runId, revision) isolated line annotations, rework submission,
//   and native `<dialog>` Checkpoint rollback.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  MessageSquarePlus,
  PanelLeft,
  RotateCcw,
  Rows3,
  Search,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { canContinueTaskState } from '@shared/task-semantics.ts';
import { api, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, taskQuery, tasksQuery } from '@/lib/queries';
import type { FileChange, TaskDiffFile, TaskDiffResponse } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Badge, V1Button, V1ConfirmDialog, V1Empty } from '../primitives.tsx';
import {
  annotationScopeKey,
  buildDiffTree,
  buildSplitRows,
  fallbackChangesToDiffFiles,
  formatV1AnnotationsMarkdown,
  parseUnifiedPatch,
  type DiffTreeNode,
  type ParsedDiffLine,
  type V1LineAnnotation,
} from './diff-model.ts';

export interface V1CheckpointCommit {
  commit: string;
  label?: string;
}

export interface V1DiffPanelProps {
  taskId: string;
  taskState: string;
  taskRevision?: number | null;
  expectedModelVersion?: number;
  selectedRunId?: string | null;
  fallbackChanges?: readonly FileChange[];
  checkpointCommits?: readonly V1CheckpointCommit[];
  /** Default view mode; Split shines on wide panes, Unified fits narrow inspectors. */
  defaultMode?: 'unified' | 'split';
  /** Start with left file tree open (defaults true; user can always collapse/expand). */
  defaultTreeOpen?: boolean;
  onSubmitted?: () => void;
  className?: string;
}

const STATUS_STYLE: Record<TaskDiffFile['status'], { letter: string; cls: string }> = {
  added: { letter: 'A', cls: 'text-[var(--state-success)]' },
  modified: { letter: 'M', cls: 'text-[var(--state-running)]' },
  deleted: { letter: 'D', cls: 'text-[var(--state-failed)]' },
  renamed: { letter: 'R', cls: 'text-[var(--state-waiting)]' },
};

function DiffTreeNodes({
  nodes,
  depth,
  activePath,
  viewedPaths,
  annotationCountByPath,
  collapsedDirs,
  onToggleDir,
  onSelectFile,
  onToggleViewed,
}: {
  nodes: readonly DiffTreeNode[];
  depth: number;
  activePath: string | null;
  viewedPaths: ReadonlySet<string>;
  annotationCountByPath: ReadonlyMap<string, number>;
  collapsedDirs: ReadonlySet<string>;
  onToggleDir: (dirId: string) => void;
  onSelectFile: (path: string) => void;
  onToggleViewed: (path: string) => void;
}) {
  const { t } = useI18n();
  return (
    <ul role="group" className="flex flex-col">
      {nodes.map((node) => {
        if (node.kind === 'dir') {
          const isClosed = collapsedDirs.has(node.id);
          return (
            <li key={node.id}>
              <button
                type="button"
                aria-expanded={!isClosed}
                onClick={() => onToggleDir(node.id)}
                style={{ paddingLeft: `${8 + depth * 12}px` }}
                className="flex h-7 w-full cursor-pointer items-center gap-1.5 pr-2 text-left font-mono text-[11px] text-[var(--fg-secondary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                title={node.fullPath}
              >
                {isClosed ? (
                  <ChevronRight className="size-3 flex-none text-[var(--fg-faint)]" aria-hidden="true" />
                ) : (
                  <ChevronDown className="size-3 flex-none text-[var(--fg-faint)]" aria-hidden="true" />
                )}
                {isClosed ? (
                  <Folder className="size-3.5 flex-none text-[var(--fg-tertiary)]" strokeWidth={1.6} aria-hidden="true" />
                ) : (
                  <FolderOpen className="size-3.5 flex-none text-[var(--fg-tertiary)]" strokeWidth={1.6} aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate">{node.name}</span>
                <span className="flex-none text-[10px] text-[var(--fg-faint)] tabular-nums">{node.fileCount}</span>
              </button>
              {!isClosed ? (
                <DiffTreeNodes
                  nodes={node.children}
                  depth={depth + 1}
                  activePath={activePath}
                  viewedPaths={viewedPaths}
                  annotationCountByPath={annotationCountByPath}
                  collapsedDirs={collapsedDirs}
                  onToggleDir={onToggleDir}
                  onSelectFile={onSelectFile}
                  onToggleViewed={onToggleViewed}
                />
              ) : null}
            </li>
          );
        }

        const { file } = node;
        const active = activePath === file.path;
        const viewed = viewedPaths.has(file.path);
        const noteCount = annotationCountByPath.get(file.path) ?? 0;
        const st = STATUS_STYLE[file.status];

        return (
          <li key={node.id} className="group/treefile flex h-7 items-center">
            <button
              type="button"
              data-slot="v1-diff-tree-file"
              data-path={file.path}
              aria-current={active ? 'true' : undefined}
              onClick={() => onSelectFile(file.path)}
              style={{ paddingLeft: `${12 + depth * 12}px` }}
              title={file.path}
              className={cn(
                'flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 pr-1.5 text-left font-mono text-xs transition-[background-color,color] duration-[75ms]',
                active
                  ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-primary)] hover:bg-[var(--bg-hover)]',
              )}
            >
              <span className={cn('w-3 flex-none text-center text-[10.5px] font-semibold', st.cls)}>
                {st.letter}
              </span>
              <span className={cn('min-w-0 flex-1 truncate', viewed && 'text-[var(--fg-tertiary)] line-through')}>
                {node.name}
              </span>
              {noteCount > 0 ? (
                <span className="inline-flex h-4 min-w-4 flex-none items-center justify-center rounded-full bg-[var(--cta-bg)] px-1 text-[9.5px] leading-none font-semibold text-[var(--cta-fg)] tabular-nums">
                  {noteCount}
                </span>
              ) : null}
              <span className="flex flex-none items-center gap-1 text-[10.5px] tabular-nums">
                {file.additions > 0 ? <span className="text-[var(--state-success)]">+{file.additions}</span> : null}
                {file.deletions > 0 ? <span className="text-[var(--state-failed)]">-{file.deletions}</span> : null}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={viewed}
              aria-label={viewed ? t('v1.diff.markUnviewed') : t('v1.diff.markViewed')}
              title={viewed ? t('v1.diff.markUnviewed') : t('v1.diff.markViewed')}
              onClick={() => onToggleViewed(file.path)}
              className={cn(
                'mr-1.5 inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] transition-colors duration-[75ms]',
                viewed
                  ? 'text-[var(--state-success)]'
                  : 'text-[var(--fg-faint)] opacity-0 group-hover/treefile:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:opacity-100',
              )}
            >
              <Check className="size-3" strokeWidth={2} aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function V1DiffPanel({
  taskId,
  taskState,
  taskRevision = null,
  selectedRunId = null,
  fallbackChanges,
  checkpointCommits,
  defaultMode = 'unified',
  defaultTreeOpen = true,
  expectedModelVersion,
  onSubmitted,
  className,
}: V1DiffPanelProps) {
  const { t } = useI18n();
  const client = useQueryClient();
  const diffQueryKey = useMemo(
    () => [PAGE, 'task-diff', taskId, selectedRunId ?? null] as const,
    [taskId, selectedRunId],
  );

  const { data, isPending, isError } = useQuery({
    queryKey: diffQueryKey,
    queryFn: ({ signal }) => api<TaskDiffResponse>(
      `/api/tasks/${encodeURIComponent(taskId)}/diff${selectedRunId ? `?run=${encodeURIComponent(selectedRunId)}` : ''}`,
      { signal },
    ),
    retry: false,
  });

  const scopeKey = annotationScopeKey(taskId, selectedRunId, taskRevision);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!panel || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(panel);
    return () => observer.disconnect();
  }, [panel]);
  const narrow = width !== null && width < 800;
  const [treeOverride, setTreeOpen] = useState<boolean | null>(null);
  const treeOpen = !narrow && (treeOverride ?? defaultTreeOpen);
  const treeDialog = useRef<HTMLDialogElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [modeOverride, setMode] = useState<'unified' | 'split' | null>(null);
  const canSplit = width === null || width - (treeOpen ? 256 : 0) >= 660;
  const mode = canSplit ? modeOverride ?? (width === null ? defaultMode : 'split') : 'unified';
  const [search, setSearch] = useState('');
  const [activePath, setActivePath] = useState<string | null>(null);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());
  const [viewedByScope, setViewedByScope] = useState<Record<string, string[]>>({});
  const [annotationsByScope, setAnnotationsByScope] = useState<Record<string, V1LineAnnotation[]>>({});
  const [editing, setEditing] = useState<{ scopeKey: string; path: string; line: number; code: string; storageKey: string } | null>(null);
  const [draftComment, setDraftComment] = useState('');
  const [staleConfirmed, setStaleConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  // Checkpoint rollback state (routed via native `<dialog>` `V1ConfirmDialog`).
  const [rollbackTarget, setRollbackTarget] = useState('');
  const [rollbackConfirmOpen, setRollbackConfirmOpen] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());

  const distinctCheckpoints = useMemo(() => {
    const seen = new Set<string>();
    const list: V1CheckpointCommit[] = [];
    for (const item of checkpointCommits ?? []) {
      const sha = item.commit.trim();
      if (!sha || seen.has(sha)) continue;
      seen.add(sha);
      list.push({ commit: sha, label: item.label });
    }
    return list;
  }, [checkpointCommits]);

  useEffect(() => {
    if (distinctCheckpoints.length >= 2 && !distinctCheckpoints.some((c) => c.commit === rollbackTarget)) {
      const fallback = distinctCheckpoints.find((c) => c.commit !== data?.commit) ?? distinctCheckpoints[0]!;
      setRollbackTarget(fallback.commit);
    }
  }, [distinctCheckpoints, rollbackTarget, data?.commit]);

  // Clear inline editor if the user switches run/revision scope so edits never write into the wrong scope.
  useEffect(() => {
    setEditing((prev) => (prev && prev.scopeKey !== scopeKey ? null : prev));
    setStaleConfirmed(false);
    setSubmitError(null);
  }, [scopeKey]);

  useEffect(() => {
    if (editing) editorRef.current?.focus();
  }, [editing]);

  const rawFiles = useMemo<TaskDiffFile[]>(() => {
    if (!isError && data && data.source !== 'none' && data.files.length > 0) {
      return data.files;
    }
    if (fallbackChanges && fallbackChanges.length > 0) {
      return fallbackChangesToDiffFiles(fallbackChanges);
    }
    return [];
  }, [data, isError, fallbackChanges]);

  const filteredFiles = useMemo(() => {
    const kw = search.trim().toLowerCase();
    if (!kw) return rawFiles;
    return rawFiles.filter((file) => file.path.toLowerCase().includes(kw));
  }, [rawFiles, search]);

  const treeNodes = useMemo(() => buildDiffTree(filteredFiles), [filteredFiles]);

  const totals = useMemo(
    () => rawFiles.reduce(
      (acc, f) => ({ additions: acc.additions + f.additions, deletions: acc.deletions + f.deletions }),
      { additions: 0, deletions: 0 },
    ),
    [rawFiles],
  );

  const viewedPaths = useMemo(
    () => new Set(viewedByScope[scopeKey] ?? []),
    [viewedByScope, scopeKey],
  );

  const annotations = annotationsByScope[scopeKey] ?? [];
  const annotationCountByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const ann of annotations) {
      map.set(ann.path, (map.get(ann.path) ?? 0) + 1);
    }
    return map;
  }, [annotations]);

  const currentCommit = data?.commit ?? null;
  const staleAnnotation = useMemo(
    () => annotations.find((ann) => ann.commit !== null && currentCommit !== null && ann.commit !== currentCommit) ?? null,
    [annotations, currentCommit],
  );
  const isStale = staleAnnotation !== null;

  function toggleDir(dirId: string): void {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirId)) next.delete(dirId);
      else next.add(dirId);
      return next;
    });
  }

  function toggleFileCollapse(path: string): void {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function toggleViewed(path: string): void {
    const isNowViewed = !viewedPaths.has(path);
    setViewedByScope((prev) => {
      const cur = new Set(prev[scopeKey] ?? []);
      if (isNowViewed) cur.add(path);
      else cur.delete(path);
      return { ...prev, [scopeKey]: [...cur] };
    });
    // Auto-collapse viewed files in the continuous stream (classic GitHub/Orca review flow).
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (isNowViewed) next.add(path);
      else next.delete(path);
      return next;
    });
  }

  function jumpToFile(path: string): void {
    treeDialog.current?.close();
    setActivePath(path);
    setCollapsedFiles((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
    const el = sectionRefs.current.get(path);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  async function copyPath(path: string): Promise<void> {
    setCopiedPath(null);
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
      window.setTimeout(() => setCopiedPath(cur => cur === path ? null : cur), 1500);
    } catch {
      setCopyError(path);
    }
  }

  function openEditor(path: string, line: number, code: string): void {
    const storageKey = JSON.stringify(['tycho.diff.note', scopeKey, path, line]);
    setEditing({ scopeKey, path, line, code, storageKey });
    try { setDraftComment(sessionStorage.getItem(storageKey) ?? ''); }
    catch { setDraftComment(''); }
  }

  function changeDraft(text: string): void {
    if (!editing) return;
    setDraftComment(text);
    try {
      if (text) sessionStorage.setItem(editing.storageKey, text);
      else sessionStorage.removeItem(editing.storageKey);
    } catch { /* Continue editing when storage is unavailable. */ }
  }

  function saveAnnotation(): void {
    if (!editing || editing.scopeKey !== scopeKey) return;
    const trimmed = draftComment.trim();
    if (!trimmed) return;
    const nextNote: V1LineAnnotation = {
      id: `${scopeKey}:${editing.path}:${editing.line}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
      scopeKey,
      runId: selectedRunId,
      revision: taskRevision,
      path: editing.path,
      line: editing.line,
      code: editing.code,
      comment: trimmed,
      commit: currentCommit,
    };
    setAnnotationsByScope((prev) => ({
      ...prev,
      [scopeKey]: [...(prev[scopeKey] ?? []), nextNote],
    }));
    changeDraft('');
    setEditing(null);
  }

  function removeAnnotation(id: string): void {
    setAnnotationsByScope((prev) => ({
      ...prev,
      [scopeKey]: (prev[scopeKey] ?? []).filter((item) => item.id !== id),
    }));
  }

  function clearScopeAnnotations(): void {
    setAnnotationsByScope((prev) => {
      const next = { ...prev };
      delete next[scopeKey];
      return next;
    });
  }

  function rebaseAnnotations(): void {
    setAnnotationsByScope((prev) => ({
      ...prev,
      [scopeKey]: (prev[scopeKey] ?? []).map((item) => ({ ...item, commit: currentCommit })),
    }));
    setStaleConfirmed(false);
  }

  function onEditorKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      setEditing(null);
      return;
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      saveAnnotation();
    }
  }

  async function submitAnnotations(): Promise<void> {
    if (annotations.length === 0 || submitting) return;
    if (isStale && !staleConfirmed) return;
    setSubmitting(true);
    setSubmitError(null);
    const payload = formatV1AnnotationsMarkdown(annotations, currentCommit);
    const cas = expectedModelVersion === undefined ? {} : { expected_model_version: expectedModelVersion };
    try {
      await post(`/api/tasks/${encodeURIComponent(taskId)}/${canContinueTaskState(taskState) ? 'continue' : 'inputs'}`, canContinueTaskState(taskState) ? { note: payload, ...cas } : { text: payload, ...cas });
      await Promise.all([
        client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey }),
        client.invalidateQueries({ queryKey: tasksQuery.queryKey }),
        client.invalidateQueries({ queryKey: [PAGE] }),
      ]);
      clearScopeAnnotations();
      setStaleConfirmed(false);
      onSubmitted?.();
    } catch (err) {
      setSubmitError(messageOf(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function confirmRollback(): Promise<void> {
    if (!rollbackTarget || rollingBack) return;
    setRollingBack(true);
    setRollbackError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(taskId)}/rollback`, { commit: rollbackTarget, ...(expectedModelVersion === undefined ? {} : { expected_model_version: expectedModelVersion }) });
      await Promise.all([
        client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey }),
        client.invalidateQueries({ queryKey: diffQueryKey }),
      ]);
      setRollbackConfirmOpen(false);
    } catch (err) {
      setRollbackError(messageOf(err));
    } finally {
      setRollingBack(false);
    }
  }

  if (isPending) {
    return (
      <div role="status" className={cn('flex flex-1 items-center justify-center p-6 text-xs text-[var(--fg-tertiary)]', className)}>
        {t('v1.diff.loading')}
      </div>
    );
  }

  if (rawFiles.length === 0) {
    return (
      <div className={cn('flex flex-1 items-center justify-center', className)}>
        <V1Empty
          icon={<FileDiff className="size-6" strokeWidth={1.5} />}
          title={t('v1.diff.noFilesTitle')}
          description={(!isError && data?.reason) || t('v1.diff.noFilesDesc')}
        />
      </div>
    );
  }

  const viewedCount = rawFiles.filter((f) => viewedPaths.has(f.path)).length;
  const effectiveActivePath = activePath ?? filteredFiles[0]?.path ?? null;

  const renderInlineAnnotationControls = (filePath: string, lineNumber: number | null) => {
    if (lineNumber === null) return null;
    const lineNotes = annotations.filter((a) => a.path === filePath && a.line === lineNumber);
    const isEditing = Boolean(editing && editing.scopeKey === scopeKey && editing.path === filePath && editing.line === lineNumber);
    if (lineNotes.length === 0 && !isEditing) return null;

    return (
      <>
        {lineNotes.map((ann) => (
          <div
            key={ann.id}
            data-slot="v1-diff-annotation"
            className="flex items-start gap-2 border-y border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 font-sans text-xs"
          >
            <span className="flex-none rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--fg-primary)]">
              L{ann.line}
            </span>
            <p className="min-w-0 flex-1 whitespace-pre-wrap text-[var(--fg-primary)] wrap-anywhere">{ann.comment}</p>
            <V1Button
              size="icon"
              variant="ghost"
              className="size-5"
              aria-label={t('tsk.diff.deleteAnnotationAria', { path: ann.path, line: ann.line })}
              onClick={() => removeAnnotation(ann.id)}
            >
              <X className="size-3" aria-hidden="true" />
            </V1Button>
          </div>
        ))}
        {isEditing ? (
          <div
            data-slot="v1-diff-editor"
            className="border-y border-[var(--border-section)] bg-[var(--surface-subtle)] px-3 py-2.5 font-sans"
          >
            <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-[var(--fg-secondary)]">
              <span className="truncate font-mono">{t('v1.diff.annotatingLine', { path: filePath, line: lineNumber })}</span>
              <span className="flex-none text-[10.5px] text-[var(--fg-tertiary)]">{t('v1.diff.noteShortcut')}</span>
            </div>
            <textarea
              ref={editorRef}
              rows={2}
              value={draftComment}
              onChange={(event) => changeDraft(event.target.value)}
              onKeyDown={onEditorKeyDown}
              placeholder={t('v1.diff.notePlaceholder')}
              aria-label={t('v1.diff.annotatingLine', { path: filePath, line: lineNumber })}
              className="w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] p-2 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
            />
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <V1Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  changeDraft('');
                  setEditing(null);
                }}
              >
                {t('common.cancel')}
              </V1Button>
              <V1Button size="xs" variant="primary" disabled={!draftComment.trim()} onClick={saveAnnotation}>
                {t('v1.diff.saveNote')}
              </V1Button>
            </div>
          </div>
        ) : null}
      </>
    );
  };

  const fileTree = (
    <aside
      data-slot="v1-diff-tree"
      aria-label={t('v1.diff.searchAria')}
      className="flex h-full w-full min-h-0 flex-1 flex-col border-r border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
    >
      {/* Tree Filter + Viewed Counter */}
      <div className="flex flex-none flex-col gap-1.5 border-b border-[var(--border-subtle)] p-2">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]"
            strokeWidth={1.65}
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('v1.diff.searchPlaceholder')}
            aria-label={t('v1.diff.searchAria')}
            autoComplete="off"
            className="h-7 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] pr-2 pl-7 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
          />
        </div>
        <div className="flex items-center justify-between px-1 text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
          <span>{t('v1.diff.viewedProgress', { viewed: viewedCount, total: rawFiles.length })}</span>
          <span className="font-mono">
            {filteredFiles.length}/{rawFiles.length}
          </span>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] py-1">
        {filteredFiles.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-[var(--fg-tertiary)]">
            {t('v1.diff.noMatchFilter')}
          </p>
        ) : (
          <DiffTreeNodes
            nodes={treeNodes}
            depth={0}
            activePath={effectiveActivePath}
            viewedPaths={viewedPaths}
            annotationCountByPath={annotationCountByPath}
            collapsedDirs={collapsedDirs}
            onToggleDir={toggleDir}
            onSelectFile={jumpToFile}
            onToggleViewed={toggleViewed}
          />
        )}
      </div>
    </aside>
  );

  return (
    <div
      ref={setPanel}
      data-slot="v1-diff-panel"
      data-scope={scopeKey}
      className={cn('flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]', className)}
    >
      {/* Top 40px Diff Toolbar */}
      <div className="flex min-h-10 flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <V1Button
            size="icon"
            variant={treeOpen ? 'secondary' : 'ghost'}
            className="size-6"
            aria-expanded={narrow ? pickerOpen : treeOpen}
            aria-label={t('v1.diff.toggleTree')}
            title={t('v1.diff.toggleTree')}
            onClick={() => {
              if (narrow) {
                treeDialog.current?.showModal();
                setPickerOpen(true);
              } else setTreeOpen(!treeOpen);
            }}
          >
            <PanelLeft className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
          </V1Button>

          <V1Badge tone={data?.source === 'git' ? 'running' : 'neutral'}>
            {data?.source === 'git' ? t('v1.diff.sourceGit') : t('v1.diff.sourceExecutor')}
          </V1Badge>

          {data?.branch ? (
            <span className="inline-flex max-w-[160px] items-center gap-1 font-mono text-[11px] text-[var(--fg-secondary)]">
              <GitBranch className="size-3 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
              <span className="truncate" title={data.branch}>{data.branch}</span>
            </span>
          ) : null}

          {data?.commit ? (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--fg-tertiary)]" title={data.commit}>
              <GitCommitHorizontal className="size-3 flex-none" aria-hidden="true" />
              <span>{data.commit.slice(0, 8)}</span>
            </span>
          ) : null}

          <span className="text-[11px] text-[var(--fg-tertiary)] tabular-nums">
            {t('v1.diff.filesCount', { count: rawFiles.length })}
          </span>
          <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums">
            <span className="text-[var(--state-success)]">+{totals.additions}</span>
            <span className="text-[var(--state-failed)]">-{totals.deletions}</span>
          </span>
          {data?.truncated ? <V1Badge tone="waiting">{t('v1.diff.truncated')}</V1Badge> : null}
        </div>

        <div className="flex flex-none flex-wrap items-center gap-1.5">
          {/* Unified / Split Toggle */}
          <div
            role="group"
            aria-label={t('v1.diff.modeAria')}
            className="inline-flex items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={mode === 'unified'}
              onClick={() => setMode('unified')}
              className={cn(
                'inline-flex h-5 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] font-medium transition-colors duration-[75ms]',
                mode === 'unified'
                  ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              <Rows3 className="size-3" aria-hidden="true" />
              <span>{t('v1.diff.modeUnified')}</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === 'split'}
              disabled={!canSplit}
              onClick={() => setMode('split')}
              className={cn(
                'inline-flex h-5 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] font-medium transition-colors duration-[75ms]',
                mode === 'split'
                  ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                  : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              <Columns2 className="size-3" aria-hidden="true" />
              <span>{t('v1.diff.modeSplit')}</span>
            </button>
          </div>

          {/* Checkpoint Rollback */}
          {distinctCheckpoints.length >= 2 ? (
            <div className="flex items-center gap-1">
              <select
                aria-label={t('v1.diff.rollbackLabel')}
                value={rollbackTarget}
                onChange={(event) => setRollbackTarget(event.target.value)}
                className="h-6 max-w-[140px] rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-1.5 font-mono text-[11px] text-[var(--fg-primary)]"
              >
                {distinctCheckpoints.map((cp) => (
                  <option key={cp.commit} value={cp.commit}>
                    {cp.label ? `${cp.label} (${cp.commit.slice(0, 7)})` : cp.commit.slice(0, 8)}
                  </option>
                ))}
              </select>
              <V1Button
                size="xs"
                variant="secondary"
                disabled={!rollbackTarget || rollingBack}
                onClick={() => {
                  setRollbackError(null);
                  setRollbackConfirmOpen(true);
                }}
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                <span>{t('v1.diff.rollbackBtn')}</span>
              </V1Button>
            </div>
          ) : null}
        </div>
      </div>

      {/* Main Orca Side-by-Side Split: Collapsible 256px File Tree + Continuous Patch Body */}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-clip">
        {treeOpen ? (
          <div className="w-[256px] flex-none">{fileTree}</div>
        ) : null}

        {narrow && <dialog ref={treeDialog} aria-label={t('v1.diff.searchAria')}
          className="v1-dialog m-auto h-[min(75dvh,36rem)] w-[min(24rem,95vw)] overflow-hidden p-0 open:flex open:flex-col"
          onClose={() => setPickerOpen(false)}>
          <div className="flex items-center justify-between px-3 py-2">
            <h3 className="text-sm font-medium">{t('v1.diff.searchAria')}</h3>
            <form method="dialog"><V1Button type="submit" size="icon" aria-label={t('common.close')}><X className="size-4" /></V1Button></form>
          </div>
          {fileTree}
        </dialog>}
        {/* Right Continuous Scrollable Patch Stream */}
        <div
          data-slot="v1-diff-stream"
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]"
        >
          <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
            {filteredFiles.length === 0 ? (
              <V1Empty title={t('v1.diff.noMatchFilter')} />
            ) : (
              <div className="divide-y divide-[var(--border-section)]">
                {filteredFiles.map((file) => {
                  const collapsed = collapsedFiles.has(file.path);
                  const viewed = viewedPaths.has(file.path);
                  const st = STATUS_STYLE[file.status];
                  const parsed: ParsedDiffLine[] = collapsed ? [] : parseUnifiedPatch(file.patch);
                  const splitRows = !collapsed && mode === 'split' ? buildSplitRows(parsed) : [];

                  return (
                    <section
                      key={file.path}
                      data-slot="v1-diff-file-section"
                      data-file-path={file.path}
                      ref={(el) => {
                        if (el) sectionRefs.current.set(file.path, el);
                        else sectionRefs.current.delete(file.path);
                      }}
                      className="min-w-0"
                    >
                      {/* Sticky 36px File Header */}
                      <header className="sticky top-0 z-10 flex h-9 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <button
                            type="button"
                            aria-expanded={!collapsed}
                            aria-label={file.path}
                            onClick={() => toggleFileCollapse(file.path)}
                            className="inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                          >
                            {collapsed ? (
                              <ChevronRight className="size-3.5" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="size-3.5" aria-hidden="true" />
                            )}
                          </button>
                          <span className={cn('w-3 flex-none text-center font-mono text-[11px] font-semibold', st.cls)}>
                            {st.letter}
                          </span>
                          <span
                            className="min-w-0 truncate font-mono text-xs font-medium text-[var(--fg-primary)]"
                            title={file.path}
                          >
                            {file.path}
                          </span>
                          <button
                            type="button"
                            aria-label={t('v1.diff.copyPath')}
                            title={copiedPath === file.path ? t('v1.diff.copiedPath') : t('v1.diff.copyPath')}
                            onClick={() => copyPath(file.path)}
                            className="inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-faint)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                          >
                            {copiedPath === file.path ? (
                              <Check className="size-3 text-[var(--state-success)]" aria-hidden="true" />
                            ) : (
                              <Copy className="size-3" aria-hidden="true" />
                            )}
                          </button>
                        </div>

                        <div className="flex flex-none items-center gap-2.5 text-[11px]">
                          <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                            <span className="text-[var(--state-success)]">+{file.additions}</span>
                            <span className="text-[var(--state-failed)]">-{file.deletions}</span>
                          </span>
                          <button
                            type="button"
                            aria-pressed={viewed}
                            onClick={() => toggleViewed(file.path)}
                            className={cn(
                              'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] border px-2 text-[11px] font-medium transition-colors duration-[75ms]',
                              viewed
                                ? 'border-[var(--success-border)] bg-[var(--state-success-soft)] text-[var(--state-success)]'
                                : 'border-[var(--border-input)] bg-[var(--surface-primary)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                            )}
                          >
                            <Check className="size-3" strokeWidth={2} aria-hidden="true" />
                            <span>{t('v1.diff.markViewed')}</span>
                          </button>
                        </div>
                      </header>

                      {copyError === file.path && <p role="alert" className="px-3 py-1 text-xs">{t('tsk.diag.copyFailed')} · <code className="select-all wrap-anywhere">{file.path}</code></p>}
                      {/* File Patch Body */}
                      {collapsed ? null : parsed.length === 0 ? (
                        <p className="px-4 py-3 text-xs text-[var(--fg-tertiary)]">{t('v1.diff.noPatchText')}</p>
                      ) : mode === 'split' ? (
                        <div className="overflow-x-auto font-mono text-[12px] leading-5">
                          {splitRows.map((row) => {
                            if (row.kind === 'hunk' || row.kind === 'meta') {
                              return (
                                <div
                                  key={row.key}
                                  className={cn(
                                    'border-b border-[var(--border-subtle)] px-3 py-0.5 text-[11px]',
                                    row.kind === 'hunk'
                                      ? 'bg-[var(--surface-muted)] text-[var(--fg-secondary)]'
                                      : 'bg-[var(--surface-subtle)] text-[var(--fg-tertiary)]',
                                  )}
                                >
                                  {row.headerText}
                                </div>
                              );
                            }
                            const rightLine = row.right;
                            const canAnnotate = Boolean(rightLine && (rightLine.kind === 'add' || rightLine.kind === 'context') && rightLine.newLine !== null);
                            return (
                              <div key={row.key}>
                                <div className="group/diffline grid grid-cols-2 border-b border-[var(--border-subtle)] last:border-b-0">
                                  {/* Left (Old) Side */}
                                  <div
                                    className={cn(
                                      'flex min-w-0 border-r border-[var(--border-subtle)]',
                                      row.left?.kind === 'del' && 'bg-[var(--state-failed-soft)]',
                                      !row.left && 'bg-[var(--surface-subtle)]',
                                    )}
                                  >
                                    <span className="w-8 flex-none select-none border-r border-[var(--border-subtle)] px-1 py-0.5 text-right text-[10.5px] text-[var(--fg-faint)] tabular-nums">
                                      {row.left?.oldLine ?? ''}
                                    </span>
                                    <span className="w-3.5 flex-none select-none py-0.5 text-center text-[var(--fg-tertiary)]">
                                      {row.left?.prefix ?? ''}
                                    </span>
                                    <span className="min-w-0 flex-1 py-0.5 pr-2 whitespace-pre-wrap break-words">
                                      {row.left?.content ?? ''}
                                    </span>
                                  </div>
                                  {/* Right (New) Side */}
                                  <div
                                    className={cn(
                                      'relative flex min-w-0',
                                      rightLine?.kind === 'add' && 'bg-[var(--state-success-soft)]',
                                      !rightLine && 'bg-[var(--surface-subtle)]',
                                    )}
                                  >
                                    <span className="w-8 flex-none select-none border-r border-[var(--border-subtle)] px-1 py-0.5 text-right text-[10.5px] text-[var(--fg-faint)] tabular-nums">
                                      {rightLine?.newLine ?? ''}
                                    </span>
                                    <span className="w-3.5 flex-none select-none py-0.5 text-center text-[var(--fg-tertiary)]">
                                      {rightLine?.prefix ?? ''}
                                    </span>
                                    <span className="min-w-0 flex-1 py-0.5 pr-2 whitespace-pre-wrap break-words">
                                      {rightLine?.content ?? ''}
                                    </span>
                                    {canAnnotate && rightLine && rightLine.newLine !== null ? (
                                      <button
                                        type="button"
                                        aria-label={t('v1.diff.addNoteAria', { line: rightLine.newLine })}
                                        onClick={() => openEditor(file.path, rightLine.newLine!, rightLine.content)}
                                        className="absolute top-0.5 right-1 z-[1] inline-flex cursor-pointer items-center gap-0.5 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-1.5 font-sans text-[10.5px] text-[var(--fg-secondary)] opacity-0 transition-opacity duration-[75ms] group-hover/diffline:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:opacity-100"
                                      >
                                        <MessageSquarePlus className="size-3" aria-hidden="true" />
                                        <span>{t('v1.diff.addNote')}</span>
                                      </button>
                                    ) : null}
                                  </div>
                                </div>
                                {canAnnotate ? renderInlineAnnotationControls(file.path, rightLine?.newLine ?? null) : null}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="overflow-x-auto font-mono text-[12px] leading-5">
                          {parsed.map((line) => {
                            const canAnnotate = (line.kind === 'add' || line.kind === 'context') && line.newLine !== null;
                            return (
                              <div key={line.key}>
                                <div
                                  className={cn(
                                    'group/diffline relative flex items-stretch border-b border-[var(--border-subtle)] last:border-b-0',
                                    line.kind === 'add' && 'bg-[var(--state-success-soft)]',
                                    line.kind === 'del' && 'bg-[var(--state-failed-soft)]',
                                    line.kind === 'hunk' && 'bg-[var(--surface-muted)] text-[var(--fg-secondary)]',
                                    line.kind === 'meta' && 'bg-[var(--surface-subtle)] text-[var(--fg-tertiary)]',
                                  )}
                                >
                                  <span className="w-10 flex-none select-none border-r border-[var(--border-subtle)] px-1.5 py-0.5 text-right text-[10.5px] text-[var(--fg-faint)] tabular-nums">
                                    {line.oldLine ?? ''}
                                  </span>
                                  <span className="w-10 flex-none select-none border-r border-[var(--border-subtle)] px-1.5 py-0.5 text-right text-[10.5px] text-[var(--fg-faint)] tabular-nums">
                                    {line.newLine ?? ''}
                                  </span>
                                  <span className="w-4 flex-none select-none py-0.5 text-center text-[var(--fg-tertiary)]">
                                    {line.prefix}
                                  </span>
                                  <span className="min-w-0 flex-1 py-0.5 pr-2 whitespace-pre">
                                    {line.content}
                                  </span>
                                  {canAnnotate && line.newLine !== null ? (
                                    <button
                                      type="button"
                                      aria-label={t('v1.diff.addNoteAria', { line: line.newLine })}
                                      onClick={() => openEditor(file.path, line.newLine!, line.content)}
                                      className="absolute top-0.5 right-1.5 z-[1] inline-flex cursor-pointer items-center gap-0.5 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-1.5 font-sans text-[10.5px] text-[var(--fg-secondary)] opacity-0 transition-opacity duration-[75ms] group-hover/diffline:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:opacity-100"
                                    >
                                      <MessageSquarePlus className="size-3" aria-hidden="true" />
                                      <span>{t('v1.diff.addNote')}</span>
                                    </button>
                                  ) : null}
                                </div>
                                {canAnnotate ? renderInlineAnnotationControls(file.path, line.newLine) : null}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sticky Bottom Draft Tray (strictly scoped to current task+run+revision) */}
          {annotations.length > 0 ? (
            <div
              data-slot="v1-diff-draft-tray"
              className="flex flex-none flex-col gap-2 border-t border-[var(--border-section)] bg-[var(--surface-elevated)] px-4 py-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-[var(--fg-primary)]">
                    {t('v1.diff.draftCount', { count: annotations.length })}
                  </span>
                  {selectedRunId || taskRevision ? (
                    <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)]">
                      {t('v1.diff.scopeTag', { scope: `rev ${taskRevision ?? 0}` })}
                    </span>
                  ) : null}
                </div>
                <V1Button size="xs" variant="ghost" onClick={clearScopeAnnotations}>
                  {t('v1.diff.clearDrafts')}
                </V1Button>
              </div>

              {isStale ? (
                <div
                  role="alert"
                  className="flex flex-col gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-[11px] text-[var(--state-waiting)]"
                >
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle className="size-3.5 flex-none" aria-hidden="true" />
                    <span>{t('v1.diff.staleTitle')}</span>
                  </div>
                  <p className="text-[var(--fg-secondary)]">
                    {t('v1.diff.staleDetail', {
                      oldCommit: staleAnnotation.commit?.slice(0, 8) ?? '',
                      currentCommit: currentCommit?.slice(0, 8) ?? '',
                    })}
                  </p>
                  <div className="flex flex-wrap items-center gap-3 pt-0.5">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--fg-primary)]">
                      <input
                        type="checkbox"
                        checked={staleConfirmed}
                        onChange={(event) => setStaleConfirmed(event.target.checked)}
                      />
                      <span>{t('v1.diff.staleConfirm')}</span>
                    </label>
                    <V1Button size="xs" variant="secondary" onClick={rebaseAnnotations}>
                      {t('v1.diff.rebaseNotes')}
                    </V1Button>
                  </div>
                </div>
              ) : null}

              <ul className="flex max-h-28 flex-col gap-1 overflow-y-auto">
                {annotations.map((ann) => (
                  <li
                    key={ann.id}
                    className="flex items-center justify-between gap-2 rounded-[var(--radius-v1-xs)] bg-[var(--surface-subtle)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)]">
                        {`${ann.path}:L${ann.line}`}
                      </span>
                      <p className="truncate text-xs text-[var(--fg-primary)]" title={ann.comment}>{ann.comment}</p>
                    </div>
                    <V1Button
                      size="icon"
                      variant="ghost"
                      className="size-5"
                      aria-label={t('tsk.diff.removeAnnotationAria', { path: ann.path, line: ann.line })}
                      onClick={() => removeAnnotation(ann.id)}
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                    </V1Button>
                  </li>
                ))}
              </ul>

              {submitError ? (
                <p role="alert" className="text-xs text-[var(--state-failed)]">{submitError}</p>
              ) : null}

              <div className="flex items-center justify-end">
                <V1Button
                  size="sm"
                  variant="primary"
                  disabled={submitting || (isStale && !staleConfirmed)}
                  onClick={() => void submitAnnotations()}
                >
                  <Send className="size-3.5" aria-hidden="true" />
                  <span>{submitting ? t('v1.diff.sendingRework') : t('v1.diff.sendRework')}</span>
                </V1Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <V1ConfirmDialog
        open={rollbackConfirmOpen}
        title={t('v1.diff.rollbackConfirmTitle')}
        description={t('v1.diff.rollbackConfirmDesc', { commit: rollbackTarget.slice(0, 10) })}
        confirmLabel={t('v1.diff.rollbackConfirmBtn')}
        destructive
        busy={rollingBack}
        error={rollbackError}
        onConfirm={confirmRollback}
        onClose={() => { if (!rollingBack) setRollbackConfirmOpen(false); }}
      />
    </div>
  );
}
