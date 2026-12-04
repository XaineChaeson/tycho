import { Link } from 'react-router';
import type { ProjectKnowledgeAccess } from '@shared/collaboration.ts';
import { WIKI_LOADING_LABELS, WIKI_WRITE_POLICY_LABELS } from '@shared/wiki.ts';
import { Details, Fact, Facts, Mono, Note, Rows, SectionTitle } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { useI18n } from '@/lib/i18n';
import { wikiPagePath } from '@/lib/wiki-path';

type Vault = ProjectKnowledgeAccess['wiki_vaults'][number];
const manageLink = 'text-xs font-medium text-link hover:underline';

function VaultAccess({ vault, projectId }: { vault: Vault; projectId: string }) {
  const { t } = useI18n();
  return (
    <li className="grid min-w-0 gap-2.5 px-3.5 py-3">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="min-w-0 text-sm font-semibold wrap-anywhere">{vault.name}</h3>
        {vault.is_default && <Badge tone="plain">{t('proj.collab.defaultVault')}</Badge>}
        {vault.effective_commit
          ? <Mono title={vault.effective_commit}>{vault.effective_commit.slice(0, 8)}</Mono>
          : <Badge tone="waiting">{t('know.wiki.unsynced')}</Badge>}
        {vault.sync_error && <Badge tone="failed">{t('proj.collab.syncError')}</Badge>}
        {vault.push_error && <Badge tone="failed">{t('proj.collab.pushError')}</Badge>}
        {vault.effective_commit && !vault.sync_error && !vault.push_error &&
          <span className="text-xs text-muted-foreground">{t('proj.collab.noSyncErrors')}</span>}
        <span className="text-xs text-muted-foreground sm:ml-auto">
          {vault.page_count === null || vault.on_demand === null
            ? t('proj.collab.unavailablePages')
            : t('proj.collab.pageCounts', { total: vault.page_count, resident: vault.resident.length, demand: vault.on_demand })}
        </span>
      </div>
      <Facts className="text-xs">
        <Fact label={t('proj.collab.readPrefixes')}>
          <div className="flex flex-wrap items-baseline gap-x-2">
            {vault.effective_path_prefixes.length
              ? <Mono>{vault.effective_path_prefixes.join(t('know.listSep'))}</Mono>
              : vault.all_shared_paths ? t('proj.collab.allVisiblePaths') : t('proj.collab.noVisiblePaths')}
            {vault.access_source === 'default_all' && <Badge tone="plain">{t('know.wiki.accessDefaultAllBadge')}</Badge>}
          </div>
        </Fact>
        <Fact label={t('proj.collab.writeAccess')}>
          {vault.grant.can_propose ? t('proj.collab.grantedPaths') : vault.own_room_writable
            ? t('proj.collab.ownRoom') : t('know.wiki.grantReadOnly')}
        </Fact>
        <Fact label={t('know.wiki.policyTitle')}>
          <ul className="grid gap-1">
            <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {t('know.wiki.policyDefaultLabel')} <Badge tone="plain">{WIKI_WRITE_POLICY_LABELS[vault.write_policy]}</Badge>
            </li>
            {vault.write_rules.map((rule) => (
              <li key={rule.prefix} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Mono>{rule.prefix}</Mono><Badge tone="plain">{WIKI_WRITE_POLICY_LABELS[rule.policy]}</Badge>
              </li>
            ))}
          </ul>
        </Fact>
      </Facts>
      {vault.resident.length > 0 && (
        <Details id={`project-wiki-resident-${projectId}-${vault.id}`} title={t('proj.collab.residentPages', { count: vault.resident.length })} lazy>
          <ul className="divide-y divide-border border-t border-border text-xs">
            {vault.resident.map((page) => (
              <li key={page.page_id} className="grid gap-0.5 py-2">
                <Link to={wikiPagePath(vault.id, page.page_id, vault.effective_commit)} title={page.cite} className="w-fit max-w-full font-medium text-link wrap-anywhere hover:underline">
                  {page.title}
                </Link>
                <Mono className="text-muted-foreground">{page.path}</Mono>
                {page.summary && <Note className="text-xs">{page.summary}</Note>}
              </li>
            ))}
          </ul>
        </Details>
      )}
    </li>
  );
}

