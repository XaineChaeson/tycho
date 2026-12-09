// Center Full-Width Preview Stage (`flex-1`, >= 65% at 1440px, hard min 420px).
// Top 40px (`h-10`) toolbar aligns flush with the left catalog search bar and right properties
// header. Markdown paragraphs retain a reading measure while tables and source use the full pane.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Check,
  CloudDownload,
  Code2,
  Columns2,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Maximize2,
  PanelRight,
  Paperclip,
  Pin,
  SlidersHorizontal,
  Trash2,
  WrapText,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { FINAL_MESSAGE_REF } from '@shared/report.ts';
import { ArtifactFrame, ImageLightbox } from '@/components/artifact-preview';
import { CopyButton } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { del, messageOf, post } from '@/lib/api';
import { isTsvFile, parseDelimitedRows } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import type { ReportContent } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
} from '../primitives.tsx';
import type { ProjectFileCatalogItem } from '../types.ts';
import { catalogPreviewKind, catalogWorklines, galleryImagesQuery, inferMimeFromName, isCatalogImage, type FilesCategoryTab } from './use-file-catalog.ts';

export interface OutlineHeading {
  id: string;
  line: number;
  level: number;
  text: string;
}

const MAX_TEXT_BYTES = 1_500_000;
const MAX_TEXT_CHARS = 300_000;
const LARGE_JSON_LINE_THRESHOLD = 3_333;
const MAX_CSV_ROWS = 500;

export function extractMarkdownOutline(markdown: string): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  let inFence = false;
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,4})\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    headings.push({
      id: `heading-${i}`,
      line: i + 1,
      level: match[1]!.length,
      text: match[2]!.trim(),
    });
  }
  return headings;
}

