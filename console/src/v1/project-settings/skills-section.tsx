import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { projectCollaborationQuery } from '@/lib/queries';
import { SkillDetail } from '../wiki/skill-detail';
import { SkillList, SkillRow, skillScopeLabel } from '../wiki/skill-row';

export function AgentSkillsSection({agentId}: {agentId:string}) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const slug = params.get('skill');
  const [open, setOpen] = useState(Boolean(slug));
  const access = useQuery({...projectCollaborationQuery(agentId), enabled:open || Boolean(slug)});
  const hostSkills = access.data?.skills ?? [];
  const machines = access.data?.local_skills ?? [];
  return <section aria-label={t('proj.collab.skillsTitle')} className="@container/skills col-span-full w-full max-w-[60rem] border-t border-border py-4">
    <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer py-1 text-sm font-semibold">{t('proj.collab.skillsTitle')}</summary>
      {access.isPending && <p role="status" className="mt-2 text-xs">{t('common.loading')}</p>}
      {access.error && <p role="alert" className="mt-2 text-xs">{access.error.message}</p>}
      {access.data && <>
        {hostSkills.length || machines.some(machine => machine.skills.length)
          ? <SkillList>
            {hostSkills.map(skill => <SkillRow key={skill.slug} name={skill.name} description={skill.description} slug={skill.slug}
              scope={skillScopeLabel(skill.scope === 'project', skill.machine_ids)}
              source={t(skill.source === 'managed' ? 'proj.collab.managedSource' : 'proj.collab.directorySource')}/>)}
            {machines.flatMap(machine => machine.skills.map(skill => <SkillRow key={machine.machine_id + ':' + skill.slug}
              name={skill.name} description={skill.description} source={machine.host} scope={t('know.skills.scopeMachine')}>
              <p>{skill.description}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('proj.collab.localSkillsNote')}</p>
            </SkillRow>))}
          </SkillList> : <p className="mt-2 text-xs text-muted-foreground">{t('proj.collab.noDirectorySkills')}</p>}
      </>}
    </details>
    {slug && hostSkills.some(skill => skill.slug === slug) && <SkillDetail key={slug} slug={slug}/>}
  </section>;
}