export function ProjectKnowledge({ access, projectId }: { access: ProjectKnowledgeAccess; projectId: string }) {
  const { t } = useI18n();
  return (
    <>
      <section aria-label={t('proj.collab.wikiTitle')} className="grid min-w-0 gap-2">
        <SectionTitle count={access.wiki_vaults.length} action={<Link to="/wiki" className={manageLink}>{t('proj.collab.wikiManageLink')}</Link>}>
          {t('proj.collab.wikiTitle')}
        </SectionTitle>
        <Note className="text-xs">{t('proj.collab.wikiHint')}</Note>
        {access.wiki_vaults.length
          ? <Rows><ul className="divide-y divide-border">{access.wiki_vaults.map((vault) => <VaultAccess key={vault.id} vault={vault} projectId={projectId} />)}</ul></Rows>
          : <Note>{t('proj.collab.wikiEmpty')}</Note>}
        {access.lead_wiki_prefixes.length > 0 && (
          <div className="mt-1 grid gap-1.5">
            <h3 className="text-xs font-semibold">{t('proj.collab.leadPrefixes')}</h3>
            <ul className="grid gap-1 text-xs">
              {access.lead_wiki_prefixes.map((lead) => (
                <li key={lead.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="font-medium wrap-anywhere">{lead.name}</span>
                  <span className="text-muted-foreground">{lead.state === 'dormant' ? t('proj.leads.stateDormant') : t('proj.leads.stateActive')}</span>
                  {lead.wiki_prefixes.length ? <Mono>{lead.wiki_prefixes.join(t('know.listSep'))}</Mono> : t('proj.collab.noPreference')}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
      <section aria-label={t('proj.collab.skillsTitle')} className="grid min-w-0 gap-3">
        <SectionTitle action={<Link to="/skills" className={manageLink}>{t('proj.collab.skillsManageLink')}</Link>}>
          {t('proj.collab.skillsTitle')}
        </SectionTitle>
        {access.skills.length ? (
          <Rows className="px-3.5">
            <Details id={`project-directory-skills-${projectId}`} lazy title={(
              <><span className="font-medium text-foreground">{t('proj.collab.directorySkills')}</span><span className="tabular-nums">{access.skills.length}</span></>
            )}>
              <ul className="divide-y divide-border border-t border-border">
                {access.skills.map((skill) => (
                  <li key={skill.id} className="grid gap-1 py-2.5 text-xs">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                      <span className="font-medium wrap-anywhere">{skill.name}</span>
                      <Mono className="text-muted-foreground">{skill.slug}</Mono>
                      <Badge tone="plain">{WIKI_LOADING_LABELS[skill.loading]}</Badge>
                    </div>
                    {skill.description && <Note className="text-xs">{skill.description}</Note>}
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
                      <span>{skill.source === 'managed' ? t('proj.collab.managedSource') : t('proj.collab.directorySource')}</span>
                      <span>{skill.scope === 'global' ? t('know.skills.scopeGlobal') : t('proj.collab.projectScope')}</span>
                      {skill.machine_ids === null
                        ? <span>{t('proj.collab.authorizedMachines')}</span>
                        : <Mono>{skill.machine_ids.join(t('know.listSep'))}</Mono>}
                      <span>{skill.enabled ? t('common.enabled') : t('common.disabled')}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </Details>
          </Rows>
        ) : <div><h3 className="text-sm font-medium">{t('proj.collab.directorySkills')}</h3><Note className="mt-1 text-xs">{t('proj.collab.noDirectorySkills')}</Note></div>}
        <div className="grid min-w-0 gap-1.5">
          <h3 className="text-sm font-medium">{t('proj.collab.localSkills')}</h3>
          {access.local_skills.length ? (
            <Rows>
              {access.local_skills.map((machine) => {
                const title = (
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="font-medium text-foreground wrap-anywhere">{machine.host}</span>
                    {machine.host !== machine.machine_id && <Mono>{machine.machine_id}</Mono>}
                    <Badge tone={machine.connected ? 'success' : 'ended'}>{machine.connected ? t('know.skills.machineOnline') : t('know.skills.machineOffline')}</Badge>
                    <span>{t('proj.collab.skillCount', { count: machine.skills.length })}</span>
                  </span>
                );
                if (machine.skills.length === 0) {
                  return <div key={machine.machine_id} className="px-3.5 py-2 text-sm text-muted-foreground">{title}</div>;
                }
                return (
                  <Details key={machine.machine_id} id={`project-local-skills-${projectId}-${machine.machine_id}`} className="px-3.5" lazy title={title}>
                    <ul className="divide-y divide-border border-t border-border">
                      {machine.skills.map((skill) => (
                        <li key={skill.slug} className="grid gap-1 py-2 text-xs">
                          <div className="flex flex-wrap items-baseline gap-x-2">
                            <span className="font-medium wrap-anywhere">{skill.name}</span><Mono className="text-muted-foreground">{skill.slug}</Mono>
                          </div>
                          {skill.description && <Note className="text-xs">{skill.description}</Note>}
                        </li>
                      ))}
                    </ul>
                  </Details>
                );
              })}
            </Rows>
          ) : <Note className="text-xs">{t('proj.collab.noLocalSkills')}</Note>}
        </div>
      </section>
    </>
  );
}
