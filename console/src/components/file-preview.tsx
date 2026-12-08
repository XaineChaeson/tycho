// Unified inline preview sheet/lightbox for all previewable project files:
// raster images (ImageLightbox), HTML/SVG artifacts (sandboxed ArtifactFrame),
// Markdown (rendered GFM/KaTeX/Mermaid + source toggle), CSV/TSV (table + raw toggle),
// JSON (pretty-printed + raw toggle), plain text / code, and PDF (blob iframe viewer).
import { Code2, Download, ExternalLink, Eye, FileText, Paperclip, Table2, WrapText } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArtifactFrame, FilePlaceholder, ImageLightbox } from '@/components/artifact-preview';
import { CopyButton, Note, Problem, Time } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { messageOf, projectFileRawUrl } from '@/lib/api';
import { filePreviewKind, isTsvFile, parseDelimitedRows, type FilePreviewKind } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import type { ProjectFileSummary } from '@/lib/types';
import { cn } from '@/lib/utils';

const MAX_TEXT_PREVIEW_BYTES = 1_500_000;
const MAX_TEXT_PREVIEW_CHARS = 300_000;
const MAX_CSV_ROWS = 500;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, '')} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, '')} MB`;
}

function formatJsonPretty(raw: string): { text: string; prettyOk: boolean } {
  try {
    return { text: JSON.stringify(JSON.parse(raw), null, 2), prettyOk: true };
  } catch {
    return { text: raw, prettyOk: false };
  }
}

function DocumentPreviewBody({
  projectId,
  file,
  kind,
  onAttachToComposer,
}: {
  projectId: string;
  file: ProjectFileSummary;
  kind: Exclude<FilePreviewKind, 'artifact' | 'image'>;
  onAttachToComposer?: (file: ProjectFileSummary) => void;
}) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | { expired: true } | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [truncatedChars, setTruncatedChars] = useState(false);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'rich' | 'raw'>('rich');
  const [wrapLines, setWrapLines] = useState(kind === 'markdown' || kind === 'text');

  const rawUrl = projectFileRawUrl(projectId, file.id);
  const downloadUrl = projectFileRawUrl(projectId, file.id, true);

  useEffect(() => {
    setViewMode('rich');
    setWrapLines(kind === 'markdown' || kind === 'text');
  }, [file.id, kind]);

  useEffect(() => {
    const controller = new AbortController();
    let createdBlobUrl: string | null = null;
    setLoading(true);
    setError(null);
    setText(null);
    setTruncatedChars(false);
    setPdfUrl(null);

    if (kind !== 'pdf' && file.size > MAX_TEXT_PREVIEW_BYTES) {
      setLoading(false);
      return () => {
        controller.abort();
      };
    }

    (async () => {
      try {
        const res = await fetch(rawUrl, { signal: controller.signal, credentials: 'same-origin' });
        if (controller.signal.aborted) return;
        if (res.status === 404) {
          setError({ expired: true });
          return;
        }
        if (!res.ok) {
          let detail = `${res.status}`;
          try {
            const body = (await res.json()) as { error?: string };
            if (body?.error) detail = body.error;
          } catch {
            // Non-JSON error response; keep status code.
          }
          throw new Error(detail);
        }
        if (kind === 'pdf') {
          const buf = await res.arrayBuffer();
          if (controller.signal.aborted) return;
          const blob = new Blob([buf], { type: 'application/pdf' });
          createdBlobUrl = URL.createObjectURL(blob);
          setPdfUrl(createdBlobUrl);
        } else {
          const full = await res.text();
          if (controller.signal.aborted) return;
          if (full.length > MAX_TEXT_PREVIEW_CHARS) {
            setText(full.slice(0, MAX_TEXT_PREVIEW_CHARS));
            setTruncatedChars(true);
          } else {
            setText(full);
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(messageOf(err));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();

    return () => {
      controller.abort();
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    };
  }, [rawUrl, kind, file.size]);

  const jsonFormatted = useMemo(
    () => (kind === 'json' && text !== null ? formatJsonPretty(text) : null),
    [kind, text],
  );

  const csvParsed = useMemo(
    () => (kind === 'csv' && text !== null ? parseDelimitedRows(text, isTsvFile(file) ? '\t' : ',', MAX_CSV_ROWS) : null),
    [kind, text, file],
  );

  const tooLargeForText = kind !== 'pdf' && file.size > MAX_TEXT_PREVIEW_BYTES;
  const copyValue = text ?? '';
  const canToggleRichRaw =
    (kind === 'markdown' || kind === 'csv' || (kind === 'json' && Boolean(jsonFormatted?.prettyOk)))
    && !loading && !error && text !== null;

  if (error && typeof error !== 'string') {
    return <div className="p-4"><FilePlaceholder /></div>;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Metadata & action bar */}
      <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-4 py-2 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground">
          <Badge tone="plain" className="font-mono text-2xs">{file.mime}</Badge>
          <span className="tabular-nums">{formatBytes(file.size)}</span>
          <span aria-hidden="true">·</span>
          <Time at={file.created_at} />
          {file.summary ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="max-w-[280px] truncate" title={file.summary}>{file.summary}</span>
            </>
          ) : null}
        </div>
        <div className="flex flex-none flex-wrap items-center gap-1.5">
          {canToggleRichRaw ? (
            <div
              role="group"
              aria-label={t('proj.preview.modeAria')}
              className="inline-flex items-center rounded-md border border-border bg-background p-0.5"
            >
              <button
                type="button"
                aria-pressed={viewMode === 'rich'}
                onClick={() => setViewMode('rich')}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-xs px-2 py-0.5 text-xs font-medium transition-colors',
                  viewMode === 'rich' ? 'bg-raised text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {kind === 'csv' ? <Table2 className="size-3" aria-hidden="true" /> : <Eye className="size-3" aria-hidden="true" />}
                {kind === 'csv'
                  ? t('proj.preview.modeTable')
                  : kind === 'json'
                    ? t('proj.preview.modeFormatted')
                    : t('proj.preview.modeRendered')}
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'raw'}
                onClick={() => setViewMode('raw')}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-xs px-2 py-0.5 text-xs font-medium transition-colors',
                  viewMode === 'raw' ? 'bg-raised text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Code2 className="size-3" aria-hidden="true" />
                {t('proj.preview.modeSource')}
              </button>
            </div>
          ) : null}

          {kind !== 'pdf' && (viewMode === 'raw' || kind === 'text' || kind === 'json') && text !== null ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-pressed={wrapLines}
              className="h-7 min-h-0 px-2 text-xs"
              title={t('proj.preview.toggleWrap')}
              onClick={() => setWrapLines((prev) => !prev)}
            >
              <WrapText className="size-3.5" aria-hidden="true" />
              {t('proj.preview.wrapBtn')}
            </Button>
          ) : null}

          {text !== null ? <CopyButton value={copyValue} label={t('proj.preview.copySource')} /> : null}

          {kind === 'pdf' && pdfUrl ? (
            <Button variant="ghost" size="sm" className="h-7 min-h-0 px-2 text-xs" asChild>
              <a href={pdfUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="size-3.5" aria-hidden="true" />
                {t('proj.preview.openNewTab')}
              </a>
            </Button>
          ) : null}

          {onAttachToComposer ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 min-h-0 px-2 text-xs"
              onClick={() => onAttachToComposer(file)}
            >
              <Paperclip className="size-3.5" aria-hidden="true" />
              {t('quote.action')}
            </Button>
          ) : null}

          <Button variant="secondary" size="sm" className="h-7 min-h-0 px-2.5 text-xs" asChild>
            <a href={downloadUrl} download={file.name}>
              <Download className="size-3.5" aria-hidden="true" />
              {t('proj.files.download')}
            </a>
          </Button>
        </div>
      </div>

      {/* Preview content area */}
      <div className={cn('min-h-0 flex-1 overflow-auto', kind === 'pdf' ? 'flex flex-col p-0' : 'p-5')}>
        {loading ? (
          <div className="grid gap-3" aria-label={t('common.loading')}>
            <Skeleton className="h-6 w-2/5" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-11/12" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : tooLargeForText ? (
          <div className="mx-auto flex max-w-md flex-col items-center gap-3 rounded-xl border border-border bg-muted/40 p-6 text-center">
            <FileText className="size-8 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">{t('proj.preview.tooLargeTitle', { size: formatBytes(file.size) })}</p>
            <Note className="text-xs">{t('proj.preview.tooLargeDesc')}</Note>
            <Button variant="primary" size="sm" asChild>
              <a href={downloadUrl} download={file.name}>
                <Download className="size-3.5" aria-hidden="true" />
                {t('proj.preview.downloadFull')}
              </a>
            </Button>
          </div>
        ) : error ? (
          <div className="grid gap-3">
            <Problem role="alert">{t('proj.preview.loadFailed', { reason: error })}</Problem>
            <div>
              <Button variant="secondary" size="sm" asChild>
                <a href={downloadUrl} download={file.name}>
                  <Download className="size-3.5" aria-hidden="true" />
                  {t('proj.files.download')}
                </a>
              </Button>
            </div>
          </div>
        ) : kind === 'pdf' && pdfUrl ? (
          <iframe
            src={pdfUrl}
            title={file.name}
            className="min-h-[75vh] w-full flex-1 border-0 bg-muted/30"
          />
        ) : kind === 'markdown' && viewMode === 'rich' && text !== null ? (
          <div className="mx-auto max-w-[780px]">
            {truncatedChars ? (
              <Note className="mb-3 rounded-lg bg-waiting-soft/50 px-3 py-2 text-xs text-waiting-foreground">
                {t('proj.preview.truncatedChars')}
              </Note>
            ) : null}
            <Markdown text={text} projectId={projectId} />
          </div>
        ) : kind === 'csv' && viewMode === 'rich' && csvParsed ? (
          <div className="grid gap-2.5">
            {csvParsed.truncated || truncatedChars ? (
              <Note className="rounded-lg bg-muted px-3 py-2 text-xs">
                {t('proj.preview.csvTruncated', { max: MAX_CSV_ROWS })}
              </Note>
            ) : null}
            {csvParsed.rows.length > 0 ? (
              <div className="overflow-auto rounded-lg border border-border">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 bg-muted/90 backdrop-blur-xs">
                    <tr className="border-b border-border">
                      <th className="w-10 border-r border-border/60 px-2 py-1.5 text-right font-mono text-2xs text-faint tabular-nums">#</th>
                      {csvParsed.rows[0]!.map((header, colIdx) => (
                        <th key={colIdx} className="border-r border-border/60 px-2.5 py-1.5 font-semibold text-foreground last:border-r-0">
                          {header || `Col ${colIdx + 1}`}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60">
                    {csvParsed.rows.slice(1).map((cells, rowIdx) => (
                      <tr key={rowIdx} className="hover:bg-hover/40">
                        <td className="border-r border-border/60 px-2 py-1 text-right font-mono text-2xs text-faint tabular-nums">{rowIdx + 1}</td>
                        {csvParsed.rows[0]!.map((_, colIdx) => (
                          <td key={colIdx} className="max-w-[320px] truncate border-r border-border/60 px-2.5 py-1 text-foreground last:border-r-0" title={cells[colIdx] ?? ''}>
                            {cells[colIdx] ?? ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Note>{t('proj.preview.emptyFile')}</Note>
            )}
          </div>
        ) : text !== null ? (
          <div className="grid gap-2.5">
            {truncatedChars ? (
              <Note className="rounded-lg bg-waiting-soft/50 px-3 py-2 text-xs text-waiting-foreground">
                {t('proj.preview.truncatedChars')}
              </Note>
            ) : null}
            {text.length === 0 ? (
              <Note>{t('proj.preview.emptyFile')}</Note>
            ) : (
              <pre
                className={cn(
                  'rounded-xl border border-border bg-muted/40 p-4 font-mono text-xs leading-relaxed text-foreground',
                  wrapLines ? 'whitespace-pre-wrap wrap-anywhere' : 'overflow-x-auto whitespace-pre',
                )}
              >
                {kind === 'json' && viewMode === 'rich' && jsonFormatted ? jsonFormatted.text : text}
              </pre>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export interface ProjectFilePreviewProps {
  projectId: string;
  file: ProjectFileSummary | null;
  onOpenChange: (open: boolean) => void;
  footer?: ReactNode;
  onCloseAutoFocus?: (event: Event) => void;
  onAttachToComposer?: (file: ProjectFileSummary) => void;
}

export function ProjectFilePreview({
  projectId,
  file,
  onOpenChange,
  footer,
  onCloseAutoFocus,
  onAttachToComposer,
}: ProjectFilePreviewProps) {
  const kind = file ? filePreviewKind(file) : null;
  if (!file || !kind) return null;

  if (kind === 'image') {
    return (
      <ImageLightbox
        src={projectFileRawUrl(projectId, file.id)}
        alt={file.name}
        onCloseAutoFocus={onCloseAutoFocus}
        open={true}
        onOpenChange={onOpenChange}
      />
    );
  }

  if (kind === 'artifact') {
    return (
      <Sheet open={true} onOpenChange={onOpenChange}>
        <SheetContent
          title={file.name}
          footer={footer}
          onCloseAutoFocus={onCloseAutoFocus}
          className="w-[min(960px,95vw)] max-w-none"
          bodyClassName="flex flex-col p-0"
        >
          <ArtifactFrame
            projectId={projectId}
            fileId={file.id}
            title={file.name}
            mime={file.mime}
            mode="sheet"
          />
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Sheet open={true} onOpenChange={onOpenChange}>
      <SheetContent
        title={file.name}
        footer={footer}
        onCloseAutoFocus={onCloseAutoFocus}
        className="w-[min(920px,95vw)] max-w-none"
        bodyClassName="flex min-h-0 flex-col p-0"
      >
        <DocumentPreviewBody
          projectId={projectId}
          file={file}
          kind={kind}
          onAttachToComposer={onAttachToComposer}
        />
      </SheetContent>
    </Sheet>
  );
}
