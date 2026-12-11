import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ACTION_CARD_TICKET_HEADER, type ActionCardRecord } from '@shared/config-parity.ts';
import { api } from '@/lib/api';
import { PAGE } from '@/lib/queries';
import { humanizeDisplayPath, V1Button } from '@/v1/primitives';
import { ActionCardShell, ActionStatusPill } from './action-card-shell';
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

export function OneTimeSecretReveal({secret}: {secret: string}) {
  const copy = useActionCardCopy();
  const [result, setResult] = useState<'copied'|'copyFailed'|null>(null);
  return <section className="grid min-w-0 gap-2 rounded-md bg-[var(--surface-subtle)] p-3">
    <strong>{copy('secretTitle')}</strong><p>{copy('secretWarning')}</p>
    <code className="select-all wrap-anywhere">{secret}</code>
    <V1Button onClick={async () => {
      try { await navigator.clipboard.writeText(secret); setResult('copied'); }
      catch { setResult('copyFailed'); }
    }}>{copy('copySecret')}</V1Button>
    {result && <p role="status">{copy(result)}</p>}
  </section>;
}

const flowKinds = new Set(['oauth_login_claude', 'oauth_login_codex', 'machine_executor_sign_in', 'weixin_auth', 'github_auth']);
type Verb = 'begin' | 'submit' | 'complete' | 'cancel';
type CardResponse = {card: ActionCardRecord; ticket?: string; ticket_expires_at?: string; one_time_secret?: string};

export function SecureActionCard({card, readOnly = false, onReveal}: {
  card: ActionCardRecord; readOnly?: boolean; onReveal?: (secret: string) => void;
}) {
  const copy = useActionCardCopy();
  const client = useQueryClient();
  const [ticket, setTicket] = useState<{value: string; expires: string} | null>(null);
  const [secret, setSecret] = useOneTimeSecret();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!ticket) return;
    const timer = window.setTimeout(() => { setTicket(null); setError(copy('ticketExpired')); }, Math.max(0, Date.parse(ticket.expires) - Date.now()));
    return () => clearTimeout(timer);
  }, [ticket, copy]);
  const active = card.status === 'open' || card.status === 'in_progress';
  const Renderer = ACTION_CARD_RENDERERS[card.card_kind];
  const flow = flowKinds.has(card.card_kind);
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
      setTicket(response.ticket && response.ticket_expires_at ? {value:response.ticket, expires:response.ticket_expires_at} : null);
      if (response.one_time_secret) (onReveal ?? setSecret)(response.one_time_secret);
      client.setQueriesData<{cards: ActionCardRecord[]}>({queryKey:[PAGE,'action-cards']}, data =>
        data && {...data, cards:data.cards.map(row => row.id === card.id ? response.card : row)});
    } catch { setError(copy('actionFailed')); }
    finally {
      void client.invalidateQueries({queryKey:[PAGE,'action-cards']});
      lock.current = false; setBusy(false);
    }
  }
  return <ActionCardShell dataSlot="secure-action-card" dataState={card.status} emphasis={active ? 'active' : 'settled'}
    statusPill={<ActionStatusPill tone={active ? 'waiting' : card.status === 'completed' ? 'success' : 'neutral'}>{copy(card.status)}</ActionStatusPill>}
    title={humanizeDisplayPath(card.title)}>
    <Markdown text={humanizeDisplayPath(active ? card.reason : card.receipt_summary ?? card.reason)}/>
    {active && !readOnly && <fieldset disabled={busy} className="grid min-w-0 gap-3">
      {card.status === 'open' && (Renderer || flow) && <V1Button onClick={() => void act('begin')}>{copy('begin')}</V1Button>}
      {Renderer && ticket && <Renderer card={card} submit={body => void act('submit', body)}/>}
      {flow && ticket && <form className="secure-card-form grid gap-2" onSubmit={e => {
        e.preventDefault(); void act('complete', Object.fromEntries(new FormData(e.currentTarget)));
      }}>
        {card.card_kind !== 'github_auth' && card.card_kind !== 'weixin_auth' && <label>{copy('flowId')}<input name="flow_session_id" required autoComplete="off"/></label>}
        <button type="submit">{copy('verifyComplete')}</button>
      </form>}
      {!Renderer && !flow && <p>{copy('unsupported')}</p>}
      {card.status === 'in_progress' && !ticket && <p>{copy('otherWindow')}</p>}
      <V1Button variant="ghost" onClick={() => void act('cancel')}>{copy('cancel')}</V1Button>
    </fieldset>}
    {error && <p role="alert">{error}</p>}
    {secret && <OneTimeSecretReveal secret={secret}/>}
  </ActionCardShell>;
}
