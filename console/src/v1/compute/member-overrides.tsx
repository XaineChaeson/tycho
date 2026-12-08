// Login limits apply across tiers. Model changes preserve each selected member's remaining native configuration.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { TIERS, type TierId } from '@shared/tiers.ts';
import { tierEditorOf } from '@/lib/accounts';
import { messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery } from '@/lib/queries';
import type { ResolvedLogicalAccount } from '@/lib/logical-accounts';
import type { Account, AccountsAndMachines, MachineLogin } from '@/lib/types';
import { V1Button } from '../primitives';

type Action = 'model' | 'effort' | 'reset' | 'permission' | 'timeout';
type Login = Account | MachineLogin;
interface Member {
  id: string;
  name: string;
  login: Login;
  endpoint: string;
}
const fieldStyle = 'rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1.5';

export function MemberOverrides({ account, page }: { account: ResolvedLogicalAccount; page: AccountsAndMachines }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [action, setAction] = useState<Action>('model');
  const [tier, setTier] = useState<TierId>('standard');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string[]>([]);
  const editor = tierEditorOf(page.tier_forms ?? {}, account.executor);
  const central = account.centralAccount;
  const members: Member[] = [
    ...(central ? [{ id: central.id, name: central.name, login: central, endpoint: '/api/accounts/' }] : []),
    ...account.machines.flatMap(({ machine, login }) => login.id ? [{
      id: login.id, name: machine.note || machine.host || machine.id, login, endpoint: '/api/logins/',
    }] : []),
  ];
  const targets = members.filter(m => selected.includes(m.id));
  const editsTier = action === 'model' || action === 'effort' || action === 'reset';
  const input = value.trim();
  const milliseconds = input ? Math.round(Number(input) * 60_000) : null;
  const modes = page.permission_modes?.[account.executor] ?? [];
  const invalid = (action === 'model' && (!input || !editor?.fields.includes('model')))
    || (action === 'effort' && !editor?.fields.includes('effort'))
    || (action === 'timeout' && milliseconds !== null && (!Number.isSafeInteger(milliseconds) || milliseconds < 1));

  async function apply() {
    if (busy || !targets.length || invalid) return;
    setBusy(true);
    setResult([]);
    const checks = new Map<string, (login: Login) => boolean>();
    const failures = new Map<string, string>();
    try {
      for (const { id, login, endpoint } of targets) {
        try {
          const body: Record<string, unknown> = {
            config_version: login.config_version,
            permission_mode: login.permission_mode, timeout_ms: login.timeout_ms, max_runs: login.max_runs,
          };
          let matches: (after: Login) => boolean;
          if (action === 'permission') {
            body.permission_mode = input || null;
            matches = after => after.permission_mode === body.permission_mode;
          } else if (action === 'timeout') {
            body.timeout_ms = milliseconds;
            matches = after => after.timeout_ms === milliseconds;
          } else if (action === 'reset') {
            body.reset_tiers = [tier];
            matches = after => after.tier_sources?.[tier] !== 'override';
          } else {
            const current = login.tiers?.[login.tier_origins?.[tier] ?? tier]?.text ?? '';
            const parsed = editor?.parse(current);
            if (!editor || !parsed) throw new Error(t('w3b.member.unreadable'));
            const text = editor.render({ ...parsed, [action]: input }, current);
            body.tiers = { [tier]: { kind: 'content', text } };
            matches = after => after.tier_sources?.[tier] === 'override' && after.tiers[tier]?.text === text;
          }
          await put(endpoint + encodeURIComponent(id), body);
          checks.set(id, matches);
        } catch (err) { failures.set(id, messageOf(err)); }
      }
      if (checks.size) {
        try {
          const read = await client.fetchQuery({ ...accountsQuery, staleTime: 0 });
          const logins = [...read.accounts, ...read.machines.flatMap(m => m.logins ?? [])];
          for (const [id, matches] of checks) {
            const received = logins.find(l => l.id === id);
            if (!received || !matches(received)) failures.set(id, t('w3b.member.mismatch'));
          }
        } catch (err) {
          for (const id of checks.keys()) failures.set(id, messageOf(err));
        }
      }
      setResult(targets.map(m => m.name + ' · ' + (failures.get(m.id) ?? t('w3b.member.confirmed'))));
      setSelected([...failures.keys()]);
    } finally { setBusy(false); }
  }

  if (!members.length) return <p className="text-xs">{t('w3b.member.poolScope')}</p>;
  return <details className="border-b border-[var(--border-subtle)] pb-2 text-xs">
    <summary className="cursor-pointer font-medium">{t('w3b.member.edit')}</summary>
    <fieldset disabled={busy} className="mt-2 grid gap-3">
      <fieldset className="flex flex-wrap gap-x-3 gap-y-1">
        <legend className="mb-1 text-[var(--fg-secondary)]">{t('w3b.member.choose')}</legend>
        {members.map(m => <label key={m.id} className="inline-flex items-center gap-1">
          <input type="checkbox" checked={selected.includes(m.id)} onChange={e =>
            setSelected(e.target.checked ? [...selected, m.id] : selected.filter(id => id !== m.id))}/>
          {m.name}
        </label>)}
      </fieldset>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1">{t('w3b.member.operation')}
          <select className={fieldStyle} value={action} onChange={e => { setAction(e.target.value as Action); setValue(''); }}>
            {editor?.fields.includes('model') && <option value="model">{t('w3b.member.newModel')}</option>}
            {editor?.fields.includes('effort') && <option value="effort">{t('w3b.member.effort')}</option>}
            <option value="reset">{t('w3b.member.reset')}</option>
            {modes.length > 0 && <option value="permission">{t('w3b.member.permission')}</option>}
            <option value="timeout">{t('w3b.member.timeout')}</option>
          </select>
        </label>
        {editsTier && <label className="grid gap-1">{t('w3b.member.tier')}
          <select className={fieldStyle} value={tier} onChange={e => setTier(e.target.value as TierId)}>
            {TIERS.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>}
      </div>
      {action === 'model' && <label className="grid gap-1">{t('w3b.member.newModel')}
        <input className={fieldStyle} value={value} onChange={e => setValue(e.target.value)}/>
      </label>}
      {(action === 'effort' || action === 'permission') && <label className="grid gap-1">
        {t(action === 'effort' ? 'w3b.member.effort' : 'acct.form.permModeLabel')}
        <select className={fieldStyle} value={value} onChange={e => setValue(e.target.value)}>
          <option value="">{t('w3b.member.default')}</option>
          {(action === 'effort' ? editor?.efforts ?? [] : modes).map(v => <option key={v} value={v}>{v}</option>)}
        </select>
      </label>}
      {action === 'timeout' && <label className="grid gap-1">{t('w3b.member.minutes')}
        <input className={fieldStyle} type="number" step="any" value={value} onChange={e => setValue(e.target.value)}/>
      </label>}
      <V1Button size="sm" className="justify-self-start" disabled={busy || invalid || !targets.length} onClick={() => void apply()}>
        {busy ? t('w3b.member.verify') : t('w3b.member.apply', { count: targets.length })}
      </V1Button>
    </fieldset>
    <div role="status" className="mt-1">{result.map((line, i) => <p key={i}>{line}</p>)}</div>
  </details>;
}
