// Inbound & Channels tab inside Global System (`#/v1/system/channels`):
// - Link disconnect status (`已断开 · 上次收到〈时间〉`, appending next attempt ONLY when explicit backoff exists)
// - Inbound Webhooks (signing secret displayed ONCE on issuance, never re-shown after dismiss)
// - WeCom / WeChat capability matrix, WeCom secret/reconnect, WeChat QR/status, and Bound Group Chats (Agent wording)
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  KeyRound,

  Plus,
  Radio,
  RefreshCw,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { CopyButton } from '@/components/bits';
import { GroupBindings } from './group-bindings';
import { GitHubSetup } from '@/components/github-setup';
import { WeixinSetup } from '@/components/weixin-setup';
import { SettingEditor } from './setting-editor';
import { fireLine } from '@/lib/triggers';
import { formatTime } from '@shared/time.ts';
import type { InboundKind } from '@shared/triggers.ts';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useLiveState } from '@/lib/live-context';
import { invalidateDomains } from '@/lib/query-bus';
import { inboundQuery, settingsQuery, stateQuery } from '@/lib/queries';
import type { InboundSource, IssuedInboundKey, WecomState } from '@/lib/types';
import {
  V1Badge,
  V1Button,
  V1ConfirmDialog,

} from '../primitives.tsx';

export function formatLinkDisconnectStatus(
  connected: boolean,
  lastReceivedAt: string | null | undefined,
  nextRetryAt: string | null | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (connected) return t('v1b3.system.linkConnected');
  const base = lastReceivedAt
    ? t('v1b3.system.linkDisconnected', { at: formatTime(lastReceivedAt) })
    : t('v1b3.system.linkDisconnectedNever');
  // Append next attempt strictly when an explicit backoff timestamp is provided.
  return nextRetryAt
    ? `${base}${t('v1b3.system.linkNextRetry', { at: formatTime(nextRetryAt) })}`
    : base;
}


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

