import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { GatewayCardDraft } from '@shared/provider-form.ts';
import { ACTION_CARD_TICKET_HEADER, type ActionCardRecord } from '@shared/config-parity.ts';
import { useI18n } from '@/lib/i18n';
import { api, ApiError } from '@/lib/api';
import { PAGE } from '@/lib/queries';
import { humanizeDisplayPath, V1Button } from '@/v1/primitives';
import { ConnectionFlow, NativeFlow } from './action-card-flow';
import { ActionCardShell, ActionStatusPill, SettledSummaryCard } from './action-card-shell';
import { useActionCardCopy } from './action-card-copy';
import { ACTION_CARD_RENDERERS } from './action-card-renderers';
import { Markdown } from './markdown';

export function useOneTimeSecret() {
  const [secret, setSecret] = useState('');
  useEffect(() => {
    const clear = () => setSecret('');
    window.addEventListener('pagehide', clear);
    return () => window.removeEventListener('pagehide', clear);
  }, []);
  return [secret, setSecret] as const;
}

export function OneTimeSecretReveal({secret, onClose}: {secret: string; onClose?: () => void}) {
  const {t} = useI18n();
  const copy = useActionCardCopy();
  const [result, setResult] = useState<'copied'|'copyFailed'|null>(null);
  return <section className="mt-2 grid min-w-0 gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
    <strong>{copy('secretTitle')}</strong><p>{copy('secretWarning')}</p>
    <code className="select-all wrap-anywhere">{secret}</code>
    <div className="flex flex-wrap gap-2"><V1Button onClick={async () => {
      try { await navigator.clipboard.writeText(secret); setResult('copied'); }
      catch { setResult('copyFailed'); }
    }}>{copy('copySecret')}</V1Button>
    {onClose && <V1Button onClick={onClose}>{t('common.close')}</V1Button>}
    </div>
    {result && <p role="status">{copy(result)}</p>}
  </section>;
}

type Verb = 'begin' | 'submit' | 'complete' | 'cancel';
type CardResponse = {gateway?: GatewayCardDraft; card: ActionCardRecord; ticket?: string; ticket_expires_at?: string; one_time_secret?: string};

