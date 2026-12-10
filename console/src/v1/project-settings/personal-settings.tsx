import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { DEFAULT_GRANTS, GRANTS, GRANT_IDS } from '@shared/grants.ts';
import { useI18n } from '@/lib/i18n';
import { settingsQuery } from '@/lib/queries';
import type { Project } from '@/lib/types';
import type { projectRouterAccounts } from '@/lib/project-router-accounts';
import { humanizeDisplayPath } from '../primitives';
import { PreferencesSection } from './preferences-section';

export function PersonalSettings({ agent, accounts, onDraftChange }: {
  agent: Project;
  accounts: ReturnType<typeof projectRouterAccounts>;
  onDraftChange?: (dirty: boolean) => void;
}) {
  const {t}=useI18n();
  const defaults = useQuery({...settingsQuery,enabled:!agent.router?.account,refetchInterval:false});
  const loginId = agent.router?.account ?? defaults.data?.settings.find(s=>s.key==='router.account')?.value;
  const loginName = agent.router?.account_name ?? accounts.find(a=>a.id===loginId)?.name;
  const login = humanizeDisplayPath(loginName || (loginId || defaults.isError ? t('core.home.unknownLogin')
    : defaults.isPending ? t('common.loading') : t('acct.usage.hostLogin')));
  const grants = agent.grants ?? DEFAULT_GRANTS;
  const needsOwner = GRANT_IDS.filter(id=>!grants.includes(id)).map(id=>GRANTS[id].label);
  const autonomous = GRANT_IDS.filter(id=>grants.includes(id)).map(id=>GRANTS[id].label);
  const rows = [
    ['proj.pref.answer', t('proj.pref.answerWith',{login})],
    ['proj.pref.files', t('proj.pref.filesScope')],
    ['proj.pref.delegate', t('proj.pref.delegateScope')],
    ['proj.pref.confirm', needsOwner.length ? t('proj.pref.askFor',{actions:needsOwner.join(t('know.listSep'))}) : t('proj.pref.noAsk')],
  ] as const;
  return <div data-slot="v1-agent-personal-settings" className="flex min-w-0 flex-col gap-6">
    <PreferencesSection projectId={agent.id} name={agent.name} onDraftChange={onDraftChange}/>
    <section aria-labelledby="assistant-capabilities-title" className="min-w-0 border-t border-[var(--border-subtle)] pt-6">
      <h3 id="assistant-capabilities-title" className="text-sm font-semibold text-[var(--fg-primary)]">{t('proj.pref.capabilities')}</h3>
      <dl className="mt-2 divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)] text-xs">
        {rows.map(([key,description])=><div key={key} className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-4 py-2.5">
          <dt className="font-medium text-[var(--fg-primary)]">{t(key)}</dt>
          <dd className="wrap-anywhere text-[var(--fg-secondary)]">{description}</dd>
        </div>)}
      </dl>
      <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="text-[var(--fg-secondary)]">{t('proj.pref.authorized',{actions:autonomous.join(t('know.listSep')) || t('common.none')})}</span>
        <Link to="/compute?tab=accounts" className="text-[var(--accent)] underline underline-offset-2">{t('proj.pref.loginLink')}</Link>
      </div>
    </section>
  </div>;
}
