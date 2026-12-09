import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, GitBranch, Globe, MessagesSquare, Radio, UsersRound, Webhook } from 'lucide-react';
import { Link, useSearchParams } from 'react-router';
import { GitHubSetup, githubStatusQuery } from '@/components/github-setup';
import { formatTime } from '@shared/time.ts';
import { gatewayNote } from '@shared/labels.ts';
import { channelForSetting } from '@/lib/setting-destination';
import { messageOf } from '@/lib/api';
import { useLiveState } from '@/lib/live-context';
import { useI18n } from '@/lib/i18n';
import { imGroupsQuery, inboundQuery, settingsQuery, stateQuery } from '@/lib/queries';
import { GroupBindings } from './group-bindings';
import { InboundConnections } from './inbound-connections';
import { MessagingConnection } from './messaging-connection';
import { SettingList } from './setting-list';
import { humanizeDisplayPath } from '../primitives';

export function formatLinkDisconnectStatus(
  connected: boolean,
  lastReceivedAt: string | null | undefined,
  nextRetryAt: string | null | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (connected) return t('v1b3.system.linkConnected');
  const base = lastReceivedAt
    ? t('v1b3.system.linkDisconnected', { at: formatTime(lastReceivedAt) })
    : t('v1b3.system.linkDisconnectedNever');
  // Append next attempt strictly when an explicit backoff timestamp is provided.
  return nextRetryAt
    ? `${base}${t('v1b3.system.linkNextRetry', { at: formatTime(nextRetryAt) })}`
    : base;
}

function GatewayConnection() {
  const {t} = useI18n();
  const {data, error} = useQuery(settingsQuery);
  return <div>
    {error && <p role="alert">{messageOf(error)}</p>}
    {data && <SettingList settings={data.settings.filter(item => channelForSetting(item.key) === 'gateway')}
      groupOf={() => t('systemSections.networkSettings')} />}
  </div>;
}

export function SystemChannelsTab() {
  const {t} = useI18n();
  const [params] = useSearchParams();
  const selected = channelForSetting(params.get('setting') ?? '') ?? params.get('connection');
  const {data: service, error: serviceError} = useQuery(stateQuery);
  const {data: github, error: githubError} = useQuery(githubStatusQuery);
  const {data: inbound, error: inboundError} = useQuery(inboundQuery);
  const {data: groups, error: groupsError} = useQuery(imGroupsQuery);
  const unknown = t('w3b.system.unverified');
  const live = useLiveState();
  const wecom = service?.channels?.wecom;
  const weixin = service?.channels?.weixin;
  const gateway = service?.gateway;
  const rows = [
    {id:'wecom', label:t('systemSections.wecom'), icon:MessagesSquare,
      status:wecom ? wecom.error || t(wecom.connected ? 'set.connected' : 'set.wx.state.disconnected') : wecom === null ? t('core.health.wecomUnconfigured') : unknown,
      error:serviceError, body:<MessagingConnection key="wecom" channel="wecom" />},
    {id:'weixin', label:t('systemSections.weixin'), icon:Radio,
      status:weixin ? weixin.error || t('set.wx.state.' + weixin.state) : unknown,
      error:serviceError, body:<MessagingConnection key="weixin" channel="weixin" />},
    {id:'inbound', label:t('systemSections.inbound'), icon:Webhook,
      status:inbound ? t('systemSections.sources', {count:inbound.sources.length}) : unknown,
      error:inboundError, body:<InboundConnections />},
    {id:'github', label:'GitHub', icon:GitBranch, status:github?.connection
      ? '@' + github.connection.login : github ? t('v1b3.system.githubDisconnected') : unknown,
      error:githubError, body:<GitHubSetup />},
    {id:'gateway', label:t('w3b.system.remote'), icon:Globe,
      status:gateway ? gatewayNote(gateway)?.text || t('core.health.gatewayOff') : unknown,
      error:serviceError, body:<GatewayConnection />},
    {id:'groups', label:t('systemSections.groups'), icon:UsersRound,
      status:groups ? t('systemSections.bindings',{count:groups.bindings.length}) : unknown,
      error:groupsError, body:<GroupBindings />},
  ];
  const active = rows.find(row => row.id === selected);
  return <div data-slot="v1-system-channels" className="min-w-0">
    {active ? <div className="grid min-w-0 gap-5">
      <Link to="/system/channels" className="inline-flex items-center gap-1.5 justify-self-start text-xs font-medium text-muted-foreground hover:text-foreground">
        <ArrowLeft aria-hidden="true" className="size-3.5" />{t('systemSections.allConnections')}
      </Link>
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border pb-3">
        <h3 className="text-base font-semibold">{active.label}</h3>
        <span className="text-xs text-muted-foreground wrap-anywhere">{active.error ? messageOf(active.error) : humanizeDisplayPath(active.status)}</span>
      </div>
      {active.body}
    </div> : <>
      <ul aria-label={t('systemSections.allConnections')} className="divide-y divide-border border-y border-border">
        {rows.map(({id,label,icon:Icon,status,error}) => <li key={id}>
          <Link to={'?connection=' + id} className="group grid min-w-0 no-underline grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-4 text-sm hover:bg-muted/50 sm:grid-cols-[auto_minmax(7rem,1fr)_minmax(6rem,auto)_auto]">
            <Icon aria-hidden="true" className="row-span-2 ml-1 size-4 text-muted-foreground sm:row-span-1" />
            <span className="font-medium">{label}</span>
            <span className="col-start-2 row-start-2 text-xs text-muted-foreground wrap-anywhere sm:col-start-3 sm:row-start-1 sm:text-right">
              {humanizeDisplayPath(error ? messageOf(error) : status)}
            </span>
            <ChevronRight aria-hidden="true" className="col-start-3 row-span-2 row-start-1 mr-1 size-4 text-muted-foreground group-hover:text-foreground sm:col-start-4 sm:row-span-1" />
          </Link>
        </li>)}
      </ul>
      <p className="mt-4 text-xs text-muted-foreground">{t('v1b3.system.linkEventStream')} · {formatLinkDisconnectStatus(live.connected, live.lastUpdate ? new Date(live.lastUpdate).toISOString() : null, null, t)}</p>
    </>}
  </div>;
}
