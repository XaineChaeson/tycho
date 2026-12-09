import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { DEFAULT_GRANTS, GRANTS, GRANT_IDS } from '@shared/grants.ts';
import { useI18n } from '@/lib/i18n';
import { settingsQuery } from '@/lib/queries';
import type { Project } from '@/lib/types';
import type { projectRouterAccounts } from '@/lib/project-router-accounts';
import { humanizeDisplayPath } from '../primitives';
import { PreferencesSection } from './preferences-section';

export function PersonalSettings({ agent, accounts }: {
  agent: Project;
  accounts: ReturnType<typeof projectRouterAccounts>;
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
  return <div className="col-span-full grid min-w-0 gap-x-8 gap-y-6 border-b border-border pb-6 @min-[64rem]/agent-settings:grid-cols-[minmax(0,1.08fr)_minmax(0,1fr)]">
    <PreferencesSection projectId={agent.id} name={agent.name}/>
    <section aria-labelledby="assistant-capabilities-title" className="min-w-0">
      <h2 id="assistant-capabilities-title" className="text-base font-semibold">{t('proj.pref.capabilities')}</h2>
      <dl className="mt-1 divide-y divide-border text-xs">
        {rows.map(([key,description])=><div key={key} className="grid grid-cols-[minmax(5rem,auto)_1fr] gap-3 py-2">
          <dt className="font-medium">{t(key)}</dt><dd className="wrap-anywhere text-muted-foreground">{description}</dd>
        </div>)}
      </dl>
      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{t('proj.pref.authorized',{actions:autonomous.join(t('know.listSep')) || t('common.none')})}</span>
        <Link to="/compute?tab=accounts" className="text-primary underline">{t('proj.pref.loginLink')}</Link>
      </div>
    </section>
  </div>;
}
