// The skills page: what a round may be handed in addition to its brief. Two origins live here
// and nowhere else: the host's own `skills/<slug>/SKILL.md` directory (dispatched by the ledger
// binding, written only through `PUT /api/skills/registry/:slug`) and the skills a machine keeps
// in its own directory, which only that machine can use. Git-backed skill sources are a third
// section of their own. It is a place separate from the knowledge base (Wiki): a page is read,
// a skill is dispatched.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles, X } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { Callout, Mono, Note, Problem, Rows, SectionTitle } from '@/components/bits';
import { PageBar, PageBody, PageLead } from '@/components/page';
import { SkillDirectoryPanel } from '@/components/skill-directory-panel';
import { SkillSourcesPanel } from '@/components/skill-sources-panel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { SKILLS, accountsQuery, projectsQuery, skillsQuery } from '@/lib/queries';

export function SkillsPage() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const skills = useQuery(skillsQuery);
  const accounts = useQuery(accountsQuery);
  const projects = useQuery(projectsQuery);
  const [notice, setNotice] = useState<string | null>(null);

  const change = (message: string): void => {
    setNotice(message);
    void queryClient.invalidateQueries({ queryKey: SKILLS });
  };

  const machines = accounts.data?.machines ?? [];
  const machineOptions = machines.map((machine) => ({ id: machine.id, host: machine.host }));
  const projectOptions = (projects.data ?? []).map((project) => ({ id: project.id, name: project.name }));

  return (
    <>
      <PageBar title={t('nav.skills')} />
      <PageBody width="wide">
        <PageLead>{t('know.skills.pageLead')}</PageLead>

        {notice ? (
          <div role="status" aria-live="polite" className="mb-4 flex items-start justify-between gap-2 rounded-lg border border-success-border bg-success-soft px-3.5 py-2 text-xs text-success-foreground">
            <span className="wrap-anywhere">{notice}</span>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={t('know.dismissNotice')} onClick={() => setNotice(null)}>
              <X className="size-3.5" />
            </Button>
          </div>
        ) : null}

        <div className="grid gap-8">
          <section aria-label={t('know.skills.dirTitle')} className="grid gap-3">
            <div>
              <SectionTitle count={skills.data?.skills.length}>{t('know.skills.dirTitle')}</SectionTitle>
              <Note className="mt-0.5 text-xs">{t('know.skills.dirDesc')}</Note>
            </div>
            {skills.isPending ? (
              <Note className="text-xs">{t('common.loading')}</Note>
            ) : skills.error ? (
              <Problem role="alert">{skills.error.message}</Problem>
            ) : skills.data ? (
              <SkillDirectoryPanel
                dir={skills.data.dir}
                skills={skills.data.skills}
                ignored={skills.data.ignored}
                projects={projectOptions}
                machines={machineOptions}
                initialSlug={params.get('skill')}
                onChanged={() => void queryClient.invalidateQueries({ queryKey: SKILLS })}
                onNotice={setNotice}
              />
            ) : null}
          </section>

          <SkillSourcesPanel />

          <section aria-label={t('know.skills.machineTitle')} className="grid gap-3">
            <div>
              <SectionTitle count={machines.length}>{t('know.skills.machineTitle')}</SectionTitle>
              <Note className="mt-0.5 text-xs">{t('know.skills.machineDesc')}</Note>
            </div>
            {machines.length === 0 ? (
              <Note className="text-xs">{t('know.skills.machineEmpty')}</Note>
            ) : (
              <div className="grid gap-3">
                {machines.map((machine) => {
                  const local = machine.node.local_skills ?? [];
                  return (
                    <Callout
                      key={machine.id}
                      tone="plain"
                      title={(
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold">{machine.host}</span>
                          {machine.node.skill_projection ? (
                            <>
                              <Badge tone="success">{t('mach.nativeSkillsCount', { count: machine.node.skill_projection.linked })}</Badge>
                              {machine.node.skill_projection.local > 0 && (
                                <Badge tone="waiting">{t('mach.keptSkillsCount', { count: machine.node.skill_projection.local })}</Badge>
                              )}
                            </>
                          ) : <Badge tone="ended">{t('proj.collab.nativeUnknown')}</Badge>}
                          <Badge tone={machine.node.connected ? 'success' : 'ended'}>
                            {machine.node.connected ? t('know.skills.machineOnline') : t('know.skills.machineOffline')}
                          </Badge>
                        </span>
                      )}
                    >
                      {local.length === 0 ? (
                        <Note className="mt-1.5 text-xs">{t(machine.node.local_skills === undefined ? 'know.machine.localSkillsUnreported' : 'know.machine.noLocalSkills')}</Note>
                      ) : (
                        <Rows className="mt-2">
                          <ul className="divide-y divide-border">
                            {local.map((skill) => (
                              <li key={skill.slug} className="flex flex-wrap items-baseline gap-2 px-3.5 py-2 text-xs">
                                <Sparkles className="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
                                <span className="font-medium text-foreground">{skill.name}</span>
                                <Mono className="text-[11px] text-muted-foreground">{skill.slug}</Mono>
                                {skill.description ? <span className="text-muted-foreground wrap-anywhere">{skill.description}</span> : null}
                              </li>
                            ))}
                          </ul>
                        </Rows>
                      )}
                    </Callout>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </PageBody>
    </>
  );
}
