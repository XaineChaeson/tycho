import { useQuery } from '@tanstack/react-query';
import { poolIsEmpty } from '@shared/node-pools.ts';
import { useState } from 'react';
import { Field } from '@/components/bits';
import { Dialog, DialogContent, DialogActions } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { projectsQuery } from '@/lib/queries';
import type { NodePool } from '@/lib/types';
import { V1Button } from '../primitives';

export function PoolManagement({ pool, refresh }: { pool?: NodePool; refresh(): Promise<void> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [description, setDescription] = useState('');
  const [cap, setCap] = useState('');
  const [allowed, setAllowed] = useState<string[] | null>(null);
  const [token, setToken] = useState('');
  const [operation, setOperation] = useState<'rotate' | 'revoke' | 'deletePool' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const agents = useQuery({ ...projectsQuery, enabled: open });
  const title = t(pool ? 'w3b.compute.editPool' : 'w3b.compute.newPool');
  const endpoint = '/api/pools' + (pool ? '/' + encodeURIComponent(pool.id) : '');
  function start() {
    setDescription(pool?.description ?? '');
    setName(pool?.name ?? ''); setId(pool?.id ?? ''); setCap(String(pool?.max_nodes ?? ''));
    setAllowed(pool?.project_ids ?? null); setOperation(null); setToken(''); setError(''); setOpen(true);
  }
  async function save() {
    setBusy(true); setError('');
    try {
      const body = { name: name.trim(), description: description.trim() || null, max_nodes: cap === '' ? null : Number(cap), project_ids: allowed };
      if (pool) await put(endpoint, body);
      else {
        const answer = await post<{ token: string }>(endpoint, { ...body, id: id.trim() });
        setToken(answer.token);
      }
      await refresh();
      if (pool) setOpen(false);
    } catch (err) { setError(messageOf(err)); }
    finally { setBusy(false); }
  }
  async function confirm() {
    setBusy(true); setError('');
    try {
      if (operation === 'rotate') setToken((await post<{ token: string }>(endpoint + '/token/rotate', {})).token);
      if (operation === 'revoke') { await del(endpoint + '/token'); setToken(''); }
      if (operation === 'deletePool') { await del(endpoint + '?empty=1'); setOpen(false); }
      await refresh();
    } catch (err) { setError(messageOf(err)); }
    finally { setOperation(null); setBusy(false); }
  }
  return <>
    <V1Button size="xs" variant="secondary" onClick={start}>{title}</V1Button>
    <Dialog open={open} onOpenChange={v => { if (!busy) { setOpen(v); setToken(''); } }}>
      {open && <DialogContent title={operation ? t('w3b.compute.' + operation) : title} description={pool?.name ?? ''}>
        {operation ? <>
          <p>{operation === 'deletePool' ? t('w3b.compute.deletePoolDesc') : t('w3b.compute.tokenImpact')}</p>
          <DialogActions>
            <V1Button disabled={busy} onClick={() => setOperation(null)}>{t('common.cancel')}</V1Button>
            <V1Button variant="danger-solid" disabled={busy} onClick={() => void confirm()}>{t('w3b.compute.' + operation)}</V1Button>
          </DialogActions>
        </> : (
        <form className="grid gap-3" onSubmit={e => { e.preventDefault(); void save(); }}>
          {!pool && <label>{t('w3b.compute.poolId')}<Input required value={id} onChange={e => setId(e.target.value)} /></label>}
          <label>{t('w3b.compute.poolName')}<Input required value={name} onChange={e => setName(e.target.value)} /></label>
          <label>{t('w3b.compute.poolDescription')}<textarea rows={3} className="mt-1 block w-full resize-y rounded-md border border-input px-3 py-2" value={description} onChange={e => setDescription(e.target.value)} /></label>
          <label>{t('w3b.compute.maxNodes')}<Input type="number" min={1} value={cap} onChange={e => setCap(e.target.value)} /></label>
          <fieldset className="grid gap-2"><legend>{t('w3b.compute.scope')}</legend>
            <label><input type="radio" checked={allowed === null} onChange={() => setAllowed(null)} /> {t('w3b.compute.allAgents')}</label>
            <label><input type="radio" checked={allowed !== null} onChange={() => setAllowed([])} /> {t('w3b.compute.limited')}</label>
            {allowed && agents.data?.map(agent => <label key={agent.id}><input type="checkbox" checked={allowed.includes(agent.id)} onChange={e => setAllowed(e.target.checked ? [...allowed, agent.id] : allowed.filter(i => i !== agent.id))} /> {agent.name}</label>)}
            {allowed?.length === 0 && <p>{t('w3b.compute.emptyProject')}</p>}
          </fieldset>
          {pool && <div className="flex flex-wrap gap-2">{(['rotate', 'revoke', 'deletePool'] as const).map(action =>
            <V1Button key={action} type="button" size="xs" disabled={busy || (action === 'deletePool' && !poolIsEmpty(pool)) || (action === 'revoke' && !pool.has_token)} onClick={() => setOperation(action)}>{t('w3b.compute.' + action)}</V1Button>)}</div>}
          {token && <Field label={t('w3b.compute.token')}><code className="break-all select-all">{token}</code></Field>}
          {error && <p role="alert">{error}</p>}
          <DialogActions><V1Button type="button" onClick={() => { setOpen(false); setToken(''); }}>{t('common.close')}</V1Button>
            <V1Button type="submit" variant="primary" disabled={busy || (!pool && Boolean(token)) || allowed?.length === 0}>{t('common.save')}</V1Button></DialogActions>
        </form>)}
      </DialogContent>}
    </Dialog>
  </>;
}
