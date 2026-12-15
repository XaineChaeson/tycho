// An allowance belongs to the exact login, even if the group's online representative changes.
import { useI18n } from '@/lib/i18n';
import { accountMembers, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { useComputeCopy } from '../compute/copy';
import { humanizeDisplayPath } from '../primitives';

export function MemberSelection({ accounts, selected, disabled, onChange }: {
  accounts: readonly ResolvedLogicalAccount[];
  selected: readonly string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  const { t } = useI18n();
  const copy = useComputeCopy();
  return <div className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
    {accounts.map(account => {
      const members = accountMembers(account);
      const count = members.filter(m => selected.includes(m.id)).length;
      return <details key={account.key} className="py-2 text-xs leading-[1.4]">
        <summary className="cursor-pointer wrap-anywhere [@media(pointer:coarse)]:min-h-10">
          <span>{humanizeDisplayPath(account.name)}</span>
          <span className="ml-2 tabular-nums text-[var(--fg-secondary)]">
            {count}/{members.length}
            {!account.identityVerified && <> · {copy(account.identityMixed ? 'compute.workspace.mixed' : 'compute.workspace.pending')}</>}
          </span>
        </summary>
        <fieldset className="mt-2 flex flex-wrap gap-2"><legend className="sr-only">{t('w3b.agent.members')}</legend>
          {members.map(member => <label key={member.id} className="inline-flex max-w-full items-center gap-2 rounded border wrap-anywhere [@media(pointer:coarse)]:min-h-10 border-[var(--border-subtle)] px-2.5 py-1.5">
            <input type="checkbox" checked={selected.includes(member.id)} disabled={disabled}
              onChange={e => onChange(e.target.checked ? [...selected, member.id] : selected.filter(id => id !== member.id))}/>
            {humanizeDisplayPath(member.name)}
          </label>)}
        </fieldset>
      </details>;
    })}
  </div>;
}
