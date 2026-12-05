// 跨项目问询 (docs/design/project-sessions.md §4): the one place the owner says which projects may
// ask each other read-only, and whether any may at all. It is no item of the settings list — it
// is one document, read and written whole — so it stands beside the other integrations, with the
// same read/write shape as GitHubSetup and the same single-save feel as the IM panel.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { projectAskPolicyOf, PROJECT_ASK_MODES } from '@shared/triggers.ts';
import type { ProjectAskMode, ProjectAskPolicy } from '@shared/triggers.ts';
import { Note, Problem } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/segmented';
import { Option, Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PROJECT_ASK, projectAskQuery } from '@/lib/queries';
import type { ProjectAskConfig } from '@/lib/types';

const MODE_LABEL_KEYS: Record<ProjectAskMode, string> = {
  allowlist: 'set.ask.modeAllowlist',
  all_projects: 'set.ask.modeAll',
};

export function ProjectAskSettings() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data, isPending, error } = useQuery(projectAskQuery);
  // What the owner has edited but not saved. Null means "as the service has it": the block reads
  // the answer again after a save, and a page opened while it arrives shows the service's copy.
  const [draft, setDraft] = useState<ProjectAskPolicy | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const projects = data?.projects ?? [];
  const policy: ProjectAskPolicy | null = draft ?? (data ? { enabled: data.enabled, mode: data.mode, pairs: data.pairs } : null);

  const edit = (patch: Partial<ProjectAskPolicy>): void => {
    if (!policy) return;
    setFailure(null);
    setSaved(false);
    setDraft({ ...policy, ...patch });
  };
  const setPair = (index: number, side: 'from' | 'to', value: string): void => {
    if (!policy) return;
    edit({ pairs: policy.pairs.map((pair, at) => (at === index ? { ...pair, [side]: value } : pair)) });
  };

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!policy) return;
    // An untouched row just added is dropped; a half-filled one, a pair that asks itself and
    // anything else the service would refuse is caught here, by the service's own reading.
    const pairs = policy.pairs.filter((pair) => pair.from !== '' || pair.to !== '');
    const { policy: checked, problem } = projectAskPolicyOf({ enabled: policy.enabled, mode: policy.mode, pairs });
    if (problem !== null) {
      setFailure(problem);
      return;
    }
    setFailure(null);
    setSaving(true);
    try {
      const answer = await put<ProjectAskConfig>('/api/settings/project-ask', checked);
      queryClient.setQueryData(PROJECT_ASK, answer);
      await queryClient.invalidateQueries({ queryKey: PROJECT_ASK });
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
    return <Problem role="alert">{error ? messageOf(error) : t('set.ask.readFailed')}</Problem>;
  }

  return (
    <section aria-label={t('set.ask.blockAria')} className="mt-1">
      <Note className="mb-4">{t('set.ask.hint')}</Note>
      <form onSubmit={(event) => void save(event)} className="grid gap-4 rounded-xl bg-raised p-4 shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <strong className="text-sm font-semibold">{t('set.ask.enabledLabel')}</strong>
            <Note className="mt-0.5 text-xs">{t('set.ask.enabledHint')}</Note>
          </div>
          <Switch aria-label={t('set.ask.enabledLabel')} disabled={saving} checked={policy.enabled} onCheckedChange={(on) => edit({ enabled: on })} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <strong className="text-sm font-semibold">{t('set.ask.modeLabel')}</strong>
            <Note className="mt-0.5 text-xs">{t('set.ask.modeHint')}</Note>
          </div>
          <Segmented
            label={t('set.ask.modeLabel')}
            value={policy.mode}
            disabled={saving}
            options={PROJECT_ASK_MODES.map((mode) => ({ value: mode, label: t(MODE_LABEL_KEYS[mode]) }))}
            onChange={(mode) => edit({ mode })}
          />
        </div>
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-sm font-semibold">{t('set.ask.pairsLabel')}</strong>
            <Button type="button" size="sm" variant="secondary" disabled={saving} onClick={() => edit({ pairs: [...policy.pairs, { from: '', to: '' }] })}>
              <Plus className="size-3.5" aria-hidden="true" />
              {t('set.ask.addPair')}
            </Button>
          </div>
          <Note className="mt-0.5 text-xs">{t('set.ask.pairsHint')}</Note>
          {policy.pairs.length === 0 ? (
            <Note className="mt-2 text-xs">{t('set.ask.noPairs')}</Note>
          ) : (
            <ul className="mt-2 grid gap-2">
              {policy.pairs.map((pair, index) => (
                <li key={index} className="flex flex-wrap items-center gap-2">
                  <Select
                    aria-label={t('set.ask.fromAria', { index: index + 1 })}
                    wrapperClassName="min-w-32 flex-1"
                    className="w-full"
                    value={pair.from}
                    disabled={saving}
                    onChange={(event) => setPair(index, 'from', event.target.value)}
                  >
                    <Option value="">{t('set.ask.pickProject')}</Option>
                    {projects.map((project) => <Option key={project.id} value={project.id}>{project.name}</Option>)}
                  </Select>
                  <span className="flex-none text-xs text-muted-foreground">{t('set.ask.arrow')}</span>
                  <Select
                    aria-label={t('set.ask.toAria', { index: index + 1 })}
                    wrapperClassName="min-w-32 flex-1"
                    className="w-full"
                    value={pair.to}
                    disabled={saving}
                    onChange={(event) => setPair(index, 'to', event.target.value)}
                  >
                    <Option value="">{t('set.ask.pickProject')}</Option>
                    {projects.map((project) => <Option key={project.id} value={project.id}>{project.name}</Option>)}
                  </Select>
                  <Button type="button" variant="ghost" size="sm" aria-label={t('set.ask.removePair', { index: index + 1 })} disabled={saving} onClick={() => edit({ pairs: policy.pairs.filter((_, at) => at !== index) })}>
                    <X className="size-3.5" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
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
