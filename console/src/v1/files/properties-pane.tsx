import { cleanFileText } from '@/lib/file-reference';
// Right Properties & Outline Pane (`280px`).
// Auto-expanded at >= 1920px, auto-collapsed at 1280–1919px with toolbar toggle button.
// Features a 40px header aligned flush with the catalog and preview toolbars, an editorial
// left-rail guide for the document outline, and crisp borderless key-value typography.
import { ExternalLink, FileDiff, ListTree, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { formatTime, fullTime } from '@shared/time.ts';
import { formatResetCountdown } from '@/components/account-quota-popover';
import { formatFileSize } from '@/lib/file-size';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { V1SectionLabel } from '../primitives.tsx';
import type { ProjectFileCatalogItem } from '../types.ts';
import type { OutlineHeading } from './preview-stage.tsx';
import { inferMimeFromName } from './use-file-catalog.ts';

export function FilesPropertiesPane({
  item,
  outline,
  onClose,
  hasCodeSources = false,
  inSheet = false,
}: {
  item: ProjectFileCatalogItem | null;
  outline: readonly OutlineHeading[];
  hasCodeSources?: boolean;
  inSheet?: boolean;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);

  if (!item) return null;

  const sourceLabel = item.source === 'project_file'
    ? t('v1.files.sourceProjectFile')
    : item.source === 'run_artifact'
      ? t('v1.files.sourceRunArtifact')
      : t('v1.files.sourceRunReport');

  const availabilityLabel = item.availability === 'local'
    ? t('v1.files.statusLocal')
    : item.availability === 'not_retrieved'
      ? t('v1.files.statusNotRetrieved')
      : item.availability === 'cleared'
        ? t('v1.files.statusCleared')
        : item.availability === 'invalid'
          ? t('v1.files.statusInvalid')
          : t('v1.files.statusMissing');

  const availabilityDotClass = item.availability === 'local'
    ? 'bg-[var(--state-success)]'
    : item.availability === 'not_retrieved'
      ? 'bg-[var(--state-waiting)]'
      : 'bg-[var(--state-failed)]';

  const expiry = item.is_ephemeral && item.expires_at ? formatResetCountdown(item.expires_at) : null;
  const mime = item.mime ?? inferMimeFromName(item.name);

  function scrollToHeading(heading: OutlineHeading): void {
    setActiveHeadingId(heading.id);
    const stage = document.querySelector('[data-slot="v1-files-preview"]');
    if (!stage) return;
    if (inSheet) onClose();
    stage.querySelector('[data-source-line="' + heading.line + '"]')?.scrollIntoView({ block: 'start' });
  }

  return (
    <aside
      data-slot="v1-files-properties"
      aria-label={t('v1.files.propsTitle')}
      className="flex h-full w-full max-w-[340px] min-[620px]:w-[280px] min-h-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
    >
      {/* Fixed 40px (`h-10`) header aligned pixel-for-pixel with left search header & center toolbar */}
      {!inSheet && <div
        data-slot="v1-properties-toolbar"
        className="flex h-10 flex-none items-center gap-2 border-b border-[var(--border-subtle)] px-5"
      >
        <ListTree className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.65} aria-hidden="true" />
        <h2 className="text-xs font-medium text-[var(--fg-primary)]">{t('v1.files.propsTitle')}</h2>
        <button type="button" aria-label={t('common.close')} onClick={onClose} className="ml-auto inline-flex size-7 items-center justify-center"><X className="size-4" /></button>
      </div>}

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto [scrollbar-gutter:stable] p-5 text-xs">
        {/* Document Outline with subtle vertical left indicator line */}
        <section className="flex flex-col gap-2.5">
          <V1SectionLabel>{t('v1.files.propsOutline')}</V1SectionLabel>
          {outline.length > 0 ? (
            <ul className="flex flex-col border-l border-[var(--border-subtle)]">
              {outline.map((heading, idx) => {
                const isActive = activeHeadingId ? activeHeadingId === heading.id : idx === 0;
                const indentPx = Math.max(0, heading.level - 1) * 10 + 12;
                return (
                  <li key={heading.id}>
                    <button
                      type="button"
                      onClick={() => scrollToHeading(heading)}
                      style={{ paddingLeft: `${indentPx}px` }}
                      className={cn(
                        '-ml-px block w-full cursor-pointer truncate border-l py-1 pr-2 text-left text-xs transition-[border-color,color] duration-[75ms]',
                        isActive
                          ? 'border-[var(--fg-primary)] font-medium text-[var(--fg-primary)]'
                          : heading.level <= 2
                            ? 'border-transparent text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]'
                            : 'border-transparent text-[var(--fg-tertiary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-secondary)]',
                      )}
                      title={heading.text}
                    >
                      {heading.text}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.files.propsNoOutline')}</p>
          )}
        </section>

        {/* Clean Key-Value File Properties (borderless typography) */}
        <section className="flex flex-col gap-3 border-t border-[var(--border-subtle)] pt-5">
          <V1SectionLabel>{t('v1.files.propsMeta')}</V1SectionLabel>
          <dl className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-2 gap-y-2.5 text-xs">
            <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsKind')}</dt>
            <dd className="truncate text-[var(--fg-primary)]">{sourceLabel}</dd>

            <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsMime')}</dt>
            <dd className="truncate font-mono text-[11px] text-[var(--fg-secondary)]" title={mime}>{mime}</dd>

            {typeof item.size === 'number' ? (
              <>
                <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsSize')}</dt>
                <dd className="font-mono text-[11px] text-[var(--fg-primary)] tabular-nums">{formatFileSize(item.size)}</dd>
              </>
            ) : null}

            <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsRetention')}</dt>
            <dd className="flex flex-wrap items-center gap-1.5">
              <span className={cn(item.is_ephemeral ? 'text-[var(--state-waiting)]' : 'text-[var(--fg-primary)]')}>
                {item.is_ephemeral ? t('v1.files.retentionTemporary') : t('v1.files.retentionProject')}
              </span>
              {expiry ? (
                <span className="font-mono text-[10.5px] text-[var(--state-waiting)] tabular-nums">
                  · {t('v1.files.expiresIn', { time: expiry })}
                </span>
              ) : null}
            </dd>

            <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsAvailability')}</dt>
            <dd className="flex items-center gap-1.5 text-[var(--fg-primary)]">
              <span aria-hidden="true" className={cn('size-1.5 flex-none rounded-full', availabilityDotClass)} />
              <span>{availabilityLabel}</span>
            </dd>

            <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsCreated')}</dt>
            <dd
              className="font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums"
              title={fullTime(item.created_at, locale)}
            >
              {formatTime(item.created_at, new Date(), locale)}
            </dd>
          </dl>
          {cleanFileText(item.summary ?? '') ? (
            <p className="mt-1 border-l-2 border-[var(--border-subtle)] pl-3 text-xs leading-5 text-[var(--fg-secondary)] wrap-anywhere">
              {cleanFileText(item.summary ?? '')}
            </p>
          ) : null}
        </section>

        {/* Provenance & Direct Links (adapts to direct vs repo-backed agents) */}
        {item.task_id ? (
          <section className="flex flex-col gap-3 border-t border-[var(--border-subtle)] pt-5">
            <V1SectionLabel>{t('v1.files.propsSource')}</V1SectionLabel>
            <dl className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-2 gap-y-2 text-xs">
              {item.task_title ? (
                <>
                  <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsTask')}</dt>
                  <dd className="truncate font-medium text-[var(--fg-primary)]" title={item.task_title}>
                    {item.task_title}
                  </dd>
                </>
              ) : null}
              {typeof item.task_revision === 'number' ? (
                <>
                  <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsRevision')}</dt>
                  <dd className="font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                    rev {item.task_revision}
                  </dd>
                </>
              ) : null}
            </dl>
            <div className="flex flex-col gap-1">
              <Link
                to={`/dispatch?task=${encodeURIComponent(item.task_id)}`}
                className="inline-flex h-7 items-center gap-2 rounded-[var(--radius-v1-sm)] px-2 text-xs font-medium text-[var(--fg-secondary)] no-underline transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
              >
                <ExternalLink className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.65} aria-hidden="true" />
                <span>{t('v1.files.propsOpenInspector')}</span>
              </Link>
              {hasCodeSources ? (
                <Link
                  to={`/dispatch?task=${encodeURIComponent(item.task_id)}&tab=diff${item.run_id ? `&run=${encodeURIComponent(item.run_id)}` : ''}`}
                  className="inline-flex h-7 items-center gap-2 rounded-[var(--radius-v1-sm)] px-2 text-xs font-medium text-[var(--fg-secondary)] no-underline transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                >
                  <FileDiff className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.65} aria-hidden="true" />
                  <span>{t('v1.files.propsOpenDiff')}</span>
                </Link>
              ) : null}
            </div>
          </section>
        ) : null}
      </div>
    </aside>
  );
}
