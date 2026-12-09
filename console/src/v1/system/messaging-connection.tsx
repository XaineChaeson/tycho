import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { WeixinSetup } from '@/components/weixin-setup';
import { messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { settingsQuery } from '@/lib/queries';
import type { WecomState } from '@/lib/types';
import { SettingList } from './setting-list';
import { V1Button } from '../primitives';

export function MessagingConnection({ channel }: { channel: 'wecom' | 'weixin' }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const {data: settingsPage, error: readError} = useQuery(settingsQuery);
  const settingsMap = new Map((settingsPage?.settings ?? []).map(setting => [setting.key, setting.value]));
  const [params] = useSearchParams();
  const marked = params.get('setting');
  const ready = Boolean(settingsPage);
  useEffect(() => {
    if (marked && ready) document.getElementById('setting-' + marked)?.focus();
  }, [marked, ready]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wecomSecret, setWecomSecret] = useState('');
  const [wecomDraft, setWecomDraft] = useState<Record<string,string>>({});
  const [handshake, setHandshake] = useState<string | null>(null);

  async function toggleSetting(key: string, nextValue: boolean): Promise<void> {
    if (busyKey) return;
    setBusyKey(`set:${key}`);
    setError(null);
    try {
      await put(`/api/settings/${encodeURIComponent(key)}`, { value: nextValue });
      await invalidateDomains(client, ['settings', 'state']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveWecomSecret(): Promise<void> {
    if (busyKey) return;
    setBusyKey('wecom:secret');
    setError(null);
    try {
      if (wecomSecret.trim()) {
        await put('/api/wecom/secret', { secret: wecomSecret.trim() });
        setWecomSecret('');
      }
      for (const key of ['wecom.owner', 'wecom.botId']) {
        const value = wecomDraft[key]?.trim();
        if (value === undefined) continue;
        if (value !== settingsMap.get(key)) await put(`/api/settings/${key}`, {value});
        setWecomDraft(current => {
          const next = {...current};
          delete next[key];
          return next;
        });
      }
    } catch (err) {
      setError(messageOf(err));
    } finally {
      await invalidateDomains(client, ['settings', 'state']);
      setBusyKey(null);
    }
  }

  async function handleReconnectWecom(): Promise<void> {
    if (busyKey) return;
    setBusyKey('wecom:reconnect');
    setError(null);
    try {
      const result = await post<{ wecom: WecomState }>('/api/wecom/reconnect', {});
      setHandshake(result.wecom.connected ? t('v1b3.system.linkConnected') : result.wecom.error || t('w3b.system.handshakePending'));
      await invalidateDomains(client, ['state']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  return <div className="grid gap-6" data-slot="v1-system-im">
    {readError && <p role="alert">{messageOf(readError)}</p>}
    {error && <p role="alert">{error}</p>}
    <section className="grid gap-2">
      <h3 className="text-sm font-semibold">{t('systemSections.capabilities')}</h3>
      {settingsPage?.settings.filter(item => item.key.startsWith('im.' + channel + '.')).map(item =>
        <label key={item.key} className="flex items-center justify-between gap-4 border-b border-border py-3">
          <span className="grid min-w-0 gap-1 text-sm"><strong className="font-medium">{item.title}</strong>
            <span className="text-xs text-muted-foreground">{item.help}</span></span>
          <input type="checkbox" id={'setting-' + item.key} checked={item.value === true}
            disabled={Boolean(busyKey)} onChange={event => void toggleSetting(item.key, event.target.checked)} />
        </label>)}
    </section>
    {channel === 'weixin' ? <WeixinSetup /> : <section className="grid gap-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{t('systemSections.credentials')}</h3>
        <V1Button size="sm" disabled={Boolean(busyKey) || Boolean(wecomSecret) || Object.keys(wecomDraft).length > 0}
          onClick={() => void handleReconnectWecom()}>{t('w3b.system.testHandshake')}</V1Button>
      </div>
      {handshake && <p role="status">{handshake}</p>}
      <form className="grid max-w-xl gap-3" onSubmit={event => { event.preventDefault(); void handleSaveWecomSecret(); }}>
        {['wecom.botId', 'wecom.owner'].map(key =>
          <label className="grid gap-1" key={key}>{settingsPage?.settings.find(item => item.key === key)?.title
            ?? t(key === 'wecom.botId' ? 'systemSections.botId' : 'systemSections.recipient')}
            <input id={'setting-' + key} name={key} disabled={Boolean(busyKey)} className="rounded border bg-background p-2"
              value={wecomDraft[key] ?? String(settingsMap.get(key) ?? '')}
              onChange={event => setWecomDraft({...wecomDraft, [key]:event.target.value})} />
          </label>)}
        <label className="grid gap-1">WeCom Secret
          <input type="password" disabled={Boolean(busyKey)} value={wecomSecret}
            onChange={event => setWecomSecret(event.target.value)} placeholder={t('set.wecom.secretPlaceholder')}
            name="wecom-secret" autoComplete="new-password" className="rounded border bg-background p-2" />
        </label>
        <V1Button type="submit" className="justify-self-start" size="sm" variant="primary"
          disabled={(!wecomSecret.trim() && !Object.keys(wecomDraft).length) || Boolean(busyKey)}>
          {t('common.save')}
        </V1Button>
      </form>
      {settingsPage && <SettingList settings={settingsPage.settings.filter(item => item.key === 'wecom.url')}
        groupOf={() => t('systemSections.networkSettings')} />}
    </section>}
  </div>;
}
