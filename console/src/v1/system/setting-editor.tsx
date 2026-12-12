import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { TIER_IDS, tierDecl } from '@shared/tiers.ts';
import { loginName } from '@shared/logins.ts';
import { TierRowEditor } from '@/components/login-form';
import { Input } from '@/components/ui/input';
import { tierEditorOf } from '@/lib/accounts';
import { del, messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { subscriptionMembers } from '@/lib/project-router-accounts';
import { invalidateDomains } from '@/lib/query-bus';
import { isNumber, sameSetting, settingField, settingShown, settingValue, unitLabel, type LoginChoice } from '@/lib/settings';
import type { AccountsAndMachines, Setting } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath, V1Button } from '../primitives';

type Value = Setting['value'];
export type SettingDraft = string | string[];

export function resolveSettingDraft(setting: Setting, draft: SettingDraft | null | undefined) {
  const remainingPercent = setting.key === 'quota.warnPercent';
  const current: SettingDraft = remainingPercent
    ? String(100 - Number(setting.value))
    : Array.isArray(setting.value)
      ? setting.value
      : settingField(setting, setting.value);
  const field = draft ?? current;
  const parsed: Value = Array.isArray(field) ? field : settingValue(setting, field);
  const value = remainingPercent && typeof parsed === 'number' ? 100 - parsed : parsed;
  const dirty = draft != null && !sameSetting(setting.value, value);
  const numberMissing = isNumber(setting) && typeof value !== 'number';
  return { remainingPercent, current, field, value, dirty, numberMissing };
}

