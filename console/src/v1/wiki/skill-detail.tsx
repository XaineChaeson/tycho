import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { WIKI_LOADING_LABELS } from '@shared/wiki.ts';
import type { DirectorySkill, SkillRegistryBinding } from '@shared/skill-catalog.ts';
import { Mono, Note, Problem } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox, Choice } from '@/components/ui/checkbox';
import { Sheet, SheetContent } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, projectsQuery, skillsQuery } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';

function sameBinding(left: SkillRegistryBinding, right: SkillRegistryBinding): boolean {
  return left.enabled === right.enabled
    && left.loading === right.loading
    && JSON.stringify(left.project_ids) === JSON.stringify(right.project_ids)
    && JSON.stringify(left.machine_ids) === JSON.stringify(right.machine_ids);
}

function BindingEditor({
  skill,
  projects,
  machines,
  onSaved,
}: {
  skill: DirectorySkill;
  projects: readonly { id: string; name: string }[];
  machines: readonly { id:string; host:string }[];
  onSaved: (notice: string) => void;
}) {
  const { t } = useI18n();
  const server = skill.binding;
  const [enabled, setEnabled] = useState(server.enabled);
  const [loading, setLoading] = useState(server.loading);
  const [scope, setScope] = useState<'global' | 'projects'>(server.project_ids === null ? 'global' : 'projects');
  const [projectIds, setProjectIds] = useState<string[]>(server.project_ids ?? []);
  const [machineScope, setMachineScope] = useState<'all' | 'machines'>(server.machine_ids === null ? 'all' : 'machines');
  const [machineIds, setMachineIds] = useState<string[]>(server.machine_ids ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const draft: SkillRegistryBinding = {
    enabled,
    loading,
    project_ids: scope === 'global' ? null : [...projectIds].sort(),
    machine_ids: machineScope === 'all' ? null : [...machineIds].sort(),
  };
  const missingProjects = scope === 'projects' && projectIds.length === 0;
  const missingMachines = machineScope === 'machines' && machineIds.length === 0;
  const dirty = !sameBinding(draft, server);

  async function save(): Promise<void> {
    if (busy || missingProjects || missingMachines || !dirty) return;
    setBusy(true);
    setError(null);
    try {
      await put(`/api/skills/registry/${encodeURIComponent(skill.slug)}`, draft);
      onSaved(t('know.catalog.configSaved'));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-3.5 border-b border-border py-3 text-xs">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Choice className="min-h-hit-sm text-xs">
          <Switch
            aria-label={t('know.catalog.dispatchEnabledAria')}
            checked={enabled}
            disabled={busy}
            onCheckedChange={(checked) => { setEnabled(checked); setError(null); }}
          />
          <span className="font-medium text-foreground">{t('know.catalog.dispatchEnabled')}</span>
        </Choice>
        {scope === 'projects' ? <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">{t('know.catalog.skillRoundLoading')}</span>
          <select aria-label={t('know.catalog.skillRoundLoading')} value={loading} disabled={busy}
              className="rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1"
              onChange={event => { setLoading(event.target.value === 'on_demand' ? 'on_demand' : 'resident'); setError(null); }}>
              <option value={'on_demand'}>{WIKI_LOADING_LABELS.on_demand}</option>
              <option value={'resident'}>{WIKI_LOADING_LABELS.resident}</option>
            </select>
        </div> : null}
        <Badge tone="plain">{t(scope === 'global' ? 'proj.collab.nativeDelivery' : 'proj.collab.roundDelivery')}</Badge>
        <Button
          size="sm"
          variant={dirty ? 'primary' : 'secondary'}
          className="ml-auto"
          disabled={busy || missingProjects || missingMachines || !dirty}
          onClick={() => void save()}
        >
          {busy ? t('know.saving') : t('know.catalog.saveConfig')}
        </Button>
      </div>

      <div className="grid gap-3 border-t border-border/70 pt-3 sm:grid-cols-2 sm:gap-x-4">
        <div className="grid gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">{t('know.field.scope')}</span>
            <select aria-label={t('know.field.scope')} value={scope} disabled={busy}
              className="rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1"
              onChange={event => { setScope(event.target.value === 'global' ? 'global' : 'projects'); setError(null); }}>
              <option value={'global'}>{t('know.skills.scopeGlobal')}</option>
              <option value={'projects'}>{t('know.memory.scopeSelectedProjects')}</option>
            </select>
          </div>
          {scope === 'projects' ? (
            projects.length === 0 ? (
              <Note className="text-xs">{t('know.memory.noAgents')}</Note>
            ) : (
              <fieldset className="min-w-0">
                <legend className="sr-only">{t('know.memory.applicableProjects')}</legend>
                <ul className="flex flex-wrap gap-x-4 gap-y-0.5">
                  {projects.map((project) => (
                    <li key={project.id}>
                      <Choice className="min-h-hit-sm text-xs">
                        <Checkbox
                          checked={projectIds.includes(project.id)}
                          disabled={busy}
                          onChange={(event) => {
                            setProjectIds(event.target.checked
                              ? [...projectIds, project.id]
                              : projectIds.filter((id) => id !== project.id));
                            setError(null);
                          }}
                        />
                        {project.name}
                      </Choice>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )
          ) : null}
          {missingProjects ? <Note className="text-xs">{t('know.memory.selectProjectHint')}</Note> : null}
        </div>

        <div className="grid gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">{t('know.catalog.distributeMachines')}</span>
            <select aria-label={t('know.catalog.distributeMachines')} value={machineScope} disabled={busy}
              className="rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1"
              onChange={event => { setMachineScope(event.target.value === 'all' ? 'all' : 'machines'); setError(null); }}>
              <option value={'all'}>{t('know.machine.all')}</option>
              <option value={'machines'}>{t('know.machine.specific')}</option>
            </select>
          </div>
          {machineScope === 'machines' ? (
            machines.length === 0 ? (
              <Note className="text-xs">{t('know.catalog.noMachines')}</Note>
            ) : (
              <fieldset className="min-w-0">
                <legend className="sr-only">{t('know.catalog.applicableMachines')}</legend>
                <ul className="flex flex-wrap gap-x-4 gap-y-0.5">
                  {machines.map((machine) => (
                    <li key={machine.id}>
                      <Choice className="min-h-hit-sm text-xs">
                        <Checkbox
                          checked={machineIds.includes(machine.id)}
                          disabled={busy}
                          onChange={(event) => {
                            setMachineIds(event.target.checked
                              ? [...machineIds, machine.id]
                              : machineIds.filter((id) => id !== machine.id));
                            setError(null);
                          }}
                        />
                        <span title={machine.host}>{machine.host}</span>
                      </Choice>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )
          ) : null}
          {missingMachines ? <Note className="text-xs">{t('know.catalog.selectMachineHint')}</Note> : null}
        </div>
      </div>

      {error ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
    </div>
  );
}


export function SkillDetail({slug}: {slug:string}) {
  const { t } = useI18n();
  const [, setParams] = useSearchParams();
  const client = useQueryClient();
  const catalog = useQuery(skillsQuery);
  const machines = useQuery(accountsQuery);
  const projects = useQuery(projectsQuery);
  const [notice, setNotice] = useState('');
  const skill = catalog.data?.skills.find(item => item.slug === slug);
  const error = catalog.error || machines.error || projects.error;

  return <Sheet open onOpenChange={open => {
    if (!open) setParams(previous => {
      const params = new URLSearchParams(previous);
      params.delete('skill');
      return params;
    }, {replace:true, preventScrollReset:true});
  }}>
    <SheetContent title={skill?.name ?? t('know.memory.skills')} description={skill?.description}
      bodyClassName="overscroll-contain" onCloseAutoFocus={event => {
        const row = document.getElementById('skill-row-' + slug);
        if (row) { event.preventDefault(); row.focus(); }
      }}>
      {error && <Problem role="alert">{error.message}</Problem>}
      {catalog.isPending && <Note role="status">{t('common.loading')}</Note>}
      {catalog.isSuccess && !skill && <Note>{t('proj.collab.skillMissing')}</Note>}
      {skill && <>
        <p className="mb-4 flex flex-wrap items-baseline gap-2 text-xs text-muted-foreground">
          <Mono className="break-all">{skill.rel_path}</Mono>
          <span>{t('proj.collab.skillBytes', {bytes:skill.bytes})}</span>
        </p>
        {projects.data && machines.data && <BindingEditor key={JSON.stringify(skill.binding)} skill={skill}
          projects={projects.data} machines={machines.data.machines} onSaved={message => {
            setNotice(message);
            void invalidateDomains(client, ['knowledge']);
          }} />}
        {notice && <Note role="status" className="mt-2 text-xs">{notice}</Note>}
        <section className="mt-5 min-w-0">
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('proj.collab.skillPreview')}</h3>
          <Markdown text={skill.body}/>
        </section>
      </>}
    </SheetContent>
  </Sheet>;
}