export function SecureActionCard({card, readOnly = false, variant = 'card', onReveal, reveal}: {
  card: ActionCardRecord; variant?: 'card' | 'inspector'; readOnly?: boolean; onReveal?: (secret: string, card: ActionCardRecord) => void; reveal?: ReactNode;
}) {
  const copy = useActionCardCopy();
  const client = useQueryClient();
  const [started, setTicket] = useState<{id: string; value: string; expires: string; gateway?: GatewayCardDraft} | null>(null);
  const ticket = started?.id === card.id ? started : null;
  const [secret, setSecret] = useOneTimeSecret();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState('');
  const validation = useRef<HTMLParagraphElement>(null);
  const createsAccount = card.card_kind === 'account_create_api_key';
  useEffect(() => {
    if (error && createsAccount) validation.current?.focus();
  }, [error, createsAccount]);
  useEffect(() => {
    if (!ticket) return;
    const timer = window.setTimeout(() => { setTicket(null); setError(copy('ticketExpired')); }, Math.max(0, Date.parse(ticket.expires) - Date.now()));
    return () => clearTimeout(timer);
  }, [ticket, copy]);
  const active = card.status === 'open' || card.status === 'in_progress';
  const Renderer = ACTION_CARD_RENDERERS[card.card_kind];
  useEffect(() => {
    if (!active) setTicket(null);
    if (!active) return;
    const timer = window.setTimeout(() => void client.invalidateQueries({queryKey:[PAGE,'action-cards']}), Math.max(0, Date.parse(card.expires_at) - Date.now()));
    return () => clearTimeout(timer);
  }, [active, card.expires_at, client]);
  async function act(verb: Verb, payload: Record<string, unknown> = {}) {
    if (lock.current || readOnly) return;
    lock.current = true;
    setBusy(true); setError('');
    try {
      const response = await api<CardResponse>('/api/action-cards/' + encodeURIComponent(card.id) + '/' + verb, {
        method:'POST', cache:'no-store', headers:{'Content-Type':'application/json', ...(ticket ? {[ACTION_CARD_TICKET_HEADER]:ticket.value} : {})},
        body:JSON.stringify(payload),
      });
      setTicket(response.ticket && response.ticket_expires_at ? {id:card.id, value:response.ticket, expires:response.ticket_expires_at, gateway:response.gateway} : null);
      if (response.one_time_secret) {
        if (onReveal) onReveal(response.one_time_secret, response.card);
        else setSecret(response.one_time_secret);
      }
      client.setQueriesData<{cards: ActionCardRecord[]}>({queryKey:[PAGE,'action-cards']}, data =>
        data && {...data, cards:data.cards.map(row => row.id === card.id ? response.card : row)});
    } catch (refused) {
      const accountValidation = createsAccount && (verb === 'submit' || verb === 'begin') && refused instanceof ApiError && refused.status === 400;
      setError(accountValidation ? refused.message : copy(verb === 'complete' ? 'verifyFailed' : 'actionFailed'));
    }
    finally {
      void client.invalidateQueries({queryKey:[PAGE,'action-cards']});
      lock.current = false; setBusy(false);
    }
  }
  const title = humanizeDisplayPath(card.title);
  const statusPill = <ActionStatusPill tone={active ? 'waiting' : card.status === 'completed' ? 'success' : 'neutral'}>{copy(card.status)}</ActionStatusPill>;
  const receipt = <Markdown text={humanizeDisplayPath(card.receipt_summary ?? card.reason)}/>;
  if (!active && variant === 'card') return <div data-slot="secure-action-card" data-state={card.status}>
    <SettledSummaryCard className="chat-receipt" dataSlot="secure-card-receipt" dataState={card.status} title={title} statusPill={statusPill}>
      {receipt}
    </SettledSummaryCard>
    {reveal ?? (secret && <OneTimeSecretReveal secret={secret} onClose={() => setSecret('')}/>)}
  </div>;

  function actions(primary?: ReactNode) {
    return <footer className={variant === 'inspector' ? 'inbox-sticky-actions' : 'action-card-footer'}
      data-slot={variant === 'inspector' ? 'inspector-actions' : undefined}>
      {primary}
      <V1Button variant="ghost" disabled={busy} onClick={() => void act('cancel')}>{copy('cancel')}</V1Button>
    </footer>;
  }
  const flow = ticket && (Renderer === ConnectionFlow || Renderer === NativeFlow);
  return <ActionCardShell variant={variant} dataSlot="secure-action-card" dataState={card.status}
    emphasis={active ? 'active' : 'settled'} statusPill={statusPill}
    title={variant === 'inspector' ? <h2 className="text-base font-semibold">{title}</h2> : title}
    footer={active && !readOnly && !flow && actions(card.status === 'open' &&
      <V1Button variant="primary" disabled={busy} onClick={() => void act('begin')}>{copy('begin')}</V1Button>)}>
    {active ? <Markdown text={humanizeDisplayPath(card.reason)}/> : receipt}
    {active && !readOnly && ticket && <fieldset disabled={busy} data-account-card={createsAccount || undefined} className="grid min-w-0 gap-3"
      onChange={createsAccount && error ? () => setError('') : undefined}>
      <Renderer key={card.id} card={card} gateway={ticket.gateway} submit={body => void act('submit', body)} complete={body => void act('complete', body)} actions={actions}/>
    </fieldset>}
    {active && !readOnly && card.status === 'in_progress' && !ticket && <p>{copy('otherWindow')}</p>}
    {error && <p ref={validation} tabIndex={createsAccount ? -1 : undefined} role="alert" className="action-card-error">{error}</p>}
    {reveal ?? (secret && <OneTimeSecretReveal secret={secret} onClose={() => setSecret('')}/>)}
  </ActionCardShell>;
}