export function SystemChannelsTab() {
  const { t } = useI18n();
  const client = useQueryClient();
  const liveState = useLiveState();

  const { data: service } = useQuery(stateQuery);
  const { data: inboundPage } = useQuery({ ...inboundQuery, retry: false });
  const { data: settingsPage } = useQuery({ ...settingsQuery, retry: false });
  const [params] = useSearchParams();
  const marked = params.get('setting');
  useEffect(() => {
    if (!marked || !settingsPage) return;
    const control = document.getElementById('setting-' + marked);
    control?.focus();
    control?.scrollIntoView?.({block:'center'});
  }, [marked, settingsPage]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<{ sourceName: string; secret: string } | null>(null);

  const [createInboundOpen, setCreateInboundOpen] = useState(false);
  const [deleteSource, setDeleteSource] = useState<InboundSource | null>(null);
  const [editingSource, setEditingSource] = useState<InboundSource | null>(null);

  // WeCom inline quick config
  const [wecomSecret, setWecomSecret] = useState('');
  const [wecomDraft, setWecomDraft] = useState<Record<string,string>>({});
  const [handshake, setHandshake] = useState<string | null>(null);


  const agents = inboundPage?.projects ?? [];
  const agentNames = new Map(agents.map((a) => [a.id, a.name]));
  const settingsMap = new Map((settingsPage?.settings ?? []).map((s) => [s.key, s.value]));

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

  async function toggleSetting(key: string, nextValue: boolean): Promise<void> {
    if (busyKey) return;
    setBusyKey(`set:${key}`);
    setError(null);
    try {
      await put(`/api/settings/${encodeURIComponent(key)}`, { value: nextValue });
      await invalidateDomains(client, ['settings', 'state']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveWecomSecret(): Promise<void> {
    if (busyKey) return;
    setBusyKey('wecom:secret');
    setError(null);
    try {
      if (wecomSecret.trim()) {
        await put('/api/wecom/secret', { secret: wecomSecret.trim() });
        setWecomSecret('');
      }
      for (const key of ['wecom.owner', 'wecom.botId']) {
        const value = wecomDraft[key]?.trim();
        if (value === undefined) continue;
        if (value !== settingsMap.get(key)) await put(`/api/settings/${key}`, {value});
        setWecomDraft(current => {
          const next = {...current};
          delete next[key];
          return next;
        });
      }
    } catch (err) {
      setError(messageOf(err));
    } finally {
      await invalidateDomains(client, ['settings', 'state']);
      setBusyKey(null);
    }
  }

  async function handleReconnectWecom(): Promise<void> {
    if (busyKey) return;
    setBusyKey('wecom:reconnect');
    setError(null);
    try {
      const result = await post<{ wecom: WecomState }>('/api/wecom/reconnect', {});
      setHandshake(result.wecom.connected ? t('v1b3.system.linkConnected') : result.wecom.error || t('w3b.system.handshakePending'));
      await invalidateDomains(client, ['state']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  const wecomState = service?.channels?.wecom;
  const gatewayState = service?.gateway;
  const weixinState = service?.channels?.weixin?.state ?? 'disconnected';

  const linkRows = [
    {
      id: 'stream',
      label: t('v1b3.system.linkEventStream'),
      connected: liveState.connected,
      lastAt: liveState.lastUpdate ? new Date(liveState.lastUpdate).toISOString() : null,
      nextRetryAt: null as string | null,
    },
    {
      id: 'wecom',
      label: t('v1b3.system.linkWecom'),
      connected: Boolean(wecomState?.connected),
      lastAt: null as string | null,
      nextRetryAt: null as string | null,
    },
    {
      id: 'weixin',
      label: t('v1b3.system.linkWeixin'),
      connected: weixinState === 'connected',
      lastAt: null as string | null,
      nextRetryAt: null as string | null,
    },
    ...(gatewayState && gatewayState.state !== 'off' ? [{
      id: 'gateway',
      label: t('v1b3.system.linkGateway'),
      connected: gatewayState.state === 'connected',
      lastAt: gatewayState.since,
      nextRetryAt: null as string | null,
    }] : []),
  ];

  return (
    <div data-slot="v1-system-channels" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full flex-col gap-6 px-4 py-6 wide:grid wide:grid-cols-2 wide:items-start wide:gap-8 wide:px-8">
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}

        {/* Section 1: Connectivity & Disconnect Status */}
        <section data-slot="v1-system-links" className="flex flex-col gap-3 pb-6">
          <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.linkStatusTitle')}</h2>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {linkRows.map((row) => (
              <div
                key={row.id}
                data-link-id={row.id}
                className="flex items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs"
              >
                <span className="inline-flex items-center gap-2 font-medium text-[var(--fg-primary)]">
                  <Radio className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                  <span>{row.label}</span>
                </span>
                <V1Badge tone={row.connected ? 'success' : 'waiting'}>
                  {formatLinkDisconnectStatus(row.connected, row.lastAt, row.nextRetryAt, t)}
                </V1Badge>
              </div>
            ))}
          </div>
        </section>

        {/* Section 2: Inbound Webhooks (one-time secret display!) */}
        <section data-slot="v1-system-inbound" className="flex flex-col gap-4 py-6">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex flex-col gap-1">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.inboundTitle')}</h2>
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

          {(inboundPage?.sources ?? []).length === 0 ? (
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

        {/* Section 3: WeCom / WeChat & Bound Group Chats */}
        <section data-slot="v1-system-im" className="grid min-w-0 gap-5 wide:col-span-2">
          <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.imTitle')}</h2>

          {/* Channel capabilities matrix */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {([
              { id: 'wecom' as const, title: t('v1b3.system.imWecomTitle') },
              { id: 'weixin' as const, title: t('v1b3.system.imWeixinTitle') },
            ]).map((ch) => (
              <div key={ch.id} className="flex flex-col gap-2.5 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--fg-primary)]">{ch.title}</span>
                  {ch.id === 'wecom' ? (
                    <V1Button size="xs" variant="ghost" disabled={Boolean(busyKey) || Boolean(wecomSecret) || Object.keys(wecomDraft).length > 0} onClick={() => void handleReconnectWecom()}>
                      <RefreshCw className="size-3" aria-hidden="true" />
                      <span>{t('w3b.system.testHandshake')}</span>
                    </V1Button>
                  ) : null}
                </div>
                {([
                  { key: `im.${ch.id}.chat`, label: t('v1b3.system.imCapChat') },
                  { key: `im.${ch.id}.notify`, label: t('v1b3.system.imCapNotify') },
                  { key: `im.${ch.id}.approveLogin`, label: t('v1b3.system.imCapLogin') },
                ]).map((cap) => (
                  <label key={cap.key} className="flex cursor-pointer items-center justify-between gap-2 py-0.5 text-[var(--fg-secondary)]">
                    <span>{cap.label}</span>
                    <input
                      type="checkbox" id={'setting-' + cap.key}
                      checked={Boolean(settingsMap.get(cap.key))}
                      disabled={Boolean(busyKey)}
                      onChange={(event) => void toggleSetting(cap.key, event.target.checked)}
                      className="accent-[var(--cta-bg)]"
                    />
                  </label>
                ))}
                {ch.id === 'wecom' ? (
                  <div className="mt-1 grid gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                    {['wecom.botId', 'wecom.owner'].map(key => <label className="grid gap-1" key={key}>{settingsPage?.settings.find(s => s.key === key)?.title ?? key}
                      <input id={'setting-' + key} disabled={Boolean(busyKey)} className="rounded border bg-background p-2" value={wecomDraft[key] ?? String(settingsMap.get(key) ?? '')}
                        onChange={e => setWecomDraft({...wecomDraft, [key]:e.target.value})} /></label>)}
                    <input
                      type="password"
                      disabled={Boolean(busyKey)}
                      value={wecomSecret}
                      onChange={(e) => setWecomSecret(e.target.value)}
                      placeholder={t('set.wecom.secretPlaceholder')}
                      aria-label="WeCom Secret"
                      autoComplete="new-password"
                      className="h-7 min-w-0 flex-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                    />
                    <V1Button size="xs" variant="secondary" disabled={(!wecomSecret.trim() && !Object.keys(wecomDraft).length) || Boolean(busyKey)} onClick={() => void handleSaveWecomSecret()}>
                      {t('common.save')}
                    </V1Button>
                    {handshake && <p role="status">{wecomState?.connected ? t('v1b3.system.linkConnected') : wecomState?.error || handshake}</p>}
                  </div>
                ) : <WeixinSetup />}
              </div>
            ))}
          </div>

          <div className="grid gap-6 wide:grid-cols-2">
            <GitHubSetup />
            <section className="min-w-0 space-y-3">
              <h2 className="font-semibold">{t('w3b.system.remote')}</h2>
              {(settingsPage?.settings ?? []).filter(item => item.key.startsWith('gateway.') || ['http.publicUrl','http.reverseProxyPort'].includes(item.key)).map(item => <SettingEditor key={item.key} setting={item} />)}
            </section>
          </div>
          <GroupBindings />
        </section>
      </div>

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

    </div>
  );
}
