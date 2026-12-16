import { useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import type { DispatchSlotName, TierDispatchSlots } from '@shared/dispatch-slots.ts';
import type { TierId } from '@shared/tiers.ts';
import { put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useInlineMutation } from '@/lib/inline-edit';
import { accountMembers, effectiveSlots, retainMemberSlots, slotOf, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { accountsQuery } from '@/lib/queries';
import type { AccountsAndMachines } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';

export const SEARCH_THRESHOLD = 5;
const positions = ['p1', 'p2', 'off'] as const;

export function writableSlots(accounts: ResolvedLogicalAccount[], page: AccountsAndMachines, tier: TierId, changed: ReadonlySet<string>) {
  const groups = effectiveSlots(accounts, page, tier);
  const represented = new Set(accounts.flatMap(account => [account.slotKey, ...account.scrubSlotKeys]));
  // Hidden or temporarily absent registrations retain their explicit policy.
  for (const position of positions) {
    groups[position].push(...(page.dispatch_slots?.[tier]?.[position] ?? []).filter(key => !represented.has(key)));
  }
  return retainMemberSlots(accounts, page.dispatch_slots?.[tier], groups, changed);
}

export function moveSlot(groups: TierDispatchSlots, key: string, next: DispatchSlotName) {
  for (const position of positions) groups[position] = groups[position].filter(item => item !== key);
  groups[next].push(key);
  return groups;
}

type PolicyProps = { account: ResolvedLogicalAccount; accounts: ResolvedLogicalAccount[]; page: AccountsAndMachines };

export function InlineSlot({ account, accounts, page, tier }: PolicyProps & { tier: TierId }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const groupName = useId();
  const groups = writableSlots(accounts, page, tier, new Set([account.slotKey]));
  const edit = useInlineMutation({
    queryKey: accountsQuery.queryKey, value: page,
    save: async next => {
      await put('/api/dispatch/slots', { ...next.dispatch_slots![tier], tier, config_version: next.dispatch_config_version });
      const refreshed = await accountsQuery.queryFn({ client });
      const key = account.slotKey;
      const position = slotOf(next.dispatch_slots![tier]!, key);
      const saved = refreshed.logical_accounts?.find(row => row.member_login_ids.includes(account.memberLoginIds[0]!));
      if (!refreshed.dispatch_slots?.[tier]?.[position].includes(key) || (saved?.global_slots?.[tier] ?? position) !== position) {
        throw new Error(t('w3b.compute.readback'));
      }
      return refreshed;
    },
  });
  const selected = (!edit.pending && account.summary?.global_slots?.[tier]) || slotOf(effectiveSlots(accounts, edit.value, tier), account.slotKey);
  return <div data-dirty={edit.pending}>
    <div role="radiogroup" aria-label={account.name + ' · ' + t(tier === 'standard' ? 'v1.dispatch.tierStandard' : 'v1.dispatch.tierLight')} className="compute-position">
      {positions.map(position => <label key={position} title={t(position === 'off' ? 'v1.dispatch.slotOff' : 'w3b.compute.' + position)}>
        <input type="radio" role="radio" name={groupName} aria-label={position} checked={selected === position}
          disabled={edit.pending} onChange={() => edit.commit({ ...page,
            dispatch_slots: { ...page.dispatch_slots, [tier]: moveSlot(groups, account.slotKey, position) } })} />
        <span>{position === 'off' ? t('v1.dispatch.slotOff') : position.toUpperCase()}</span>
      </label>)}
    </div>
    {edit.error && <p role="alert" className="text-xs text-destructive">{edit.error}</p>}
  </div>;
}

export function InlineCap({ member, page }: { member: ReturnType<typeof accountMembers>[number]; page: AccountsAndMachines }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const nextCapRef = useRef<number | null>(member.cap ?? null);
  const displayName = humanizeDisplayPath(member.name);
  const edit = useInlineMutation({
    queryKey: accountsQuery.queryKey, value: page,
    save: async () => {
      const cap = nextCapRef.current;
      const reply = await put<{ login_id: string; max_runs: number | null }>('/api/logins/' + encodeURIComponent(member.id) + '/max-runs', { max_runs: cap });
      if (reply.login_id !== member.id || reply.max_runs !== cap) throw new Error(t('w3b.compute.readback'));
      return accountsQuery.queryFn({ client });
    },
  });
  const currentCap = draft !== null ? (draft === '' ? null : Number(draft)) : (member.cap ?? null);

  function commitCap(cap: number | null) {
    nextCapRef.current = cap;
    edit.commit(page, { onSettled: () => setDraft(null) });
  }

  function stepCap(delta: -1 | 1) {
    if (edit.pending) return;
    let next: number | null;
    if (delta === 1) {
      next = currentCap === null || !Number.isFinite(currentCap) ? 1 : Math.min(64, currentCap + 1);
    } else {
      if (currentCap === null || !Number.isFinite(currentCap) || currentCap <= 1) next = null;
      else next = currentCap - 1;
    }
    if (next === (member.cap ?? null)) {
      setDraft(null);
      return;
    }
    setDraft(next === null ? '' : String(next));
    commitCap(next);
  }

  return <div data-dirty={edit.pending} className="inline-flex flex-col items-end">
    <div className="compute-cap-stepper">
      <button
        type="button"
        className="compute-cap-step"
        disabled={edit.pending || currentCap === null}
        aria-label={t('v1b3.compute.capDecrease', { name: displayName })}
        onClick={() => stepCap(-1)}
      >
        −
      </button>
      <input
        className="compute-cap"
        type="number"
        min={1}
        max={64}
        step={1}
        placeholder="∞"
        aria-label={t('w3b.compute.cap') + ' · ' + displayName}
        value={draft ?? member.cap ?? ''}
        disabled={edit.pending}
        onChange={e => setDraft(e.target.value)}
        onBlur={e => {
          if (draft !== null && draft !== String(member.cap ?? '') && e.currentTarget.checkValidity()) {
            commitCap(draft ? Number(draft) : null);
          } else if (e.currentTarget.validity.valid) setDraft(null);
          else e.currentTarget.reportValidity();
        }}
        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      />
      <button
        type="button"
        className="compute-cap-step"
        disabled={edit.pending || (currentCap !== null && currentCap >= 64)}
        aria-label={t('v1b3.compute.capIncrease', { name: displayName })}
        onClick={() => stepCap(1)}
      >
        +
      </button>
    </div>
    {edit.error && <p role="alert" className="mt-1 text-xs text-destructive">{edit.error}</p>}
  </div>;
}
