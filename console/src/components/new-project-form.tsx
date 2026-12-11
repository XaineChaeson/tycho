import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { Field, Problem } from './bits';
import { NewProjectOptions } from './new-project-options';
import { Button } from './ui/button';
import { DialogActions } from './ui/dialog';
import { Input, Textarea } from './ui/input';
import { api, messageOf, post } from '@/lib/api';
import { readPreferences, rememberPreferenceDraft, writePreferences, preferenceOperationKey } from '@/lib/assistant-preferences';
import { useI18n } from '@/lib/i18n';
import { newProjectBody, type NewProjectDraft } from '@/lib/projects';
import { accountsQuery, projectsQuery } from '@/lib/queries';
import type { Project, ProjectLead } from '@/lib/types';

const BLANK: NewProjectDraft = {name:'', category:'', sources:[], machines:[], spawnMachines:false};

export function NewProjectForm({onMade, saving, setSaving}: {
  onMade: (project: Project) => void; saving: boolean; setSaving: (busy: boolean) => void;
}) {
  const {t} = useI18n();
  const client = useQueryClient();
  const {data: accounts} = useQuery(accountsQuery);
  const [draft, setDraft] = useState<NewProjectDraft>(BLANK);
  const [preference, setPreference] = useState('');
  const [lead, setLead] = useState('');
  const [made, setMade] = useState<Project | null>(null);
  const [error, setError] = useState<string | null>(null);
  const operation = useRef('');
  const noRouter = accounts && !accounts.accounts.some(login => login.can_route && login.signed_in) && !accounts.machines.find(m => m.id === accounts.host_machine)?.logins?.some(l => l.configured && l.can_route && l.signed_in);
  async function create() {
    if (saving) return;
    setSaving(true);
    setError(null);
    let project = made;
    try {
      if (!project) {
        ({project} = await post<{project:Project}>('/api/projects', newProjectBody(draft)));
        setMade(project);
        void client.invalidateQueries({ queryKey: projectsQuery.queryKey });
      }
      if (preference.trim()) rememberPreferenceDraft(project.id, preference);
      if (lead.trim()) {
        const path = '/api/projects/' + encodeURIComponent(project.id) + '/leads';
        // A lost creation response must not create a second lead on retry.
        const exists = made && (await api<{leads: ProjectLead[]}>(path)).leads.some(l => l.name === lead.trim());
        if (!exists) await post(path, {name:lead.trim()});
        setLead('');
      }
      if (preference.trim()) {
        const access = await readPreferences(client, project.id);
        if (!access.target) throw new Error(access.problem);
        if (access.target.page && access.target.page.body !== preference) throw new Error(t('proj.pref.existing'));
        if (!access.target.page) {
          operation.current ||= preferenceOperationKey();
          await writePreferences(access.target, preference, operation.current);
        }
      }
      rememberPreferenceDraft(project.id, null);
      onMade(project);
    } catch (reason) {
      const detail = messageOf(reason);
      setError(project ? t('proj.pref.createdError', {name:project.name, detail}) : detail);
    } finally { setSaving(false); }
  }
  return <form className="grid gap-4" onSubmit={e=>{e.preventDefault(); void create();}}>
    <Field label={t('proj.pref.name')} htmlFor="new-project-name">
      <Input id="new-project-name" name="name" required autoFocus placeholder={t('proj.pref.nameExample')}
        readOnly={Boolean(made)} disabled={saving} value={draft.name} onChange={e=>setDraft({...draft,name:e.target.value})}/>
    </Field>
    <Field label={t('proj.pref.prompt')} htmlFor="new-project-preference">
      <Textarea id="new-project-preference" name="preference" rows={3} className="max-h-52 resize-y"
        placeholder={t('proj.pref.example')} disabled={saving} value={preference} onChange={e=>{
          setPreference(e.target.value); operation.current='';
          if (made) rememberPreferenceDraft(made.id,e.target.value);
        }}/>
    </Field>
    {!made && <NewProjectOptions draft={draft} onChange={setDraft} lead={lead} onLeadChange={setLead} disabled={saving}/>}
    {made && lead && <Field label={t('v1b3.agentSettings.leadsNameLabel')} htmlFor="new-project-lead">
      <Input id="new-project-lead" name="lead" value={lead} disabled={saving} onChange={e=>setLead(e.target.value)}/>
    </Field>}
    {noRouter && <p className="text-xs text-muted-foreground">{t('proj.pref.loginMissing')}{' '}
      <Link className="text-primary underline" to="/compute?tab=accounts" target="_blank" rel="noreferrer">{t('proj.pref.loginLink')}</Link></p>}
    {error && <Problem role="alert">{error}</Problem>}
    <DialogActions>
      {made && <Button disabled={saving} onClick={()=>onMade(made)}>{t('proj.pref.openChat')}</Button>}
      <Button type="submit" variant="primary" disabled={saving || !draft.name.trim()}>
        {saving ? t('common.saving') : made ? t('proj.pref.retry') : t('proj.new.create')}
      </Button>
    </DialogActions>
  </form>;
}
