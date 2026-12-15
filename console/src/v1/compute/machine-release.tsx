import { useState } from 'react';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { Machine } from '@/lib/types';
import { V1Button, V1ConfirmDialog } from '../primitives';
import { machineLabel } from './machine-status';

type Review = { ticket: string; version: string; target: string; retry: boolean };

export function MachineRelease({ machine, target, refresh }: {
  machine: Machine; target?: string | null; refresh(): Promise<void>;
}) {
  const { t } = useI18n();
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string>();
  const [error, setError] = useState('');
  const { connected, auto_update: auto, release, release_check: ticket } = machine.node;
  const version = release?.version;
  const aligned = version && target === version;
  const upgrade = release?.upgrade?.target === target ? release?.upgrade : null;
  const pending = Boolean(sent && (!ticket || ticket === sent));
  const failed = !pending && upgrade?.state === 'failed';
  const sample = upgrade?.sample;
  const canCheck = connected && auto && !aligned && target && version && ticket && ticket !== sent;
  const valid = canCheck && review?.ticket === ticket && review.target === target && review.version === version
    && review.retry === failed;
  const action = (retry: boolean) => t(retry ? 'mach.follow.retry' : 'mach.follow.action');
  const reasons: string[] = [];
  if (!connected) reasons.push(t('mach.follow.offline'));
  else if (auto === false) reasons.push(t('mach.follow.off'));
  else if (pending) reasons.push(t('mach.follow.received'));
  else if (failed) reasons.push(upgrade.detail, t('mach.follow.failed'));
  else if (sample) {
    if (sample.workers) {
      reasons.push(sample.worker_gate === 'receipt' ? t('mach.follow.receipt') :
        sample.worker_gate === 'evidence' ? t('mach.follow.proof') : t('mach.follow.workers', { count: sample.workers }));
    }
    if (sample.unknown) reasons.push(t('mach.follow.check', { count: sample.unknown }));
    if (sample.leads) reasons.push(t('mach.follow.lead', { count: sample.leads }));
    if (sample.sign_ins) reasons.push(t('mach.follow.signin', { count: sample.sign_ins }));
    if (sample.commands) reasons.push(t('mach.follow.command', { count: sample.commands,
      names: sample.command_kinds?.length ? ' (' + sample.command_kinds.join(', ') + ')' : '' }));
    if (sample.rescan) reasons.push(t('mach.follow.scan'));
    if (!reasons.length) reasons.push(t('mach.follow.waiting'));
  } else if (upgrade?.detail) reasons.push(upgrade.detail);
  if (connected && auto && !ticket && !sent) reasons.push(t(ticket === null ? 'mach.follow.pending' : 'mach.follow.old'));

  async function submit() {
    if (!review || busy || !valid) return;
    setBusy(true);
    setError('');
    try {
      const { ticket, version, target } = review;
      const result = await post<{state:string}>('/api/machines/' + encodeURIComponent(machine.id) + '/follow-release',
        { confirm: true, uid: machine.uid, ticket, version, target });
      setSent(result.state === 'waiting' ? ticket : undefined);
      if (result.state === 'failed' && !failed) setError(t('mach.follow.failed'));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setReview(undefined);
      setBusy(false);
      await refresh();
    }
  }

  if (!target || machine.node.ephemeral) return null;
  return <div className="col-span-full flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 max-sm:[&_button]:min-h-11 pointer-coarse:[&_button]:min-h-11" data-slot="machine-release">
    <div className="min-w-0 flex-1 basis-60 space-y-1 wrap-anywhere">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-medium">{t('mach.follow.label')}</span>
        <span className="font-mono tabular-nums">{version ?? t('mach.follow.missing')}</span>
        {aligned ? <span className="text-[var(--fg-secondary)]">{t('mach.follow.same')}</span> :
          <span className="font-medium">{t('mach.follow.target', { target })}</span>}
        {auto && <span className="text-[var(--fg-secondary)]">{t('mach.follow.auto')}</span>}
      </div>
      {!aligned && <p role="status" className={failed ? 'text-[var(--state-failed)]' : 'text-[var(--fg-secondary)]'}>
        {reasons.join(' ') || t('mach.follow.legacy')}
      </p>}
      {!aligned && error && <p role="alert" className="text-[var(--state-failed)]">{error}</p>}
    </div>
    {canCheck && <V1Button size="sm" disabled={busy}
      onClick={() => setReview({ ticket, version, target, retry: failed })}>
      {busy ? t('mach.follow.busy') : action(failed)}
    </V1Button>}
    {review && <V1ConfirmDialog open title={t('mach.follow.title', { machine: machineLabel(machine) })}
      description={t('mach.follow.impact', { version: review.version, target: review.target })}
      confirmLabel={action(review.retry)} confirmDisabled={!valid} busy={busy}
      error={busy || valid ? null : t('mach.follow.stale')} onClose={() => setReview(undefined)} onConfirm={submit}>
      {valid && reasons.length > 0 && <p className="wrap-anywhere text-sm">{reasons.join(' ')}</p>}
    </V1ConfirmDialog>}
  </div>;
}
