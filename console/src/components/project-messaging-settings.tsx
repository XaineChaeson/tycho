// 跨项目协作 (docs/design/project-sessions.md §4): the one place the owner says whether projects
// on this host may message each other, how far a thread may travel, and what each project lets
// in. It is no item of the settings list — it is one document, read and written whole — so it
// stands beside the other integrations, with the same read/write shape as GitHubSetup and the
// same single-save feel as the IM panel. The list of projects is a compact table, not a stack of
// cards: it stays scannable when the host holds many of them.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { PROJECT_MESSAGE_HOP_LIMIT, PROJECT_MESSAGE_INBOUNDS, projectMessagePolicyOf } from '@shared/triggers.ts';
import type { ProjectMessageInbound, ProjectMessagePolicy } from '@shared/triggers.ts';
import { Note, Problem, Rows } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { Option, Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PROJECT_MESSAGING, projectMessagingQuery } from '@/lib/queries';
import type { ProjectMessagingConfig } from '@/lib/types';

// The four inbound policies as the owner reads them. Shared with each project's own selector on
// its settings page, so one policy is never named two ways.
export const INBOUND_LABEL_KEYS: Readonly<Record<ProjectMessageInbound, string>> = {
  open: 'set.msg.inboundOpen',
  confirm: 'set.msg.inboundConfirm',
  read_only: 'set.msg.inboundReadOnly',
  off: 'set.msg.inboundOff',
};

const HOP_OPTIONS = Array.from({ length: PROJECT_MESSAGE_HOP_LIMIT }, (_, index) => String(index + 1));

export function ProjectMessagingSettings() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data, isPending, error } = useQuery(projectMessagingQuery);
  // What the owner has edited but not saved. Null means "as the service has it": the block reads
  // the answer again after a save, and a page opened while it arrives shows the service's copy.
  const [draft, setDraft] = useState<ProjectMessagePolicy | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const projects = data?.projects ?? [];
  const policy: ProjectMessagePolicy | null = draft ?? data?.policy ?? null;
  const inboundOf = (projectId: string): ProjectMessageInbound => policy?.projects[projectId] ?? 'open';

  const edit = (patch: Partial<ProjectMessagePolicy>): void => {
    if (!policy) return;
    setFailure(null);
    setSaved(false);
    setDraft({ ...policy, ...patch });
  };
  // `open` is what an unlisted project gets: writing it down would say nothing new, so the
  // service's own reading drops it and this one does the same.
  const setInbound = (projectId: string, inbound: ProjectMessageInbound): void => {
    if (!policy) return;
    const next = { ...policy.projects };
    if (inbound === 'open') delete next[projectId];
    else next[projectId] = inbound;
    edit({ projects: next });
  };

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!policy) return;
    // Anything the service would refuse is caught here, by the service's own reading.
    const { policy: checked, problem } = projectMessagePolicyOf({
      enabled: policy.enabled,
      maxHops: policy.maxHops,
      projects: policy.projects,
    });
    if (problem !== null) {
      setFailure(problem);
      return;
    }
    setFailure(null);
    setSaving(true);
    try {
      const answer = await put<ProjectMessagingConfig>('/api/settings/project-messaging', checked);
      queryClient.setQueryData(PROJECT_MESSAGING, answer);
      await queryClient.invalidateQueries({ queryKey: PROJECT_MESSAGING });
      setDraft(null);
      setSaved(true);
    } catch (err) {
      setFailure(messageOf(err));
    } finally {
      setSaving(false);
    }
  };

  if (isPending) return <Skeleton className="h-40 w-full" />;
  if (!policy) {
    return <Problem role="alert">{error ? messageOf(error) : t('set.msg.readFailed')}</Problem>;
  }

  return (
    <section aria-label={t('set.msg.blockAria')} className="mt-1">
      <Note className="mb-4">{t('set.msg.hint')}</Note>
      <form onSubmit={(event) => void save(event)} className="grid gap-4 rounded-xl bg-raised p-4 shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <strong className="text-sm font-semibold">{t('set.msg.enabledLabel')}</strong>
            <Note className="mt-0.5 text-xs">{t('set.msg.enabledHint')}</Note>
          </div>
          <Switch aria-label={t('set.msg.enabledLabel')} disabled={saving} checked={policy.enabled} onCheckedChange={(on) => edit({ enabled: on })} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <strong className="text-sm font-semibold">{t('set.msg.maxHopsLabel')}</strong>
            <Note className="mt-0.5 text-xs">{t('set.msg.maxHopsHint')}</Note>
          </div>
          <Segmented
            label={t('set.msg.maxHopsLabel')}
            value={String(policy.maxHops)}
            disabled={saving}
            options={HOP_OPTIONS.map((hop) => ({ value: hop, label: t('set.msg.hopOption', { count: Number(hop) }) }))}
            onChange={(hop) => edit({ maxHops: Number(hop) })}
          />
        </div>
        <div>
          <strong className="text-sm font-semibold">{t('set.msg.inboundLabel')}</strong>
          <Note className="mt-0.5 text-xs">{t('set.msg.inboundHint')}</Note>
          {projects.length === 0 ? (
            <Note className="mt-2 text-xs">{t('set.msg.noProjects')}</Note>
          ) : (
            <Rows className="mt-2">
              <ul className="divide-y divide-border">
                {projects.map((project) => (
                  <li key={project.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                    <span className="min-w-0 text-sm wrap-anywhere">{project.name}</span>
                    <Select
                      aria-label={t('set.msg.projectAria', { name: project.name })}
                      value={inboundOf(project.id)}
                      disabled={saving}
                      onChange={(event) => setInbound(project.id, event.target.value as ProjectMessageInbound)}
                    >
                      {PROJECT_MESSAGE_INBOUNDS.map((mode) => <Option key={mode} value={mode}>{t(INBOUND_LABEL_KEYS[mode])}</Option>)}
                    </Select>
                  </li>
                ))}
              </ul>
            </Rows>
          )}
        </div>
        {failure ? <Problem role="alert">{failure}</Problem> : null}
        <div className="flex items-center gap-2">
          <Button type="submit" variant="primary" disabled={saving}>{saving ? t('set.saving') : t('common.save')}</Button>
          {saved ? <span role="status" className="text-xs text-success-foreground">{t('common.saved')}</span> : null}
        </div>
      </form>
    </section>
  );
}