function DualImageCompare({
  primary,
  candidates,
  onExit,
}: {
  primary: ProjectFileCatalogItem;
  candidates: readonly ProjectFileCatalogItem[];
  onExit: () => void;
}) {
  const { t } = useI18n();
  const others = useMemo(
    () => candidates.filter((c) => c.id !== primary.id && c.raw_url),
    [candidates, primary.id],
  );
  const [secondaryId, setSecondaryId] = useState<string>(() => others[0]?.id ?? '');
  const [mode, setMode] = useState<'side' | 'slider'>('side');
  const [splitPct, setSplitPct] = useState(50);

  useEffect(() => {
    if (!others.some((o) => o.id === secondaryId)) {
      setSecondaryId(others[0]?.id ?? '');
    }
  }, [others, secondaryId]);

  const secondary = others.find((o) => o.id === secondaryId) ?? others[0] ?? null;

  if (!secondary || !primary.raw_url || !secondary.raw_url) {
    return (
      <V1Empty
        title={t('v1.files.compareNoOtherImages')}
        action={<V1Button size="sm" variant="secondary" onClick={onExit}>{t('v1.files.actionExitCompare')}</V1Button>}
      />
    );
  }

  return (
    <div data-slot="v1-dual-compare" className="flex min-h-0 flex-1 flex-col gap-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="v1-compare-select" className="text-[var(--fg-secondary)]">
            {t('v1.files.compareSelectLabel')}
          </label>
          <select
            id="v1-compare-select"
            value={secondary.id}
            onChange={(event) => setSecondaryId(event.target.value)}
            className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
          >
            {others.map((img) => (
              <option key={img.id} value={img.id}>{humanizeDisplayPath(img.name)}</option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          <V1Button size="xs" variant={mode === 'side' ? 'primary' : 'ghost'} onClick={() => setMode('side')}>
            <Columns2 className="size-3" aria-hidden="true" />
            <span>{t('v1.files.compareModeSide')}</span>
          </V1Button>
          <V1Button size="xs" variant={mode === 'slider' ? 'primary' : 'ghost'} onClick={() => setMode('slider')}>
            <SlidersHorizontal className="size-3" aria-hidden="true" />
            <span>{t('v1.files.compareModeSlider')}</span>
          </V1Button>
          <V1Button size="xs" variant="ghost" onClick={onExit}>
            {t('v1.files.actionExitCompare')}
          </V1Button>
        </div>
      </div>

      {mode === 'side' ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 wide:grid-cols-2">
          {[primary, secondary].map((img) => (
            <figure key={img.id} className="flex min-h-0 flex-col gap-2">
              <figcaption className="truncate text-xs font-medium text-[var(--fg-secondary)]">
                {humanizeDisplayPath(img.name)}
              </figcaption>
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-[var(--radius-v1-md)] bg-[var(--surface-subtle)] p-4">
                <img
                  src={img.raw_url!}
                  alt={humanizeDisplayPath(img.name)}
                  className="max-h-[68vh] max-w-full object-contain"
                />
              </div>
            </figure>
          ))}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
          <div className="relative flex max-h-[68vh] w-full max-w-4xl items-center justify-center overflow-hidden rounded-[var(--radius-v1-md)] bg-[var(--surface-subtle)]">
            <img
              src={secondary.raw_url}
              alt={humanizeDisplayPath(secondary.name)}
              className="block max-h-[66vh] w-full object-contain"
            />
            <div
              className="pointer-events-none absolute inset-0 overflow-hidden"
              style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
            >
              <img
                src={primary.raw_url}
                alt={humanizeDisplayPath(primary.name)}
                className="block h-full w-full object-contain"
              />
            </div>
            <div
              aria-hidden="true"
              style={{ left: `${splitPct}%` }}
              className="pointer-events-none absolute inset-y-0 w-px bg-[var(--cta-bg)]"
            />
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={splitPct}
            aria-label={t('v1.files.compareModeSlider')}
            onChange={(event) => setSplitPct(Number(event.target.value))}
            className="w-64"
          />
        </div>
      )}
    </div>
  );
}

function CatalogImageLightbox({ projectId, category, search, hasMore, images, worklineOrder, opened, opener, onClose }: {
  projectId: string;
  category: FilesCategoryTab;
  search: string;
  hasMore: boolean;
  worklineOrder?: readonly (string | null)[];
  images: readonly ProjectFileCatalogItem[];
  opened: ProjectFileCatalogItem;
  opener: HTMLButtonElement;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState(opened.id);
  const full = useQuery({ ...galleryImagesQuery(projectId, category, search), enabled: hasMore });
  const available = hasMore ? full.data : images;
  const sequence = useMemo(() => {
    if (!available) return [];
    return worklineOrder ? [...catalogWorklines(available, worklineOrder).values()].flat() : available;
  }, [available, worklineOrder]);
  const index = sequence.findIndex(image => image.id === selectedId);
  const current = sequence[index] ?? opened;
  return <ImageLightbox src={current.raw_url!} alt={humanizeDisplayPath(current.name)} open
    onOpenChange={open => { if (!open) onClose(); }}
    onCloseAutoFocus={event => { event.preventDefault(); opener.focus({ preventScroll: true }); }}
    status={hasMore && full.isError ? <span role="alert">
      {messageOf(full.error)} <V1Button size="xs" onClick={() => void full.refetch()}>{t('common.retry')}</V1Button>
    </span> : hasMore && full.isPending ? <span role="status">{t('common.loading')}</span> : undefined}
    navigation={index < 0 ? undefined : {
      index, count: sequence.length, onSelect: next => { if (sequence[next]) setSelectedId(sequence[next].id); },
    }}
  />;
}

export function FilesPreviewStage({
  projectId,
  item,
  allImages,
  worklineOrder,
  category,
  search,
  hasMore,
  propertiesOpen,
  onToggleProperties,
  onOutlineChange,
  onDeleted,
  onMutated,
}: {
  projectId: string;
  item: ProjectFileCatalogItem | null;
  allImages: readonly ProjectFileCatalogItem[];
  category: FilesCategoryTab;
  search: string;
  hasMore: boolean;
  worklineOrder?: readonly (string | null)[];
  propertiesOpen: boolean;
  onToggleProperties: (trigger: HTMLButtonElement) => void;
  onOutlineChange: (headings: OutlineHeading[]) => void;
  onDeleted: () => Promise<void>;
  onMutated: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<'rich' | 'raw'>('rich');
  const [wrapLines, setWrapLines] = useState(true);
  const [lightboxOpener, setLightboxOpener] = useState<HTMLButtonElement | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [quotedToast, setQuotedToast] = useState(false);
  const [manualCitation, setManualCitation] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [reportDownload, setReportDownload] = useState<string | null>(null);
  const [expandLargeJson, setExpandLargeJson] = useState(false);

  // Content loading state for text/markdown/csv/json/pdf/run_report items.
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [textBody, setTextBody] = useState<string | null>(null);
  const [reportSource, setReportSource] = useState<string | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);

  const previewKind = item ? catalogPreviewKind(item) : null;
  const displayName = item
    ? (item.source === 'run_report' && item.ref === FINAL_MESSAGE_REF
      ? t('v1.files.finalReplyName')
      : humanizeDisplayPath(item.name))
    : '';

  const pinMutation = useMutation({
    mutationFn: (fileId: string) => post(`/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/pin`),
    onSuccess: async () => {
      await onMutated();
    },
  });

  const fetchArtifactMutation = useMutation({
    mutationFn: async ({ taskId, runId }: { taskId: string; runId: string }) => {
      const result = await post<{ problem?: string | null }>(`/api/tasks/${encodeURIComponent(taskId)}/artifacts`, { run_id: runId });
      if (result?.problem) throw new Error(result.problem);
    },
    onSuccess: async () => {
      await onMutated();
    },
  });

  // Reset per-file toggles on item change.
  useEffect(() => {
    setViewMode('rich');
    setCompareOpen(false);
    setExpandLargeJson(false);
    setDeleteError(null);
  }, [item?.id]);

  // Fetch file or report content on demand when item changes.
  useEffect(() => {
    const controller = new AbortController();
    let blobUrl: string | null = null;
    setLoading(false);
    setLoadError(null);
    setTextBody(null);
    setTruncated(false);
    setReportDownload(null);
    setReportSource(null);
    setPdfUrl(null);
    onOutlineChange([]);

    if (!item || !previewKind) return () => controller.abort();
    if (previewKind === 'artifact' || previewKind === 'image') return () => controller.abort();

    // Run reports fetch via `report_url` (returns JSON `ReportContent`).
    if (item.source === 'run_report') {
      if (!item.report_url || item.availability === 'cleared' || item.availability === 'invalid') {
        return () => controller.abort();
      }
      setLoading(true);
      void (async () => {
        try {
          const res = await fetch(item.report_url!, { signal: controller.signal, credentials: 'same-origin' });
          if (controller.signal.aborted) return;
          if (!res.ok) throw new Error(`${res.status}`);
          const payload = (await res.json()) as ReportContent;
          if (controller.signal.aborted) return;
          const preview = payload.text.slice(0, MAX_TEXT_CHARS);
          setTruncated(preview.length < payload.text.length);
          if (preview.length < payload.text.length) {
            blobUrl = URL.createObjectURL(new Blob([payload.text], { type: 'text/markdown;charset=utf-8' }));
            setReportDownload(blobUrl);
          }
          setTextBody(preview);
          setReportSource(payload.source);
          onOutlineChange(extractMarkdownOutline(preview));
        } catch (err) {
          if (!controller.signal.aborted) setLoadError(messageOf(err));
        } finally {
          if (!controller.signal.aborted) setLoading(false);
        }
      })();
      return () => { controller.abort(); if (blobUrl) URL.revokeObjectURL(blobUrl); };
    }

    // Local raw file fetch for markdown / csv / json / text / pdf.
    if (item.availability !== 'local' || !item.raw_url) {
      return () => controller.abort();
    }
    if (previewKind !== 'pdf' && typeof item.size === 'number' && item.size > MAX_TEXT_BYTES) {
      return () => controller.abort();
    }

    setLoading(true);
    void (async () => {
      try {
        const res = await fetch(item.raw_url!, { signal: controller.signal, credentials: 'same-origin' });
        if (controller.signal.aborted) return;
        if (!res.ok) throw new Error(`${res.status}`);
        if (previewKind === 'pdf') {
          const buf = await res.arrayBuffer();
          if (controller.signal.aborted) return;
          blobUrl = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
          setPdfUrl(blobUrl);
        } else {
          const full = await res.text();
          if (controller.signal.aborted) return;
          const sliced = full.length > MAX_TEXT_CHARS ? full.slice(0, MAX_TEXT_CHARS) : full;
          setTextBody(sliced);
          setTruncated(sliced.length < full.length);
          if (previewKind === 'markdown') {
            onOutlineChange(extractMarkdownOutline(sliced));
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) setLoadError(messageOf(err));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();

    return () => {
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [item, previewKind, onOutlineChange]);

  const jsonFormatted = useMemo(() => {
    if (previewKind !== 'json' || textBody === null) return null;
    try {
      const pretty = JSON.stringify(JSON.parse(textBody), null, 2);
      const lines = pretty.split('\n');
      return {
        text: pretty,
        lineCount: lines.length,
        previewText: lines.length > LARGE_JSON_LINE_THRESHOLD ? lines.slice(0, LARGE_JSON_LINE_THRESHOLD).join('\n') : pretty,
        prettyOk: true,
      };
    } catch {
      const lines = textBody.split('\n');
      return {
        text: textBody,
        lineCount: lines.length,
        previewText: lines.length > LARGE_JSON_LINE_THRESHOLD ? lines.slice(0, LARGE_JSON_LINE_THRESHOLD).join('\n') : textBody,
        prettyOk: false,
      };
    }
  }, [previewKind, textBody]);

  const csvParsed = useMemo(() => {
    if (previewKind !== 'csv' || textBody === null || !item) return null;
    const mime = item.mime ?? inferMimeFromName(item.name);
    return parseDelimitedRows(textBody, isTsvFile({ name: item.name, mime }) ? '\t' : ',', MAX_CSV_ROWS);
  }, [previewKind, textBody, item]);

  async function handleConfirmDelete(): Promise<void> {
    if (!item?.file_id || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await del(`/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(item.file_id)}`);
      setConfirmDeleteOpen(false);
      await onDeleted();
    } catch (err) {
      setDeleteError(messageOf(err));
    } finally {
      setDeleteBusy(false);
    }
  }

  async function handleQuoteToChat(): Promise<void> {
    if (!item) return;
    const title = displayName.replace(/([\\[\]])/g, '\\$1');
    const target = item.file_id ? 'tycho-file://' + item.file_id : '#/agents/' + encodeURIComponent(projectId) + '/files?file=' + encodeURIComponent(item.id);
    const token = '[' + title + '](' + target + ')';
    setQuotedToast(false);
    try {
      await navigator.clipboard.writeText(token);
      setManualCitation('');
      setQuotedToast(true);
      window.setTimeout(() => setQuotedToast(false), 1600);
    } catch {
      setManualCitation(token);
    }
  }

  if (!item) {
    return (
      <section
        data-slot="v1-files-preview"
        className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center bg-[var(--surface-primary)]"
      >
        <V1Empty
          icon={<FileText className="size-7" strokeWidth={1.4} />}
          title={t('v1.files.emptyPreviewTitle')}
          description={t('v1.files.emptyPreviewDesc')}
        />
      </section>
    );
  }

  const canToggleRenderedSource =
    (previewKind === 'markdown' || previewKind === 'csv' || (previewKind === 'json' && Boolean(jsonFormatted?.prettyOk)))
    && !loading && !loadError && textBody !== null;
  const isImage = isCatalogImage(item);
  const canCompare = isImage && item.availability === 'local' && allImages.length >= 2;
  const downloadUrl = item.raw_url
    ? (item.raw_url.includes('?') ? `${item.raw_url}&download=1` : `${item.raw_url}?download=1`)
    : reportDownload;

  return (
    <>
      <section
        data-slot="v1-files-preview"
        aria-label={displayName}
        className="@container/preview flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]"
      >
        {/* Fixed 40px (`h-10`) Preview Toolbar aligned flush with left search header & right properties header */}
        <div
          data-slot="v1-preview-toolbar"
          className="flex h-10 flex-none items-center justify-between gap-1 border-b border-[var(--border-subtle)] bg-[var(--surface-primary)] px-2 @min-[640px]/preview:px-5"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-[var(--fg-primary)]" title={displayName}>
              {displayName}
            </span>
            {item.is_ephemeral ? (
              <V1Badge tone="waiting">{t('v1.files.retentionTemporary')}</V1Badge>
            ) : null}
            {reportSource ? (
              <span className="hidden text-[11px] text-[var(--fg-tertiary)] wide:inline">
                · {t('v1.files.reportSourceLabel', { source: reportSource })}
              </span>
            ) : null}
          </div>

          <div className="flex flex-none items-center gap-1">
            {canToggleRenderedSource ? (
              <div className="inline-flex items-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] p-0.5">
                <button
                  type="button"
                  aria-pressed={viewMode === 'rich'}
                  onClick={() => setViewMode('rich')}
                  className={cn(
                    'inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                    viewMode === 'rich'
                      ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                      : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                  )}
                >
                  <Eye className="size-3" strokeWidth={1.65} aria-hidden="true" />
                  <span className="sr-only @min-[680px]/preview:not-sr-only">{t('v1.files.modeRendered')}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === 'raw'}
                  onClick={() => setViewMode('raw')}
                  className={cn(
                    'inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                    viewMode === 'raw'
                      ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                      : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                  )}
                >
                  <Code2 className="size-3" strokeWidth={1.65} aria-hidden="true" />
                  <span className="sr-only @min-[680px]/preview:not-sr-only">{t('v1.files.modeSource')}</span>
                </button>
              </div>
            ) : null}

            {canCompare ? (
              <V1Button
                size="xs"
                variant={compareOpen ? 'primary' : 'ghost'}
                onClick={() => setCompareOpen((prev) => !prev)}
              >
                <Columns2 className="size-3" aria-hidden="true" />
                <span className="sr-only @min-[680px]/preview:not-sr-only">{compareOpen ? t('v1.files.actionExitCompare') : t('v1.files.actionCompare')}</span>
              </V1Button>
            ) : null}

            {isImage && item.availability === 'local' && item.raw_url && !compareOpen ? (
              <V1Button size="xs" variant="ghost" onClick={event => setLightboxOpener(event.currentTarget)}>
                <Maximize2 className="size-3" aria-hidden="true" />
                <span className="sr-only @min-[680px]/preview:not-sr-only">{t('v1.files.actionLightbox')}</span>
              </V1Button>
            ) : null}

            {textBody !== null && (viewMode === 'raw' || previewKind === 'text' || previewKind === 'json') ? (
              <V1Button size="xs" variant="ghost" aria-pressed={wrapLines} onClick={() => setWrapLines((w) => !w)}>
                <WrapText className="size-3" aria-hidden="true" />
                <span className="sr-only @min-[680px]/preview:not-sr-only">{t('v1.files.actionWrap')}</span>
              </V1Button>
            ) : null}

            {textBody !== null && !truncated ? <CopyButton value={textBody} valueName={displayName} label={t('common.copy')} /> : null}

            <V1Button size="xs" variant="ghost" onClick={() => void handleQuoteToChat()}>
              {quotedToast ? <Check className="size-3 text-[var(--state-success)]" aria-hidden="true" /> : <Paperclip className="size-3" aria-hidden="true" />}
              <span className="sr-only @min-[680px]/preview:not-sr-only">{quotedToast ? t('v1.files.actionQuoted') : t('v1.files.actionQuote')}</span>
            </V1Button>

            {item.is_ephemeral && item.file_id ? (
              <V1Button
                size="xs"
                variant="ghost"
                disabled={pinMutation.isPending}
                onClick={() => pinMutation.mutate(item.file_id!)}
              >
                <Pin className="size-3" aria-hidden="true" />
                <span className="sr-only @min-[680px]/preview:not-sr-only">{pinMutation.isPending ? t('v1.files.actionPinning') : t('v1.files.actionPin')}</span>
              </V1Button>
            ) : null}

            {item.task_id ? (
              <Link
                to={`/dispatch?task=${encodeURIComponent(item.task_id)}`}
                className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-2xs font-medium text-[var(--fg-secondary)] no-underline transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
              >
                <ExternalLink className="size-3" strokeWidth={1.65} aria-hidden="true" />
                <span className="sr-only @min-[680px]/preview:not-sr-only">{t('v1.files.actionJumpRun')}</span>
              </Link>
            ) : null}

            {downloadUrl && !truncated ? (
              <a
                href={downloadUrl}
                download={displayName}
                className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-2xs font-medium text-[var(--fg-secondary)] no-underline transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
              >
                <Download className="size-3" strokeWidth={1.65} aria-hidden="true" />
                <span className="sr-only @min-[680px]/preview:not-sr-only">{t('v1.files.actionDownload')}</span>
              </a>
            ) : null}

            {item.source === 'project_file' && item.file_id ? (
              <V1Button
                size="icon"
                variant="ghost"
                className="size-6 text-[var(--fg-tertiary)] hover:text-[var(--state-failed)]"
                aria-label={t('v1.files.actionDelete')}
                title={t('v1.files.actionDelete')}
                onClick={() => { setDeleteError(null); setConfirmDeleteOpen(true); }}
              >
                <Trash2 className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
              </V1Button>
            ) : null}

            <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-[var(--border-subtle)]" />

            <V1Button
              size="icon"
              variant="ghost"
              className={cn('size-6', propertiesOpen && 'bg-[var(--bg-active)] text-[var(--fg-primary)]')}
              aria-pressed={propertiesOpen}
              aria-label={t('v1.files.actionProperties')}
              title={t('v1.files.actionProperties')}
              onClick={event => onToggleProperties(event.currentTarget)}
            >
              <PanelRight className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
            </V1Button>
          </div>
        </div>

        {manualCitation && <label className="flex flex-wrap items-center gap-2 border-b px-3 py-2 text-xs">
          {t('w3a.files.manualCopy')}
          <input aria-label={t('w3a.files.manualCopy')} className="min-w-0 flex-1 border px-2 py-1" readOnly value={manualCitation} onFocus={event => event.target.select()} />
        </label>}
        {truncated && textBody !== null && downloadUrl && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5 text-xs">
          <p role="status">{t('w3a.files.truncated')}</p>
          <CopyButton value={textBody} valueName={displayName} label={t('w3a.files.copyPreview')} showLabel />
          <a className="underline" href={downloadUrl} download={displayName}>{t('proj.preview.downloadFull')}</a>
        </div>}

        {/* Main preview body */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]">
          {/* Unavailable states (not_retrieved / cleared / missing) */}
          {item.availability === 'not_retrieved' && item.source !== 'run_report' ? (
            <V1Empty
              icon={<CloudDownload className="size-7" strokeWidth={1.4} />}
              title={t('v1.files.notRetrievedTitle')}
              description={t('v1.files.notRetrievedDesc')}
              action={item.task_id && item.run_id ? (
                <div><V1Button
                  variant="primary"
                  size="sm"
                  disabled={fetchArtifactMutation.isPending}
                  onClick={() => fetchArtifactMutation.mutate({taskId:item.task_id!, runId:item.run_id!})}
                >
                  <CloudDownload className="size-3.5" aria-hidden="true" />
                  <span>{fetchArtifactMutation.isPending ? t('v1.files.fetchingArtifact') : t('v1.files.fetchArtifactBtn')}</span>
                </V1Button>{fetchArtifactMutation.error && <p role="alert">{messageOf(fetchArtifactMutation.error)}</p>}</div>
              ) : undefined}
              className="my-auto"
            />
          ) : item.availability === 'cleared' ? (
            <V1Empty
              title={t('v1.files.clearedTitle')}
              description={t('v1.files.clearedDesc')}
              className="my-auto"
            />
          ) : item.availability === 'missing' || item.availability === 'invalid' ? (
            <V1Empty
              title={t('v1.files.missingTitle')}
              description={t('v1.files.missingDesc')}
              className="my-auto"
            />
          ) : previewKind === 'artifact' && item.file_id ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {/* Reuses ArtifactFrame with strict sandbox="allow-scripts" (zero allow-same-origin) */}
              <ArtifactFrame
                projectId={projectId}
                fileId={item.file_id}
                title={displayName}
                mime={item.mime ?? inferMimeFromName(item.name)}
                mode="sheet"
              />
            </div>
          ) : previewKind === 'image' && item.raw_url ? (
            compareOpen ? (
              <DualImageCompare primary={item} candidates={allImages} onExit={() => setCompareOpen(false)} />
            ) : (
              <div className="flex min-h-0 flex-1 items-center justify-center p-8">
                <button
                  type="button"
                  onClick={event => setLightboxOpener(event.currentTarget)}
                  aria-label={t('v1.files.actionLightbox')}
                  className="cursor-zoom-in rounded-[var(--radius-v1-md)] bg-[var(--surface-subtle)] p-3"
                >
                  <img
                    src={item.raw_url}
                    alt={displayName}
                    className="max-h-[72vh] max-w-full object-contain"
                  />
                </button>
              </div>
            )
          ) : loading ? (
            <div role="status" className="min-w-0 w-full px-4 py-6 @min-[640px]/preview:px-8 text-xs text-[var(--fg-tertiary)]">
              {t('common.loading')}
            </div>
          ) : loadError ? (
            <div className="min-w-0 w-full px-4 py-6 @min-[640px]/preview:px-8">
              <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
                {loadError}
              </p>
            </div>
          ) : previewKind === 'pdf' && pdfUrl ? (
            <iframe
              src={pdfUrl}
              title={displayName}
              className="min-h-full w-full flex-1 border-0 bg-[var(--surface-subtle)]"
            />
          ) : previewKind === 'markdown' && viewMode === 'rich' && textBody !== null ? (
            <article className="wide-reading v1-doc-prose min-w-0 w-full px-4 py-6 @min-[640px]/preview:px-8 @min-[640px]/preview:py-8">
              <Markdown text={textBody} projectId={projectId} />
            </article>
          ) : previewKind === 'csv' && viewMode === 'rich' && csvParsed ? (
            <div className="min-w-0 w-full px-4 py-6 @min-[640px]/preview:px-8">
              {csvParsed.rows.length > 0 ? (
                <div tabIndex={0} role="region" aria-label={displayName} className="overflow-x-auto border-y border-[var(--border-subtle)]">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 bg-[var(--surface-primary)]">
                      <tr className="border-b border-[var(--border-section)]">
                        <th className="w-10 px-2.5 py-2 text-right font-mono text-[11px] font-medium text-[var(--fg-tertiary)] tabular-nums">#</th>
                        {csvParsed.rows[0]!.map((header, idx) => (
                          <th key={idx} className="px-3 py-2 font-medium text-[var(--fg-secondary)]">
                            {header || `Col ${idx + 1}`}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {csvParsed.rows.slice(1).map((cells, rowIdx) => (
                        <tr key={rowIdx} className="hover:bg-[var(--bg-hover)]">
                          <td className="px-2.5 py-1.5 text-right font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                            {rowIdx + 1}
                          </td>
                          {csvParsed.rows[0]!.map((_, colIdx) => (
                            <td key={colIdx} className="max-w-[300px] truncate px-3 py-1.5 text-[var(--fg-primary)]">
                              {cells[colIdx] ?? ''}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <V1Empty title={t('proj.preview.emptyFile')} />
              )}
            </div>
          ) : previewKind === 'json' && jsonFormatted ? (
            <div className="flex min-w-0 w-full flex-col gap-3 px-4 py-6 @min-[640px]/preview:px-8">
              {!expandLargeJson && jsonFormatted.lineCount > LARGE_JSON_LINE_THRESHOLD ? (
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5 text-xs text-[var(--fg-secondary)]">
                  <span>{t('v1.files.largeJsonNotice', { lines: LARGE_JSON_LINE_THRESHOLD })}</span>
                  <V1Button size="xs" variant="secondary" onClick={() => setExpandLargeJson(true)}>
                    {t('v1.files.loadFullJson')}
                  </V1Button>
                </div>
              ) : null}
              <pre
                className={cn(
                  'rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-5 font-mono text-xs leading-relaxed text-[var(--fg-primary)]',
                  wrapLines ? 'whitespace-pre-wrap wrap-anywhere' : 'overflow-x-auto whitespace-pre',
                )}
              >
                {viewMode === 'raw'
                  ? textBody
                  : expandLargeJson
                    ? jsonFormatted.text
                    : jsonFormatted.previewText}
              </pre>
            </div>
          ) : textBody !== null ? (
            <div className="min-w-0 w-full px-4 py-6 @min-[640px]/preview:px-8">
              <pre
                className={cn(
                  'rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-5 font-mono text-xs leading-relaxed text-[var(--fg-primary)]',
                  wrapLines ? 'whitespace-pre-wrap wrap-anywhere' : 'overflow-x-auto whitespace-pre',
                )}
              >
                {textBody}
              </pre>
            </div>
          ) : (
            <V1Empty
              title={t('v1.files.binaryNoPreview')}
              action={downloadUrl ? (
                <a
                  href={downloadUrl}
                  download={displayName}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-v1-sm)] bg-[var(--cta-bg)] px-3 text-xs font-medium text-[var(--cta-fg)] no-underline hover:bg-[var(--cta-hover)]"
                >
                  <Download className="size-3.5" aria-hidden="true" />
                  <span>{t('v1.files.actionDownload')}</span>
                </a>
              ) : undefined}
              className="my-auto"
            />
          )}
        </div>
      </section>

      {lightboxOpener && item.raw_url && <CatalogImageLightbox
        projectId={projectId} category={category} search={search} hasMore={hasMore} images={allImages} worklineOrder={worklineOrder}
        opened={item} opener={lightboxOpener} onClose={() => setLightboxOpener(null)}
      />}

      <V1ConfirmDialog
        open={confirmDeleteOpen}
        title={t('v1.files.confirmDeleteTitle')}
        description={t('v1.files.confirmDeleteDesc', { name: displayName })}
        confirmLabel={t('v1.files.confirmDeleteBtn')}
        destructive
        busy={deleteBusy}
        error={deleteError}
        onConfirm={handleConfirmDelete}
        onClose={() => { if (!deleteBusy) setConfirmDeleteOpen(false); }}
      />
    </>
  );
}
