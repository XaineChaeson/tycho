import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { formatTime } from '@shared/time.ts';
import { LoginEditor, LoginTierRows } from '@/components/login-form';
import { MachineSignInSteps, signInMachines } from '@/components/machine-sign-in';
import { formOf, loginSettingsBody, loginTierPatch, loginTierReset, tierEditorOf, tierRefusal } from '@/lib/accounts';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { tasksQuery } from '@/lib/queries';
import type { AccountsAndMachines, MachineLogin } from '@/lib/types';
import { MemberOverrides } from './member-overrides';
import { V1Button, V1ConfirmDialog } from '../primitives';

export function AccountMembers({ account, page, refresh, onPolicy }: {
  account: ResolvedLogicalAccount; page: AccountsAndMachines; refresh(): Promise<void>; onPolicy(): void;
}) {
  const { t } = useI18n();
  const [alias, setAlias] = useState(account.name);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [check, setCheck] = useState<{ target: string; text: string; at: string } | null>(null);
  const [remove, setRemove] = useState<MachineLogin | null>(null);
  const [editor, setEditor] = useState<{ login: MachineLogin; form: ReturnType<typeof formOf> } | null>(null);
  const [relogin, setRelogin] = useState<string | null>(null);
  const tasks = useQuery(tasksQuery);
  const active = [...(tasks.data?.tasks ?? []), ...(tasks.data?.children ?? [])].filter(task =>
    task.state === 'running' && task.assignment?.login_id && account.memberLoginIds.includes(task.assignment.login_id));
  const activeCount = (account.centralAccount?.status?.active_runs ?? 0) +
    account.machines.reduce((n, m) => n + (m.login.status?.active_runs ?? 0), 0) +
    account.pools.reduce((n, p) => n + (p.status?.active_runs ?? 0), 0);
  async function write(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await action(); await refresh(); }
    catch (err) { setError(messageOf(err)); }
    finally { setBusy(false); }
  }
  const tierEditor = tierEditorOf(page.tier_forms, account.executor);
  const central = account.centralAccount;
  return <section className="grid gap-3">
    <details><summary className="cursor-pointer">{t('w3b.compute.tasks')} · {activeCount}</summary>
      {tasks.error && <p role="alert">{messageOf(tasks.error)}</p>}
      {active.map(task => <Link key={task.id} className="block underline" to={'/task/' + encodeURIComponent(task.id)}>{task.title}</Link>)}
    </details>
    <label className="flex flex-wrap items-center gap-2">{t('w3b.compute.alias')}
      <input value={alias} onChange={e => setAlias(e.target.value)} className="min-w-0 flex-1 rounded border px-2 py-1" />
      <V1Button size="xs" disabled={busy || alias === account.name} onClick={() => void write(async () => {
        await put('/api/logins/alias', { target: account.aliasTarget, name: alias.trim() || null });
      })}>{t('common.save')}</V1Button>
    </label>
    <MemberOverrides account={account} page={page}/>
    <h3 className="font-semibold">{t('w3b.compute.members')} · {account.memberLoginIds.length}</h3>
    {account.memberLoginIds.length > 5 && <input type="search" className="rounded border px-2 py-1" aria-label={t('w3b.compute.find')} placeholder={t('w3b.compute.find')} value={search} onChange={e => setSearch(e.target.value)} />}
    {central && <details><summary>{t('w3b.compute.host')} · {central.name}</summary>
      <LoginTierRows login={central} editor={tierEditor} busy={busy}
        onReset={tier => void write(async () => { await put('/api/accounts/' + encodeURIComponent(central.id), loginTierReset(central, tier)); })} />
    </details>}
    {account.machines.filter(m => [m.machine.host, m.machine.note, m.machine.id, m.login.name].join(' ').toLowerCase().includes(search.toLowerCase())).map(({ machine, login }) => {
      const id = login.id!;
      const online = Boolean(machine.node?.connected);
      const canLogin = page.account_logins?.[account.executor]?.some(offer => offer.way === 'machine') &&
        signInMachines(page, account.executor).some(m => m.uid === machine.uid);
      return <details key={id} className="border-b border-[var(--border-subtle)] pb-2">
        <summary className="cursor-pointer">{machine.note || machine.host || machine.id} · {t(online ? 'w3b.compute.online' : 'w3b.compute.offline')}</summary>
        <div className="grid gap-2 py-2">
          <Link className="underline" to={'/compute?machine=' + encodeURIComponent(machine.id)}>{t('w3b.compute.viewMachine', { name: machine.host })}</Link>
          <LoginTierRows login={login} editor={tierEditor} busy={busy}
            onReset={tier => void write(async () => { await put('/api/logins/' + encodeURIComponent(id), loginTierReset(login, tier)); })} />
          <div className="flex flex-wrap gap-2">
            <V1Button size="xs" disabled={!online || busy} onClick={() => void write(async () => {
              const result = await post('/api/machines/' + encodeURIComponent(machine.id) + '/check', {});
              setCheck({ target: id, text: JSON.stringify(result, null, 2), at: new Date().toISOString() });
            })}>{t('w3b.compute.checkMachine')}</V1Button>
            {canLogin && <V1Button size="xs" onClick={() => setRelogin(id)}>{t('acct.action.relogin')}</V1Button>}
            <V1Button size="xs" onClick={() => setEditor({ login, form: formOf(login) })}>{t('common.edit')}</V1Button>
            <V1Button size="xs" disabled={busy} onClick={() => setRemove(login)}>{t('w3b.compute.unregister')}</V1Button>
          </div>
          {check?.target === id && <div role="status"><p>{machine.host} · {formatTime(check.at)}</p><pre className="whitespace-pre-wrap wrap-anywhere">{check.text}</pre></div>}
          {relogin === id && <MachineSignInSteps executor={account.executor} page={page} fixedMachine={machine} busy={busy} onBack={() => setRelogin(null)} onDone={() => { setRelogin(null); void refresh(); }} />}
          {editor?.login.id === id && <LoginEditor own={login} form={editor.form} page={page} problem={null} busy={busy} saving={busy}
            onEdit={(key, value) => setEditor({ login, form: { ...editor.form, [key]: value } })}
            onCancel={() => setEditor(null)} onSave={() => void write(async () => {
              const problem = tierRefusal(editor.form.tiers, tierEditor);
              if (problem) throw new Error(problem.message);
              await put('/api/logins/' + encodeURIComponent(id), loginTierPatch(loginSettingsBody(editor.form, page.permission_modes?.[login.executor]), login));
              setEditor(null);
            })} />}
        </div>
      </details>;
    })}
    {account.pools.filter(p => p.pool_name.toLowerCase().includes(search.toLowerCase())).map(pool =>
      <Link key={pool.id} className="underline" to={'/compute?pool=' + encodeURIComponent(pool.pool_id)}>{pool.pool_name} · {pool.online_members}/{pool.member_count} {t('w3b.compute.online')}</Link>)}
    <V1Button size="sm" className="justify-self-start" onClick={onPolicy}>{t('w3b.compute.order')}</V1Button>
    {error && <p role="alert">{error}</p>}
    <V1ConfirmDialog open={Boolean(remove)} title={t('w3b.compute.unregister')} description={remove?.name ?? ''}
      confirmLabel={t('w3b.compute.unregister')} destructive busy={busy} onClose={() => setRemove(null)}
      onConfirm={() => write(async () => { await del('/api/logins/' + encodeURIComponent(remove!.id!)); setRemove(null); })} />
  </section>;
}
