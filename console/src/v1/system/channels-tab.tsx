// Inbound & Channels tab inside Global System (`#/v1/system/channels`):
// - Link disconnect status (`已断开 · 上次收到〈时间〉`, appending next attempt ONLY when explicit backoff exists)
// - Inbound Webhooks (signing secret displayed ONCE on issuance, never re-shown after dismiss)
// - WeCom / WeChat capability matrix, WeCom secret/reconnect, WeChat QR/status, and Bound Group Chats (Agent wording)
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Copy,
  KeyRound,
  MessageSquare,
  Plus,
  Radio,
  RefreshCw,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { formatTime } from '@shared/time.ts';
import type { InboundKind } from '@shared/triggers.ts';
import { api, del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useLiveState } from '@/lib/live-context';
import { invalidateDomains } from '@/lib/query-bus';
import { imGroupsQuery, inboundQuery, PAGE, projectsQuery, settingsQuery, stateQuery } from '@/lib/queries';
import type { ImGroupBinding, InboundSource, IssuedInboundKey } from '@/lib/types';
import {
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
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

interface WeixinStatusPayload {
  state: string;
  account?: string | null;
  qr?: string | null;
  error?: string | null;
}

function CreateInboundDialog({
  open,
  agents,
  kinds,
  onClose,
  onCreated,
}: {
  open: boolean;
  agents: readonly { id: string; name: string }[];
  kinds: readonly { kind: InboundKind; label: string }[];
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<InboundKind>(kinds[0]?.kind ?? 'tycho-v1');
  const [selectedAgents, setSelectedAgents] = useState<string[]>(() => (agents[0] ? [agents[0].id] : []));
  const [note, setNote] = useState('');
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
      await post('/api/inbound', {
        name: name.trim(),
        kind,
        project_ids: kind === 'standard-webhooks' ? selectedAgents.slice(0, 1) : selectedAgents,
        note: note.trim(),
      });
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
          {t('v1b3.system.inboundNewBtn')}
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
            onChange={(e) => setKind(e.target.value as InboundKind)}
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
                  type="checkbox"
                  checked={selectedAgents.includes(a.id)}
                  onChange={() => toggleAgent(a.id)}
                  className="accent-[var(--cta-bg)]"
                />
                <span>{a.name}</span>
              </label>
            ))}
          </div>
        </div>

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
            {busy ? t('common.saving') : t('common.save')}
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
  const { data: imGroupsPage } = useQuery({ ...imGroupsQuery, retry: false });
  const { data: settingsPage } = useQuery({ ...settingsQuery, retry: false });
  const { data: projects = [] } = useQuery(projectsQuery);
  const weixinQuery = useQuery({
    queryKey: [PAGE, 'v1-weixin'],
    queryFn: ({ signal }) => api<WeixinStatusPayload>('/api/weixin', { signal }),
    retry: false,
  });

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<{ sourceName: string; secret: string } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [createInboundOpen, setCreateInboundOpen] = useState(false);
  const [deleteSource, setDeleteSource] = useState<InboundSource | null>(null);
  const [unbindGroup, setUnbindGroup] = useState<ImGroupBinding | null>(null);

  // WeCom inline quick config
  const [wecomSecret, setWecomSecret] = useState('');
  const [bindChatId, setBindChatId] = useState('');
  const [bindChatName, setBindChatName] = useState('');
  const [bindAgentId, setBindAgentId] = useState('');

  // Clear one-time secret on unmount so it never leaks across views.
  useEffect(() => () => setIssuedSecret(null), []);

  const agents = projects.map((p) => ({ id: p.id, name: p.name }));
  const agentNames = new Map(agents.map((a) => [a.id, a.name]));
  const settingsMap = new Map((settingsPage?.settings ?? []).map((s) => [s.key, s.value]));

  async function handleIssueKey(source: InboundSource): Promise<void> {
    if (busyKey) return;
    setBusyKey(`key:${source.id}`);
    setError(null);
    try {
      const issued = await post<IssuedInboundKey>(`/api/inbound/${encodeURIComponent(source.id)}/key`, {});
      setIssuedSecret({ sourceName: source.name, secret: issued.secret });
      setCopiedSecret(false);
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
    if (!wecomSecret.trim() || busyKey) return;
    setBusyKey('wecom:secret');
    setError(null);
    try {
      await put('/api/wecom/secret', { value: wecomSecret.trim() });
      setWecomSecret('');
      await invalidateDomains(client, ['settings', 'state']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleReconnectWecom(): Promise<void> {
    if (busyKey) return;
    setBusyKey('wecom:reconnect');
    setError(null);
    try {
      await post('/api/wecom/reconnect', {});
      await invalidateDomains(client, ['state']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleBindGroup(): Promise<void> {
    const targetAgent = bindAgentId || agents[0]?.id || '';
    if (!bindChatId.trim() || !targetAgent || busyKey) return;
    setBusyKey('group:bind');
    setError(null);
    try {
      await post('/api/im/groups', {
        channel: 'wecom',
        chat_id: bindChatId.trim(),
        chat_name: bindChatName.trim() || bindChatId.trim(),
        project_id: targetAgent,
      });
      setBindChatId('');
      setBindChatName('');
      await client.invalidateQueries({ queryKey: imGroupsQuery.queryKey });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUnbindGroup(): Promise<void> {
    if (!unbindGroup || busyKey) return;
    setBusyKey(`group:del:${unbindGroup.id}`);
    setError(null);
    try {
      await del(`/api/im/groups/${encodeURIComponent(unbindGroup.id)}`);
      setUnbindGroup(null);
      await client.invalidateQueries({ queryKey: imGroupsQuery.queryKey });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  const wecomState = service?.channels?.wecom;
  const gatewayState = service?.gateway;
  const weixinState = weixinQuery.data?.state ?? service?.channels?.weixin?.state ?? 'disconnected';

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
      <div className="mx-auto flex w-full max-w-[860px] flex-col divide-y divide-[var(--border-subtle)] px-6 py-7">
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
            <V1Button size="sm" variant="primary" onClick={() => setCreateInboundOpen(true)}>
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
                <V1Button
                  size="xs"
                  variant="primary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(issuedSecret.secret).catch(() => undefined);
                    setCopiedSecret(true);
                  }}
                >
                  {copiedSecret ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                  <span>{copiedSecret ? t('common.copied') : t('common.copy')}</span>
                </V1Button>
              </div>
            </div>
          ) : null}

          {(inboundPage?.sources ?? []).length === 0 ? (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.system.inboundEmpty')}</p>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {(inboundPage?.sources ?? []).map((src) => {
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
                        {t('v1b3.system.inboundAgentsLabel')}: {allowedNames.join(', ')}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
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
        <section data-slot="v1-system-im" className="flex flex-col gap-5 pt-6">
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
                    <V1Button size="xs" variant="ghost" disabled={Boolean(busyKey)} onClick={() => void handleReconnectWecom()}>
                      <RefreshCw className="size-3" aria-hidden="true" />
                      <span>{t('set.im.reconnectBtn')}</span>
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
                      type="checkbox"
                      checked={Boolean(settingsMap.get(cap.key))}
                      disabled={Boolean(busyKey)}
                      onChange={(event) => void toggleSetting(cap.key, event.target.checked)}
                      className="accent-[var(--cta-bg)]"
                    />
                  </label>
                ))}
                {ch.id === 'wecom' ? (
                  <div className="mt-1 flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
                    <input
                      type="password"
                      value={wecomSecret}
                      onChange={(e) => setWecomSecret(e.target.value)}
                      placeholder={t('set.wecom.secretPlaceholder')}
                      aria-label="WeCom Secret"
                      autoComplete="new-password"
                      className="h-7 min-w-0 flex-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                    />
                    <V1Button size="xs" variant="secondary" disabled={!wecomSecret.trim() || Boolean(busyKey)} onClick={() => void handleSaveWecomSecret()}>
                      {t('common.save')}
                    </V1Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>

          {/* Bound group chats */}
          <div className="flex flex-col gap-3">
            <V1SectionLabel>{t('v1b3.system.imGroupsTitle')}</V1SectionLabel>
            {(imGroupsPage?.bindings ?? []).length === 0 ? (
              <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.system.imGroupsEmpty')}</p>
            ) : (
              <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                {(imGroupsPage?.bindings ?? []).map((binding) => (
                  <div key={binding.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <MessageSquare className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                      <span className="font-medium text-[var(--fg-primary)]">{binding.chat_name}</span>
                      <V1Badge tone="neutral">{binding.channel}</V1Badge>
                      <span className="text-[var(--fg-secondary)]">
                        → {agentNames.get(binding.project_id) ?? binding.project_name}
                      </span>
                    </div>
                    <V1Button size="xs" variant="ghost" onClick={() => setUnbindGroup(binding)}>
                      {t('set.im.unbindBtn')}
                    </V1Button>
                  </div>
                ))}
              </div>
            )}

            {/* Quick bind form */}
            <div className="grid grid-cols-1 gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 sm:grid-cols-[1fr_1fr_160px_auto]">
              <input
                type="text"
                value={bindChatId}
                onChange={(e) => setBindChatId(e.target.value)}
                placeholder={t('set.im.fieldChatIdPlaceholder')}
                aria-label={t('set.im.fieldChatId')}
                autoComplete="off"
                className="h-7 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
              />
              <input
                type="text"
                value={bindChatName}
                onChange={(e) => setBindChatName(e.target.value)}
                placeholder={t('set.im.fieldChatNamePlaceholder')}
                aria-label={t('set.im.fieldChatName')}
                autoComplete="off"
                className="h-7 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
              />
              <select
                aria-label={t('v1b3.inbox.unassignedSelectLabel')}
                value={bindAgentId || agents[0]?.id || ''}
                onChange={(e) => setBindAgentId(e.target.value)}
                className="h-7 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
              <V1Button
                size="xs"
                variant="primary"
                disabled={!bindChatId.trim() || agents.length === 0 || Boolean(busyKey)}
                onClick={() => void handleBindGroup()}
              >
                {t('v1b3.system.imBindGroupBtn')}
              </V1Button>
            </div>
          </div>
        </section>
      </div>

      <CreateInboundDialog
        open={createInboundOpen}
        agents={agents}
        kinds={inboundPage?.kinds ?? []}
        onClose={() => setCreateInboundOpen(false)}
        onCreated={async () => {
          await client.invalidateQueries({ queryKey: inboundQuery.queryKey });
        }}
      />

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

      <V1ConfirmDialog
        open={Boolean(unbindGroup)}
        title={t('v1b3.system.imUnbindTitle', { name: unbindGroup?.chat_name ?? '' })}
        description={t('v1b3.system.imUnbindDesc')}
        confirmLabel={t('v1b3.system.imUnbindConfirm')}
        destructive
        busy={busyKey?.startsWith('group:del:') ?? false}
        onConfirm={handleUnbindGroup}
        onClose={() => setUnbindGroup(null)}
      />
    </div>
  );
}
