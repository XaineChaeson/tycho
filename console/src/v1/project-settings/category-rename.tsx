import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { post, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { V1Button, V1ConfirmDialog } from '../primitives';

export function CategoryRename({ category }: { category: string }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const to = target?.trim();
  async function rename() {
    if (!to || to === category || busy) return;
    setBusy(true);
    try {
      await post('/api/projects/categories/rename', { from: category, to });
      await invalidateDomains(client, ['projects']);
      setTarget(null);
    } catch (err) { setError(messageOf(err)); }
    finally { setBusy(false); }
  }
  return <>
    <V1Button size="xs" variant="ghost" onClick={() => { setError(null); setTarget(category); }}>{t('w3b.agent.categoryRename')}</V1Button>
    <V1ConfirmDialog open={target !== null} title={t('w3b.agent.categoryRename')} busy={busy} error={error}
      description={t('w3b.agent.categoryImpact', {from: category, to: to || '…'})}
      confirmLabel={t('w3b.agent.renameConfirm')} confirmDisabled={!to || to === category}
      onClose={()=>setTarget(null)} onConfirm={rename}>
      <label className="grid gap-1 text-xs">{t('w3b.agent.categoryNew')}
        <input className="rounded border px-2 py-1.5" value={target ?? ''} onChange={e=>setTarget(e.target.value)}/>
      </label>
    </V1ConfirmDialog>
  </>;
}
