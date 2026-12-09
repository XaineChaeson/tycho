import { useQueryClient } from '@tanstack/react-query';
import { ZoomIn } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { pullRequestReading } from '@shared/pull-request.ts';
import { ImageLightbox } from '@/components/artifact-preview';
import { FileReferenceAction } from '@/components/file-reference-action';
import { messageOf, post, projectFileRawUrl } from '@/lib/api';
import { fileTitle } from '@/lib/file-reference';
import { useI18n } from '@/lib/i18n';
import { taskQuery } from '@/lib/queries';
import type { ProjectFileSummary, ReleasePackage, Run, TaskPage } from '@/lib/types';
import { humanizeDisplayPath, V1Button, V1ConfirmDialog, V1SectionLabel } from './primitives';

type Confirmation = { kind: 'merge'; pr: string; commit: string } | { kind: 'install'; pkg: ReleasePackage };

const RASTER_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif)$/i;

interface GalleryItem {
  key: string;
  src: string;
  title: string;
  file?: ProjectFileSummary;
}

export function RunDelivery({ data, run }: { data: TaskPage; run: Run }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const releases = data.releases;
  const fetch = releases?.earlier_fetches?.find(item => item.run_id === run.id) ?? (releases?.fetch?.run_id === run.id ? releases.fetch : null);
  const packages = releases?.packages?.filter(pkg => pkg.run_id === run.id) ?? [];
  const pr = pullRequestReading(run.receipt);
  const land = data.landable;
  const current = run.id === data.runs.at(-1)?.id;
  // A reviewed fix-up round may inherit the PR opened by an earlier round.
  const reading = current && land?.pr ? land.pr : pr && 'url' in pr ? pr.url : null;
  const merge = current && land?.landable && land.pr && land.commit
    ? { kind: 'merge' as const, pr: land.pr, commit: land.commit } : null;
  const retry = Boolean(data.task.state === 'done' && !releases?.dropped?.some(item => item.run_id === run.id) &&
    (fetch?.failed || run.receipt?.artifacts?.some(item => item.kind === 'file') && !fetch?.registered));
  const registered = fetch?.registered?.files ?? [];
  const projectId = data.task.project_id ?? data.deliverables?.[0]?.project_id ?? null;
  const deliverableImages = projectId && current
    ? (data.deliverables ?? []).filter((file) => !file.unavailable && file.is_image && !file.previewable)
    : [];
  const coveredNames = new Set(deliverableImages.map((file) => file.name.split('/').at(-1) ?? file.name));
  const gallery: GalleryItem[] = [
    ...deliverableImages.map((file) => ({
      key: `deliv:${file.id}`,
      src: projectFileRawUrl(projectId!, file.id),
      title: fileTitle(file),
      file,
    })),
    ...registered
      .filter((name) => RASTER_EXT_RE.test(name) && !coveredNames.has(name.split('/').at(-1) ?? name))
      .map((name) => ({
        key: `reg:${run.id}:${name}`,
        src: `/api/runs/${encodeURIComponent(run.id)}/artifact?name=${encodeURIComponent(name)}`,
        title: humanizeDisplayPath(name),
      })),
  ];
  const taskUrl = `/api/tasks/${encodeURIComponent(data.task.id)}`;
  const refresh = () => client.invalidateQueries({ queryKey: taskQuery(data.task.id).queryKey });
  async function perform(intent: Confirmation | 'retry') {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (intent === 'retry') {
        const result = await post<{ problem?: string | null }>(taskUrl + '/artifacts', { run_id: run.id });
        if (result?.problem) setError(result.problem);
      } else if (intent.kind === 'merge') {
        await post(taskUrl + '/integrate', { expected: { pr: intent.pr, commit: intent.commit } });
      } else {
        const { file, sha256, bytes } = intent.pkg;
        await post(`/api/releases/${encodeURIComponent(run.id)}/launch?confirm=1`, { name: file, sha256, bytes });
      }
      setConfirm(null);
      await refresh();
    } catch (err) { setError(messageOf(err)); }
    finally { setBusy(false); }
  }
  if (!reading && !registered.length && !gallery.length && !packages.length && !retry && !fetch?.failed) return null;
  const title = t(confirm?.kind === 'install' ? 'tsk.release.title' : 'tsk.land.title');
  const activeGalleryItem = lightboxIndex !== null ? gallery[lightboxIndex] ?? null : null;
  return <section data-slot="run-delivery" className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 text-xs wrap-anywhere">
    <V1SectionLabel>{t('tsk.deliverables.title')}</V1SectionLabel>
    {gallery.length > 0 && (
      <div data-slot="run-delivery-gallery" className="flex flex-wrap gap-2">
        {gallery.map((item, idx) => (
          <button
            key={item.key}
            type="button"
            aria-label={t('tsk.deliverables.zoomAria', { name: item.title })}
            onClick={(event) => {
              openerRef.current = event.currentTarget;
              setLightboxIndex(idx);
            }}
            className="group relative flex w-36 max-w-full cursor-zoom-in flex-col overflow-hidden rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] text-left transition-[border-color] duration-[75ms] hover:border-[var(--accent-border)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-focus)]"
          >
            <div className="relative flex h-24 w-full items-center justify-center overflow-hidden bg-[var(--surface-muted)]">
              <img
                src={item.src}
                alt={item.title}
                loading="lazy"
                className="h-full w-full object-cover transition-transform duration-150 group-hover:scale-[1.03]"
              />
              <span
                aria-hidden="true"
                className="absolute right-1.5 bottom-1.5 inline-flex size-6 items-center justify-center rounded-full bg-[var(--lightbox-chrome)] text-[var(--lightbox-fg)] opacity-0 transition-opacity duration-100 group-hover:opacity-100 group-focus-visible:opacity-100"
              >
                <ZoomIn className="size-3.5" />
              </span>
            </div>
            <span className="truncate px-2 py-1 text-[11px] text-[var(--fg-secondary)]" title={item.title}>
              {item.title}
            </span>
          </button>
        ))}
      </div>
    )}
    {registered.map(name => <a className="underline" key={name} href={`/api/runs/${encodeURIComponent(run.id)}/artifact?name=${encodeURIComponent(name)}`} download>{humanizeDisplayPath(name)}</a>)}
    {fetch?.failed && <p role="status">{t(fetch.registered ? 'tsk.deliverables.fetchFailedHasPrev' : 'tsk.deliverables.fetchFailedNoPrev', { problem: fetch.failed.problem })}</p>}
    {retry && <V1Button size="xs" disabled={busy} onClick={() => void perform('retry')}>{t('tsk.deliverables.refetchBtn')}</V1Button>}
    {reading && <div className="flex flex-wrap items-center gap-2">
      <a href={reading} className="break-all underline" target="_blank" rel="noreferrer">{reading}</a>
      {merge && <V1Button size="xs" onClick={() => { setError(''); setConfirm(merge); }}>{t('tsk.land.title')}</V1Button>}
      {land?.pr === reading && land.active_landing_task_id && <Link to={`/dispatch?task=${encodeURIComponent(land.active_landing_task_id)}`}>{t('tsk.land.viewLandingTask')}</Link>}
    </div>}
    {packages.map(pkg => <div key={pkg.file} className="flex flex-wrap items-center gap-2">
      <span>{humanizeDisplayPath(pkg.file)} · {pkg.version}</span>
      <V1Button size="xs" disabled={busy || releases.host_busy || releases.attempting || Boolean(pkg.blocked_reason)} onClick={() => { setError(''); setConfirm({ kind:'install', pkg }); }}>{t('tsk.release.title')}</V1Button>
      {pkg.blocked_reason && <p>{pkg.blocked_reason}</p>}
    </div>)}
    {error && !confirm && <p role="alert">{error}</p>}
    {activeGalleryItem && (
      <ImageLightbox
        open
        src={activeGalleryItem.src}
        alt={activeGalleryItem.title}
        onOpenChange={(open) => { if (!open) setLightboxIndex(null); }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          openerRef.current?.focus({ preventScroll: true });
        }}
        status={activeGalleryItem.file ? <FileReferenceAction image source={activeGalleryItem.file} /> : undefined}
        navigation={gallery.length > 1 ? {
          index: lightboxIndex!,
          count: gallery.length,
          onSelect: (next) => { if (gallery[next]) setLightboxIndex(next); },
        } : undefined}
      />
    )}
    {confirm && <V1ConfirmDialog open title={title} confirmLabel={title} destructive busy={busy} error={error}
      description={t(confirm.kind === 'merge' ? 'tsk.land.ownerConfirm' : 'tsk.release.ownerConfirm', {
        task: data.task.title, round: data.runs.indexOf(run) + 1,
      })} onClose={() => { if (!busy) setConfirm(null); }} onConfirm={() => perform(confirm)}>
      <p className="break-all text-sm">{confirm.kind === 'merge' ? `${data.task.title} · ${confirm.pr} · ${confirm.commit}`
        : `${confirm.pkg.file} · ${confirm.pkg.version} · SHA-256 ${confirm.pkg.sha256}`}</p>
    </V1ConfirmDialog>}
  </section>;
}