export function SettingEditor({ setting, inline = false, logins = [], tierForms = {}, draft: suppliedDraft, onDraftChange }: {
  draft?: SettingDraft | null; onDraftChange?: Dispatch<SetStateAction<SettingDraft | null>>;
  setting: Setting; inline?: boolean; logins?: LoginChoice[]; tierForms?: AccountsAndMachines['tier_forms'];
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [localDraft, setLocalDraft] = useState<SettingDraft | null>(null);
  const draft = suppliedDraft === undefined ? localDraft : suppliedDraft;
  const setDraft = onDraftChange ?? setLocalDraft;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { remainingPercent, field, value, dirty, numberMissing } = resolveSettingDraft(setting, draft);
  const [showMembers, setShowMembers] = useState(false);
  const members = setting.key === 'router.account' ? subscriptionMembers(logins) : null;
  const ordered = Array.isArray(field) ? field : [];
  const label = setting.title;
  const tier = setting.tier && tierDecl(setting.tier);

  async function save(reset = false) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const url = '/api/settings/' + encodeURIComponent(setting.key);
      if (reset) await del(url);
      else await put(url, { value });
      await invalidateDomains(client, ['settings', 'state', 'accounts', 'overview']);
      setDraft(current => current === draft ? null : current);
    } catch (err) { setError(humanizeDisplayPath(messageOf(err))); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.split('?')[1]);
    if (params.get('setting') !== setting.key) return;
    const row = document.getElementById('setting-' + setting.key);
    row?.focus();
    row?.scrollIntoView?.({ block: 'center' });
  }, [setting.key]);
  return <section
    id={'setting-' + setting.key}
    tabIndex={-1}
    aria-label={label}
    data-dirty={dirty ? 'true' : undefined}
    className={cn(
      'grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 py-3 text-xs wrap-anywhere focus-visible:outline-2 [&_select]:max-w-full',
      inline ? 'rounded-b-[var(--radius-v1-sm)] bg-[var(--surface-subtle)]/55 px-3 pb-3.5' : 'border-b border-border',
    )}
  >
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      {!inline && <h3 className="font-medium">{label}</h3>}
      <span className="text-muted-foreground">{t('set.row.default', {value: humanizeDisplayPath(settingShown(setting, setting.default, logins))})} · {setting.restart ? t('v1b3.system.paramsRestartBadge') : t('w3b.system.immediate')}</span>
    </div>
    <p className="text-muted-foreground">{remainingPercent ? t('w3b.system.remainingHelp') : setting.help}</p>
    <div className="flex flex-wrap items-center gap-2">
      {setting.type === 'boolean' ? <input type="checkbox" aria-label={label} checked={value === true} onChange={e => setDraft(String(e.target.checked))} />
      : setting.type === 'logins' ? <div className="grid gap-1">
        {ordered.map((id, i) => <div key={id} className="flex items-center gap-2">
          <span>{i+1}. {humanizeDisplayPath(logins.find(l => l.id === id)?.name ?? t('set.value.deletedLogin'))}</span>
          <V1Button disabled={i === 0} size="xs" onClick={() => {
            const next = [...ordered]; next.splice(i, 1); next.splice(i-1, 0, id); setDraft(next);
          }}>{t('w3b.system.moveUp')}</V1Button>
          <V1Button size="xs" onClick={() => setDraft(ordered.filter(v => v !== id))}>{t('common.delete')}</V1Button>
        </div>)}
        <select aria-label={label} value="" onChange={e => setDraft([...ordered, e.target.value])} className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 text-xs text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]">
          <option value="">{t('w3b.system.addLogin')}</option>
          {logins.filter(l => !ordered.includes(l.id)).map(login => <option value={login.id} key={login.id}>{humanizeDisplayPath(loginName(login))}</option>)}
        </select>
      </div>
      : tier && setting.executor ? <TierRowEditor compact owner={label} place={TIER_IDS.indexOf(tier.id)+1} decl={tier}
        row={{name: tier.id, value: String(field), held: Boolean(field)}} editor={tierEditorOf(tierForms, setting.executor)} models={undefined}
        problem={null} disabled={busy} onChange={({value: next}) => { if(next !== undefined) setDraft(next); }} />
      : setting.choices ? <select aria-label={label} value={String(field)} onChange={e => setDraft(e.target.value)} className="min-h-10 min-w-0 max-w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 text-xs text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]">
        {setting.choices.map(choice => <option key={choice}>{choice}</option>)}
      </select> : setting.key === 'router.account' ? <><select aria-label={label} value={String(field)} onChange={e => setDraft(e.target.value)} className="min-h-10 min-w-0 max-w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 text-xs text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]">
        <option value="">{t('w3b.system.inherit')}</option>
        {field && !logins.some(l => l.id === field) && <option disabled value={String(field)}>{t('set.value.deletedLogin')}</option>}
        {logins.filter(l => showMembers || l.id === field || !members?.has(l.id)).map(login =>
          <option key={login.id} value={login.id}>{humanizeDisplayPath(loginName(login))}</option>)}
      </select>
      {logins.some(l => members?.has(l.id)) && <button type="button" aria-expanded={showMembers}
        className="min-h-10 text-[var(--accent)]" onClick={() => setShowMembers(!showMembers)}>{t('v1.router.pin')}</button>}
      </> : setting.key === 'router.tier' ? <select aria-label={label} value={String(field)} onChange={e => setDraft(e.target.value)} className="min-h-10 min-w-0 max-w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 text-xs text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]">
        <option value="">{t('w3b.system.inherit')}</option>
        <option value="standard">{t('v1.dispatch.tierStandard')}</option>
        <option value="light">{t('v1.dispatch.tierLight')}</option>
      </select> : <label className="flex min-w-0 max-w-full items-center gap-2"><Input aria-label={label} name={setting.key} type={isNumber(setting) ? 'number' : setting.type === 'clock' ? 'time' : 'text'} step={setting.type === 'duration' ? 'any' : undefined}
        value={String(field)} onChange={e => setDraft(e.target.value)} className="h-8 min-w-0 flex-1" /><span className="shrink-0 whitespace-nowrap">{remainingPercent ? '%' : unitLabel(setting)}</span></label>}
      {dirty && <V1Button variant="primary" size="xs" disabled={busy || numberMissing} onClick={() => void save()}>{t('common.save')}</V1Button>}
      {dirty && <V1Button size="xs" disabled={busy} onClick={() => setDraft(null)}>{t('common.cancel')}</V1Button>}
      {(setting.stored || setting.overridden) && <V1Button size="xs" disabled={busy} onClick={() => void save(true)}>{t('v1b3.system.paramsReset')}</V1Button>}
    </div>
    {error && <p role="alert" className="text-[var(--state-failed)]">{error}</p>}
  </section>;
}
