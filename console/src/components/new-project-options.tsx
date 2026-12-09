import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Field } from './bits';
import { SourceEditor } from './source-list';
import { Checkbox, Choice } from './ui/checkbox';
import { Input } from './ui/input';
import { Switch } from './ui/switch';
import { useI18n } from '@/lib/i18n';
import { isPermanentActiveMachine } from '@/lib/machines';
import { projectCategories, withName, withoutName, type NewProjectDraft } from '@/lib/projects';
import { accountsQuery, projectsQuery } from '@/lib/queries';

export function NewProjectOptions({draft, onChange, lead, onLeadChange, disabled}: {
  draft: NewProjectDraft; onChange: (draft: NewProjectDraft) => void;
  lead: string; onLeadChange: (value: string) => void; disabled: boolean;
}) {
  const {t} = useI18n();
  const categoryListId = useId();
  const [expanded, setExpanded] = useState(false);
  const {data: options} = useQuery(accountsQuery);
  const {data: projects} = useQuery({...projectsQuery, enabled:expanded});
  const categories = projectCategories(projects ?? []);
  const machines = (options?.machines ?? []).filter(isPermanentActiveMachine).map(({uid, id}) => ({uid, name: id}));
  return <details className="border-y border-border" onToggle={event=>setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer py-3 text-sm font-medium">{t('proj.pref.addTools')}</summary>
    {expanded && <fieldset disabled={disabled} className="grid gap-4 pb-4">
      <legend className="sr-only">{t('proj.pref.addTools')}</legend>
      <Field label={t('proj.new.codeLabel')} hint={t('proj.new.codeHint', {hint: t('mach.source.hint')})}>
        <SourceEditor items={draft.sources} machines={machines} disabled={disabled} onChange={sources => onChange({...draft, sources})}/>
      </Field>
      <fieldset className="grid gap-2"><legend className="mb-1 text-sm font-medium">{t('proj.new.machinesAria')}</legend>
        <p className="text-xs text-muted-foreground">{t('proj.new.advancedHint')}</p>
        {machines.map(({uid, name}) => <Choice key={uid}><Checkbox checked={draft.machines.includes(uid)}
          onChange={e => onChange({...draft, machines: e.target.checked ? withName(draft.machines, uid) : withoutName(draft.machines, uid)})}/>
          {name}</Choice>)}
        <Choice><Switch aria-label={t('proj.new.spawnAria')} checked={draft.spawnMachines}
          onCheckedChange={spawnMachines => onChange({...draft, spawnMachines})}/>{t('proj.settings.spawnLabel')}</Choice>
      </fieldset>
      <Field htmlFor="new-project-lead" label={t('v1b3.agentSettings.leadsNameLabel')}>
        <Input id="new-project-lead" name="lead" value={lead} onChange={e=>onLeadChange(e.target.value)}/>
      </Field>
      <Field htmlFor="new-project-category" label={t('proj.form.categoryLabel')}>
        <Input id="new-project-category" name="category" list={categories.length ? categoryListId : undefined} maxLength={40}
          value={draft.category} onChange={e=>onChange({...draft, category:e.target.value})}/>
        {categories.length > 0 && <datalist id={categoryListId}>{categories.map(cat=><option key={cat} value={cat}/>)}</datalist>}
      </Field>
    </fieldset>}
  </details>;
}
