import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, Trash2, Webhook, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { CopyButton } from '@/components/bits';
import { fireLine } from '@/lib/triggers';
import { formatTime } from '@shared/time.ts';
import type { InboundKind } from '@shared/triggers.ts';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { inboundQuery } from '@/lib/queries';
import type { InboundSource, IssuedInboundKey } from '@/lib/types';
import { V1Badge, V1Button, V1ConfirmDialog } from '../primitives';

function CreateInboundDialog({
  open,
  source,
  agents,
  kinds,
  onClose,
  onCreated,
}: {
  open: boolean;
  source: InboundSource | null;
  agents: readonly { id: string; name: string }[];
  kinds: readonly { kind: InboundKind; label: string }[];
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [name, setName] = useState(source?.name ?? '');
  const [kind, setKind] = useState<InboundKind>(source?.kind ?? kinds[0]?.kind ?? 'tycho-v1');
  const [selectedAgents, setSelectedAgents] = useState<string[]>(source?.project_ids ?? []);
  const [note, setNote] = useState(source?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      cancelRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open]);

  function toggleAgent(id: string): void {
    setSelectedAgents((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function handleSubmit(): Promise<void> {
    if (busy || !name.trim() || selectedAgents.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const body = {
        name: name.trim(),
        kind,
        project_ids: selectedAgents,
        note: note.trim(),
      };
      if (source) await put(`/api/inbound/${encodeURIComponent(source.id)}`, body);
      else await post('/api/inbound', body);
      setName('');
      setNote('');
      onClose();
      await onCreated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="v1-dialog"
      onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (open) onClose();
      }}
    >
      <div className="flex flex-col gap-3.5 p-5 text-xs">
        <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
          {source ? t('common.edit') : t('v1b3.system.inboundNewBtn')}
        </h2>
        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}

        <div className="flex flex-col gap-1">
          <label htmlFor="v1-inb-name" className="text-[var(--fg-secondary)]">{t('set.inbound.fieldName')}</label>
          <input
            id="v1-inb-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('set.inbound.fieldNamePlaceholder')}
            autoComplete="off"
            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
          />
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="v1-inb-kind" className="text-[var(--fg-secondary)]">{t('set.inbound.fieldKind')}</label>
          <select
            id="v1-inb-kind"
            value={kind}
            disabled={Boolean(source)}
            onChange={(e) => { setKind(e.target.value as InboundKind); setSelectedAgents([]); }}
            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
          >
            {(kinds.length > 0 ? kinds : [{ kind: 'tycho-v1' as const, label: 'tycho-v1' }]).map((k) => (
              <option key={k.kind} value={k.kind}>{k.label}</option>
            ))}
          </select>
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-[var(--fg-secondary)]">{t('v1b3.system.inboundAgentsLabel')}</span>
          <div className="flex max-h-32 flex-col gap-1 overflow-y-auto rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] p-2">
            {agents.map((a) => (
              <label key={a.id} className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--fg-primary)]">
                <input
                  type={kind === 'standard-webhooks' ? 'radio' : 'checkbox'}
                  name="inbound-destination"
                  required={kind === 'standard-webhooks'}
                  checked={selectedAgents.includes(a.id)}
                  onChange={() => kind === 'standard-webhooks' ? setSelectedAgents([a.id]) : toggleAgent(a.id)}
                  className="accent-[var(--cta-bg)]"
                />
                <span>{a.name}</span>
              </label>
            ))}
          </div>
        </div>

        <label className="grid gap-1">{t('set.inbound.fieldNote')}
          <textarea value={note} onChange={(event) => setNote(event.target.value)} />
        </label>
        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button ref={cancelRef} size="sm" variant="secondary" autoFocus disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </V1Button>
          <V1Button
            size="sm"
            variant="primary"
            disabled={busy || !name.trim() || selectedAgents.length === 0}
            onClick={() => void handleSubmit()}
          >
            {busy ? t('common.saving') : selectedAgents.length ? t('w3b.system.saveTarget', { name: agents.filter(a => selectedAgents.includes(a.id)).map(a => a.name).join(t('set.listSep')) }) : t('common.save')}
          </V1Button>
        </div>
      </div>
    </dialog>
  );
}

