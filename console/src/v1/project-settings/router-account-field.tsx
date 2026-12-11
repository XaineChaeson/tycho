import { useId } from 'react';
import { useI18n } from '@/lib/i18n';
import { humanizeDisplayPath } from '../primitives';

export function RouterAccountField({id, label, inherited, value, savedName, options, disabled, onChange}: {
  id?:string; label:string; inherited:string; value:string | null; savedName?:string | null;
  options:readonly {id:string; name:string; disabled?:boolean}[];
  disabled?:boolean; onChange:(value:string | null) => void;
}) {
  const {t} = useI18n();
  const generated = useId();
  const field = id ?? generated;
  const selected = options.find(option => option.id === value);
  const stale = Boolean(value && (!selected || selected.disabled));
  return <div className="grid min-w-0 content-start gap-1.5">
    <label htmlFor={field} className="font-medium text-[var(--fg-primary)]">{label}</label>
    <select id={field} name="router_account" value={value ?? ''} disabled={disabled}
      aria-describedby={stale ? field + '-warning' : undefined} onChange={e => onChange(e.target.value || null)}
      className="min-h-[var(--hit)] w-full min-w-0 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--fg-primary)]">
      <option value="">{inherited}</option>
      {stale && value && <option value={value} disabled>{t('v1.agentSettings.staleAccount', {
        name:humanizeDisplayPath(savedName || selected?.name || (value.startsWith('subscription:') ? t('v1.agentSettings.savedSubscription') : value)),
      })}</option>}
      {options.filter(option => !stale || option.id !== value).map(option =>
        <option key={option.id} value={option.id} disabled={option.disabled}>{option.name}</option>)}
    </select>
    {stale && <div className="text-xs leading-5 text-[var(--state-waiting)]">
      <p id={field + '-warning'}>{t('v1.agentSettings.staleAccountHint')}</p>
      <button type="button" disabled={disabled} className="font-medium text-[var(--accent)] underline underline-offset-2"
        onClick={() => onChange(null)}>{t('v1.agentSettings.restoreInheritance')}</button>
    </div>}
  </div>;
}
