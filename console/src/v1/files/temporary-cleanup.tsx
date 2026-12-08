import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { projectFilesQuery } from '@/lib/queries';
import type { ProjectFileSummary } from '@/lib/types';
import { V1Button, V1ConfirmDialog } from '../primitives';

export function TemporaryCleanup({ projectId, count, onMutated }: {
  projectId: string; count: number; onMutated: () => Promise<void>;
}) {
  const client = useQueryClient();
  const { t } = useI18n();
  const [targets, setTargets] = useState<ProjectFileSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const query = projectFilesQuery(projectId);
  async function prepare() {
    setBusy(true);
    setErrors([]);
    try {
      const { files } = await client.fetchQuery({ ...query, staleTime: 0 });
      setTargets(files.filter(file => file.is_ephemeral));
    } catch (err) { setErrors([messageOf(err)]); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!targets || busy) return;
    setBusy(true);
    const failures: string[] = [];
    for (const file of targets) {
      try {
        await del(`/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(file.id)}?only=ephemeral`);
      } catch (err) { failures.push(t('proj.files.uploadFileError', { name: file.name, reason: messageOf(err) })); }
    }
    setErrors(failures);
    setTargets(null);
    try { await Promise.all([onMutated(), client.invalidateQueries({ queryKey: query.queryKey })]); }
    finally { setBusy(false); }
  }
  return <>
    <V1Button size="xs" disabled={busy || count === 0} onClick={() => void prepare()}>{t('proj.files.clearAllTemp', { count })}</V1Button>
    {errors.map((error, index) => <p role="alert" className="text-xs" key={index}>{error}</p>)}
    {targets && <V1ConfirmDialog open title={t('proj.files.filterTemp')} description={t('proj.files.clearAllTemp', { count: targets.length })}
      confirmLabel={t('common.delete')} busy={busy} destructive onConfirm={remove} onClose={() => { if (!busy) setTargets(null); }}>
      <ul className="max-h-48 overflow-auto">{targets.map(file => <li key={file.id}>{file.name}</li>)}</ul>
    </V1ConfirmDialog>}
  </>;
}