export function InboundConnections() {
  const { t } = useI18n();
  const client = useQueryClient();
  const { data: inboundPage, error: readError, isPending } = useQuery(inboundQuery);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<{ sourceName: string; secret: string } | null>(null);

  const [createInboundOpen, setCreateInboundOpen] = useState(false);
  const [deleteSource, setDeleteSource] = useState<InboundSource | null>(null);
  const [editingSource, setEditingSource] = useState<InboundSource | null>(null);

  const agents = inboundPage?.projects ?? [];
  const agentNames = new Map(agents.map((a) => [a.id, a.name]));
  async function handleIssueKey(source: InboundSource): Promise<void> {
    if (busyKey) return;
    setBusyKey(`key:${source.id}`);
    setError(null);
    try {
      const issued = await post<IssuedInboundKey>(`/api/inbound/${encodeURIComponent(source.id)}/key`, {});
      setIssuedSecret({ sourceName: source.name, secret: issued.secret });

      await client.invalidateQueries({ queryKey: inboundQuery.queryKey });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleToggleSource(source: InboundSource): Promise<void> {
    if (busyKey) return;
    setBusyKey(`toggle:${source.id}`);
    setError(null);
    try {
      await post(`/api/inbound/${encodeURIComponent(source.id)}/enabled`, { enabled: !source.enabled });
      await client.invalidateQueries({ queryKey: inboundQuery.queryKey });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeleteSource(): Promise<void> {
    if (!deleteSource || busyKey) return;
    setBusyKey(`del:${deleteSource.id}`);
    setError(null);
    try {
      await del(`/api/inbound/${encodeURIComponent(deleteSource.id)}`);
      setDeleteSource(null);
      await client.invalidateQueries({ queryKey: inboundQuery.queryKey });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  return <>
    {readError && <p role="alert">{messageOf(readError)}</p>}
    {error && <p role="alert">{error}</p>}
    {isPending && <p role="status">{t('common.loading')}</p>}
        <section data-slot="v1-system-inbound" className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex flex-col gap-1">

              <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.system.inboundDesc')}</p>
            </div>
            <V1Button size="sm" variant="primary" onClick={() => { setEditingSource(null); setCreateInboundOpen(true); }}>
              <Plus className="size-3.5" aria-hidden="true" />
              <span>{t('v1b3.system.inboundNewBtn')}</span>
            </V1Button>
          </div>

          {/* One-time secret reveal box */}
          {issuedSecret ? (
            <div
              role="status"
              data-slot="v1-inbound-once-secret"
              className="flex flex-col gap-2.5 rounded-[var(--radius-v1-md)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] p-4 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--state-waiting)]">
                  {t('v1b3.system.inboundOnceTitle')} · {issuedSecret.sourceName}
                </span>
                <V1Button size="xs" variant="ghost" onClick={() => setIssuedSecret(null)}>
                  <X className="size-3" aria-hidden="true" />
                  <span>{t('v1b3.system.inboundOnceDismiss')}</span>
                </V1Button>
              </div>
              <p className="text-[var(--fg-primary)]">{t('v1b3.system.inboundOnceHint')}</p>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 overflow-x-auto rounded-[var(--radius-v1-xs)] bg-[var(--surface-primary)] px-2.5 py-1.5 font-mono text-xs text-[var(--fg-primary)]">
                  {issuedSecret.secret}
                </code>
                <CopyButton value={issuedSecret.secret} valueName={t('v1b3.system.inboundOnceTitle')} showLabel />

              </div>
            </div>
          ) : null}

          {!inboundPage ? null : inboundPage.sources.length === 0 ? (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.system.inboundEmpty')}</p>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {(inboundPage?.sources ?? []).map((src) => {
                const address = (inboundPage?.reach?.public_url || window.location.origin).replace(/\/$/, '') + src.path;
                const deliveries = inboundPage?.recent_by_source?.[src.id] ?? inboundPage?.recent?.filter(fire => fire.source_id === src.id) ?? [];
                const allowedNames = src.project_ids.map((id) => agentNames.get(id) ?? `#${id.slice(-4).toLowerCase()}`);
                return (
                  <div key={src.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-xs">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Webhook className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                        <span className="font-medium text-[var(--fg-primary)]">{src.name}</span>
                        <V1Badge tone="neutral">{src.kind_label || src.kind}</V1Badge>
                        <V1Badge tone={src.enabled ? 'success' : 'ended'}>
                          {src.enabled ? t('set.inbound.badgeEnabled') : t('set.inbound.disableBtn')}
                        </V1Badge>
                      </div>
                      <span className="text-[11px] text-[var(--fg-secondary)]">
                        {t('v1b3.system.inboundAgentsLabel')} · {allowedNames.join(t('set.listSep'))}
                      </span>
                      <div className="flex min-w-0 items-center gap-1">
                        <details className="min-w-0">
                          <summary className="cursor-pointer">{t('w2b.system.connectionInfo')}</summary>
                          <code className="block break-all py-1">{address}</code>
                        </details>
                        <CopyButton value={address} valueName={t('w3b.system.deliveryUrl')} />
                      </div>
                      {src.rejected && <p>{formatTime(src.rejected.at)} · {src.rejected.text}</p>}
                      {src.problem && <p>{src.problem.text}</p>}
                      {deliveries.length ? <ul>{deliveries.map(fire => <li key={fire.id}>{formatTime(fire.created_at)} · {agentNames.get(fire.project_id)} · {fireLine(fire)}</li>)}</ul> : <span>{t('w3b.system.noDeliveries')}</span>}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <V1Button size="xs" onClick={() => {setEditingSource(src); setCreateInboundOpen(true);}}>{t('common.edit')}</V1Button>
                      <V1Button
                        size="xs"
                        variant="secondary"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleIssueKey(src)}
                      >
                        <KeyRound className="size-3" aria-hidden="true" />
                        <span>{src.keys.length > 0 ? t('v1b3.system.inboundRotateKeyBtn') : t('v1b3.system.inboundIssueKeyBtn')}</span>
                      </V1Button>
                      <V1Button
                        size="xs"
                        variant="ghost"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleToggleSource(src)}
                      >
                        {src.enabled ? t('set.inbound.disableBtn') : t('set.inbound.enableBtn')}
                      </V1Button>
                      <V1Button
                        size="icon"
                        variant="ghost"
                        className="size-6 text-[var(--fg-tertiary)] hover:text-[var(--state-failed)]"
                        aria-label={t('common.delete')}
                        onClick={() => setDeleteSource(src)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </V1Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

      {createInboundOpen && <CreateInboundDialog
        source={editingSource}
        open={createInboundOpen}
        agents={agents}
        kinds={inboundPage?.kinds ?? []}
        onClose={() => setCreateInboundOpen(false)}
        onCreated={async () => {
          await client.invalidateQueries({ queryKey: inboundQuery.queryKey });
        }}
      />}

      <V1ConfirmDialog
        open={Boolean(deleteSource)}
        title={t('v1b3.system.inboundDeleteTitle', { name: deleteSource?.name ?? '' })}
        description={t('v1b3.system.inboundDeleteDesc')}
        confirmLabel={t('v1b3.system.inboundDeleteConfirm')}
        destructive
        busy={busyKey?.startsWith('del:') ?? false}
        onConfirm={handleDeleteSource}
        onClose={() => setDeleteSource(null)}
      />

  </>;
}
