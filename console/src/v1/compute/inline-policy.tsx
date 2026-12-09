import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { DispatchSlotName, TierDispatchSlots } from '@shared/dispatch-slots.ts';
import type { TierId } from '@shared/tiers.ts';
import { put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useInlineMutation } from '@/lib/inline-edit';
import { accountMembers, effectiveSlots, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { accountsQuery } from '@/lib/queries';
import type { AccountsAndMachines } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';

export const SEARCH_THRESHOLD = 5;
const positions = ['p1', 'p2', 'off'] as const;

export function slotOf(groups: TierDispatchSlots, key: string): DispatchSlotName {
  return groups.off.includes(key) ? 'off' : groups.p1.includes(key) ? 'p1' : 'p2';
}

export function writableSlots(accounts: ResolvedLogicalAccount[], page: AccountsAndMachines, tier: TierId) {
  const groups = effectiveSlots(accounts, page, tier);
  const represented = new Set(accounts.flatMap(account => [account.slotKey, ...account.scrubSlotKeys]));
  // Hidden or temporarily absent registrations retain their explicit policy.
  for (const position of positions) {
    groups[position].push(...(page.dispatch_slots?.[tier]?.[position] ?? []).filter(key => !represented.has(key)));
  }
  return groups;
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
  const groups = writableSlots(accounts, page, tier);
  const edit = useInlineMutation({
    queryKey: accountsQuery.queryKey, value: page,
    save: async next => {
      await put('/api/dispatch/slots', { ...next.dispatch_slots![tier], tier, config_version: next.dispatch_config_version });
      return accountsQuery.queryFn({ client });
    },
  });
  const selected = slotOf(effectiveSlots(accounts, edit.value, tier), account.slotKey);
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

export function MemberLimits({ account, page }: Pick<PolicyProps, 'account' | 'page'>) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const members = accountMembers(account);
  if (members.length === 1) return <InlineCap member={members[0]!} page={page} />;
  return <details onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary className="cursor-pointer">{t('w3b.compute.members')} · {members.length}</summary>
    {expanded && members.map(member => <label key={member.id} className="grid gap-1 py-1">
      {humanizeDisplayPath(member.name)}<InlineCap member={member} page={page} />
    </label>)}
  </details>;
}

export function InlineCap({ member, page }: { member: ReturnType<typeof accountMembers>[number]; page: AccountsAndMachines }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const edit = useInlineMutation({
    queryKey: accountsQuery.queryKey, value: page,
    save: async () => {
      const cap = draft ? Number(draft) : null;
      const reply = await put<{ login_id: string; max_runs: number | null }>('/api/logins/' + encodeURIComponent(member.id) + '/max-runs', { max_runs: cap });
      if (reply.login_id !== member.id || reply.max_runs !== cap) throw new Error(t('w3b.compute.readback'));
      return accountsQuery.queryFn({ client });
    },
  });
  return <div data-dirty={edit.pending}>
    <input className="compute-cap" type="number" min={1} max={64} step={1} placeholder="∞" aria-label={t('w3b.compute.cap') + ' · ' + humanizeDisplayPath(member.name)}
      value={draft ?? member.cap ?? ''} disabled={edit.pending} onChange={e => setDraft(e.target.value)}
      onBlur={e => {
        if (draft !== null && draft !== String(member.cap ?? '') && e.currentTarget.checkValidity()) {
          edit.commit(page, { onSettled: () => setDraft(null) });
        } else if (e.currentTarget.validity.valid) setDraft(null);
        else e.currentTarget.reportValidity();
      }}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
    {edit.error && <p role="alert" className="text-xs text-destructive">{edit.error}</p>}
  </div>;
}
