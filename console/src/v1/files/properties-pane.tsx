// Right Properties & Outline Pane (`280px`).
// Auto-expanded at >= 1920px, auto-collapsed at 1280–1919px with toolbar toggle button.
// Displays Markdown document outline, file metadata, retention policy, and task/diff provenance.
import { ExternalLink, FileDiff, ListTree } from 'lucide-react';
import { Link } from 'react-router';
import { formatTime, fullTime } from '@shared/time.ts';
import { formatResetCountdown } from '@/components/account-quota-popover';
import { formatFileSize } from '@/components/project-files';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { V1Badge, V1SectionLabel } from '../primitives.tsx';
import type { ProjectFileCatalogItem } from '../types.ts';
import type { OutlineHeading } from './preview-stage.tsx';
import { inferMimeFromName } from './use-file-catalog.ts';

export function FilesPropertiesPane({
  item,
  outline,
}: {
  item: ProjectFileCatalogItem | null;
  outline: readonly OutlineHeading[];
}) {
  const { locale, t } = useI18n();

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

  const availabilityTone = item.availability === 'local'
    ? 'success'
    : item.availability === 'not_retrieved'
      ? 'waiting'
      : 'failed';

  const expiry = item.is_ephemeral && item.expires_at ? formatResetCountdown(item.expires_at) : null;
  const mime = item.mime ?? inferMimeFromName(item.name);

  function scrollToHeading(text: string): void {
    const stage = document.querySelector('[data-slot="v1-files-preview"]');
    if (!stage) return;
    const nodes = stage.querySelectorAll('h1, h2, h3, h4');
    for (const node of nodes) {
      if (node.textContent?.trim() === text) {
        node.scrollIntoView({ behavior: 'smooth', block: 'start' });
        break;
      }
    }
  }

  return (
    <aside
      data-slot="v1-files-properties"
      aria-label={t('v1.files.propsTitle')}
      className="flex h-full w-[280px] min-h-0 flex-none flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
    >
      <div className="flex h-10 flex-none items-center gap-2 border-b border-[var(--border-subtle)] px-3.5">
        <ListTree className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.65} aria-hidden="true" />
        <h2 className="text-xs font-semibold text-[var(--fg-primary)]">{t('v1.files.propsTitle')}</h2>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto [scrollbar-gutter:stable] p-3.5 text-xs">
        {/* Document Outline */}
        <section className="flex flex-col gap-1.5">
          <V1SectionLabel>{t('v1.files.propsOutline')}</V1SectionLabel>
          {outline.length > 0 ? (
            <ul className="flex flex-col gap-0.5">
              {outline.map((heading) => (
                <li key={heading.id}>
                  <button
                    type="button"
                    onClick={() => scrollToHeading(heading.text)}
                    style={{ paddingLeft: `${Math.max(0, heading.level - 1) * 10 + 6}px` }}
                    className="w-full cursor-pointer truncate rounded-[var(--radius-v1-xs)] py-1 pr-2 text-left text-xs text-[var(--fg-secondary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                    title={heading.text}
                  >
                    {heading.text}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.files.propsNoOutline')}</p>
          )}
        </section>

        {/* File Properties */}
        <section className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-4">
          <V1SectionLabel>{t('v1.files.propsMeta')}</V1SectionLabel>
          <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-y-2 text-xs">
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
            <dd className="flex flex-wrap items-center gap-1">
              <V1Badge tone={item.is_ephemeral ? 'waiting' : 'neutral'}>
                {item.is_ephemeral ? t('v1.files.retentionTemporary') : t('v1.files.retentionProject')}
              </V1Badge>
              {expiry ? (
                <span className="font-mono text-[10px] text-[var(--state-waiting)] tabular-nums">
                  {t('v1.files.expiresIn', { time: expiry })}
                </span>
              ) : null}
            </dd>

            <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsAvailability')}</dt>
            <dd>
              <V1Badge tone={availabilityTone}>{availabilityLabel}</V1Badge>
            </dd>

            <dt className="text-[var(--fg-tertiary)]">{t('v1.files.propsCreated')}</dt>
            <dd
              className="font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums"
              title={fullTime(item.created_at, locale)}
            >
              {formatTime(item.created_at, new Date(), locale)}
            </dd>
          </dl>
          {item.summary ? (
            <p className="mt-1 rounded-[var(--radius-v1-sm)] bg-[var(--surface-primary)] p-2 text-xs text-[var(--fg-secondary)] wrap-anywhere">
              {item.summary}
            </p>
          ) : null}
        </section>

        {/* Provenance & Direct Links */}
        {item.task_id ? (
          <section className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-4">
            <V1SectionLabel>{t('v1.files.propsSource')}</V1SectionLabel>
            <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-y-2 text-xs">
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
            <div className="mt-1 flex flex-col gap-1.5">
              <Link
                to={`/v1/dispatch?task=${encodeURIComponent(item.task_id)}`}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 text-xs font-medium text-[var(--fg-primary)] no-underline',
                  'transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)]',
                )}
              >
                <ExternalLink className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.65} aria-hidden="true" />
                <span>{t('v1.files.propsOpenInspector')}</span>
              </Link>
              <Link
                to={`/task/${encodeURIComponent(item.task_id)}`}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 text-xs font-medium text-[var(--fg-primary)] no-underline',
                  'transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)]',
                )}
              >
                <FileDiff className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.65} aria-hidden="true" />
                <span>{t('v1.files.propsOpenDiff')}</span>
              </Link>
            </div>
          </section>
        ) : null}
      </div>
    </aside>
  );
}
