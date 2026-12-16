import { useQuery } from '@tanstack/react-query';
import { corruptOutputFile, type BackupSpace, type Volume, type SpaceProblem } from '@shared/storage-space.ts';
import { fullTime } from '@shared/time.ts';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { MachineNode } from '@/lib/types';
import { V1Button } from './primitives';

function useSize() {
  const { t, locale } = useI18n();
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  return (bytes: number | null | undefined) => {
    if (bytes == null) return t('mach.space.na');
    const power = bytes ? Math.min(4, Math.floor(Math.log2(bytes) / 10)) : 0;
    return number.format(bytes / 1024 ** power) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][power];
  };
}

function Volumes({ volumes, at }: { volumes: Volume<string>[]; at: number }) {
  const size = useSize();
  const { t, locale } = useI18n();
  return <div className="grid gap-1 tabular-nums">
    {volumes.map(v => <p key={v.roles.join('-')}>
      <strong className="font-medium text-[var(--fg-primary)]">{v.roles.map(role => t('mach.space.' + role)).join(' / ')}</strong>
      {' · '}{t('mach.space.available', { free: size(v.available), reserved: size(v.reserved),
        inodes: v.inodes?.toLocaleString(locale) ?? t('mach.space.na') })}
      {v.fault && <> · {t('mach.space.' + v.fault)}</>}
    </p>)}
    <p>{t('mach.space.sample', { time: fullTime(at, locale) })}</p>
  </div>;
}

export function MachineSpace({ node }: { node: MachineNode }) {
  const { t, locale } = useI18n();
  const size = useSize();
  const c = node.output?.capacity;
  const s = c?.space;
  const invalidFile = node.output?.invalidFile ?? corruptOutputFile(c?.issue);
  const problems: SpaceProblem[] = !node.connected ? ['offline'] : node.output?.problems
    ?? (!c ? ['pending'] : invalidFile ? ['json'] : c.issue ? ['inventory'] : !c.available_runs ? ['budget'] : ['legacy']);
  const disk = s?.volumes.find(v => v.roles.includes('output'));
  const current = node.connected && !problems.includes('stale');
  const mib = (n: number) => (n / 1048576).toLocaleString(locale, { maximumFractionDigits: 2 });
  return <div data-slot="machine-space" tabIndex={-1} className="col-span-full min-w-0 wrap-anywhere text-xs leading-relaxed text-[var(--fg-secondary)]">
    {current && c && <details>
      <summary className="min-h-10 w-fit max-w-full cursor-pointer content-center rounded-sm font-medium text-[var(--fg-primary)] tabular-nums hover:underline focus-visible:outline-offset-2">
        {c.issue ? t('mach.space.details') : t('mach.space.summary', {
          disk: size(disk?.available), free: size(c.free_bytes), runs: c.available_runs,
        })}
      </summary>
      <div className="grid gap-1 pb-2">
        {s && <Volumes {...s} />}
        {!c.issue && <p>{t('mach.output.capacity', {
          used: mib(c.used_bytes), reserved: mib(c.reserved_bytes), external: mib(c.external_bytes),
          limit: mib(c.limit_bytes), available: c.available_runs, unknown: '',
          other: c.other_node_reserved_bytes ? t('mach.output.otherReserved', { mib: mib(c.other_node_reserved_bytes) }) : '',
        })}</p>}
        {s && <p>{t('mach.space.cost', { cost: size(s.per_run) })}</p>}
      </div>
    </details>}
    <div role="status">{problems.map(p => <p key={p} className={['legacy', 'pending', 'offline'].includes(p) ? undefined : 'text-[var(--state-waiting)]'}>
      {t('mach.space.' + p, { file: invalidFile ?? '' })}
    </p>)}</div>
  </div>;
}

export function BackupPreview() {
  const { t } = useI18n();
  const size = useSize();
  const query = useQuery({
    queryKey: ['backup-space'], enabled: false, retry: false, gcTime: 0,
    queryFn: ({ signal }) => api<BackupSpace>('/api/backup/space', { signal }),
  });
  const view = query.data;
  return <div data-slot="backup-space" className="grid gap-2 text-xs leading-relaxed text-[var(--fg-secondary)] wrap-anywhere">
    <V1Button className="min-h-10 justify-self-start" variant="secondary" size="sm" disabled={query.isFetching}
      onClick={() => void query.refetch()}>
      {t(view ? 'mach.space.check' : 'mach.space.preview')}
    </V1Button>
    <div role="status">
      {query.isFetching ? t('mach.space.loading') : query.isError ? t('mach.space.failed') : view && <div className="grid gap-2">
        <p className="font-medium text-[var(--fg-primary)]">{t('mach.space.usage', { bytes: size(view.allocated), shared: view.shared })}</p>
        <Volumes {...view} />
        <p>{t('mach.space.counts', view.counts)}</p>
        {view.incomplete && <p>{t('mach.space.partial')}</p>}
        <p>{t(view.rollback === 'located' ? 'mach.space.located' : 'mach.space.uncertain')} {t('mach.space.protected')}</p>
      </div>}
    </div>
  </div>;
}
