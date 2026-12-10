// Tycho Console v1.0 canonical route tree (default `/` root entry).
// Canonical top-level routes:
//   - `/dispatch` (default home), `/inbox`, `/wiki`, `/compute`, `/system/:tab?`
//   - `/agents/:id/{chat,work,files,wiki,settings}`
// Full `<Navigate replace>` compatibility redirects are preserved for both `#/v1/*` preview
// bookmarks and every classic bookmark (`/projects/:id/*`, `/task/:id`, `/work/:id`,
// `/machines`, `/accounts`, `/decisions`, `/usage`, `/inbound`, `/skills`, `/roles`,
// `/settings/:place`, `/legacy`) without dropping query parameters.
import { settingDestination } from '@/lib/setting-destination';
import { lazy, Suspense, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { createRoutesFromElements, Navigate, Route, useLocation, useParams, useRouteError } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { resolveLogicalAccounts } from '@/lib/logical-accounts';
import { useLive } from '@/lib/live-context';
import { accountsQuery, approvalsQuery, conversationMetaQuery, overviewQuery, projectTeamQuery, settingsQuery, taskQuery, tasksQuery, wikiQuery } from '@/lib/queries';
import { fileCatalogPages } from './files/use-file-catalog.ts';
import { V1AgentWorkspace } from './agent-workspace.tsx';
import V1DispatchPage from './dispatch/index.tsx';
import { V1Shell } from './shell.tsx';

const chunks = {
  files: () => import('./files/index.tsx'),
  chat: () => import('./chat/index.tsx'),
  work: () => import('./work/index.tsx'),
  schedule: () => import('./schedule/global.tsx'),
  inbox: () => import('./inbox/index.tsx'),
  wiki: () => import('./wiki/index.tsx'),
  skills: () => import('./wiki/skills-page.tsx'),
  legacy: () => import('./chat/legacy.tsx'),
  compute: () => import('./compute/index.tsx'),
  system: () => import('./system/index.tsx'),
  settings: () => import('./project-settings/index.tsx'),
};
const V1ProjectFilesPage = lazy(chunks.files);
const V1ChatPage = lazy(chunks.chat);
const GlobalSchedulePage = lazy(async () => ({ default: (await chunks.schedule()).GlobalSchedulePage }));
const AgentSchedulePage = lazy(async () => ({ default: (await import('./schedule/agent.tsx')).AgentSchedulePage }));
const V1WorkPage = lazy(chunks.work);
const V1InboxPage = lazy(chunks.inbox);
const V1WikiPage = lazy(chunks.wiki);
const SkillsPage = lazy(async () => ({ default: (await chunks.skills()).V1SkillsPage }));
const LegacyConversation = lazy(chunks.legacy);
const V1ProjectWikiRoomPage = lazy(async () => ({ default: (await chunks.wiki()).V1ProjectWikiRoomPage }));
const V1ComputePage = lazy(chunks.compute);
const V1SystemPage = lazy(chunks.system);
const V1ProjectSettingsPage = lazy(chunks.settings);

function prefetchRoute(client: QueryClient, href: string): void {
  const { pathname, searchParams } = new URL(href, location.origin);
  const [, area, encodedProject, tab] = pathname.split('/');
  const view = area === 'agents' ? tab : area;
  if (!view) return;
  if (Object.hasOwn(chunks, view)) void chunks[view as keyof typeof chunks]().catch(() => undefined);
  if (area === 'agents' && encodedProject) {
    const project = decodeURIComponent(encodedProject);
    if (tab === 'chat') {
      const lead = searchParams.get('lead');
      void client.prefetchQuery(conversationMetaQuery(project, lead === 'root' ? null : lead, searchParams.get('segment')));
      void client.prefetchQuery(projectTeamQuery(project));
    }
    if (tab === 'files') void client.prefetchInfiniteQuery(fileCatalogPages(project, 'all'));
  }
  if (view === 'work' || view === 'dispatch' || view === 'inbox') void client.prefetchQuery(tasksQuery);
  if (view === 'dispatch' || view === 'inbox') void client.prefetchQuery(overviewQuery);
  if (view === 'inbox') void client.prefetchQuery(approvalsQuery);
  if (area === 'wiki') void client.prefetchQuery(wikiQuery);
  if (view === 'compute') void client.prefetchQuery(accountsQuery);
  if (view === 'system' && encodedProject === 'settings') void client.prefetchQuery(settingsQuery);
  const task = searchParams.get('task') || searchParams.get('thread');
  if (task) void client.prefetchQuery(taskQuery(task));
}

const VALID_AGENT_TABS = new Set(['chat', 'work', 'schedule', 'files', 'wiki', 'settings']);
const VALID_GLOBAL_TOP = new Set(['dispatch', 'inbox', 'schedule', 'wiki', 'skills', 'compute', 'system']);

function LazySlot({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  return (
    <Suspense
      fallback={(
        <div role="status" className="flex min-h-0 flex-1 items-center justify-center text-xs text-[var(--fg-tertiary)]">
          {t('v1.shell.loadingView')}
        </div>
      )}
    >
      {children}
    </Suspense>
  );
}

function mergeSearch(existingSearch: string, extra: Record<string, string | null | undefined>): string {
  const next = new URLSearchParams(existingSearch);
  for (const [k, v] of Object.entries(extra)) {
    if (v != null && v !== '') next.set(k, v);
  }
  const qs = next.toString();
  return qs ? `?${qs}` : '';
}

function mapLegacyProjectTarget(id: string, rawSubpath: string, existingSearch: string): string {
  const firstSegment = rawSubpath.split('/').filter(Boolean)[0] ?? '';
  if (firstSegment === 'collaboration') {
    return `/agents/${encodeURIComponent(id)}/wiki${existingSearch}`;
  }
  if (firstSegment === 'triggers') {
    return `/agents/${encodeURIComponent(id)}/schedule${existingSearch}`;
  }
  const targetTab = VALID_AGENT_TABS.has(firstSegment) ? firstSegment : 'chat';
  return `/agents/${encodeURIComponent(id)}/${targetTab}${existingSearch}`;
}

function PreserveSearchRedirect({ to, extraParams }: { to: string; extraParams?: Record<string, string> }) {
  const location = useLocation();
  const search = extraParams ? mergeSearch(location.search, extraParams) : location.search;
  return <Navigate replace to={`${to}${search}`} />;
}

function ComputeRoute() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const rawTab = params.get('tab');
  const tab = rawTab === 'pools' || params.has('pool')
    ? 'pools'
    : rawTab ?? (params.has('machine') ? 'machines' : 'accounts');
  const account = tab === 'accounts' ? params.get('account') : null;
  const machine = tab === 'machines' || tab === 'pools' ? params.get('machine') : null;
  const pool = tab === 'pools' ? params.get('pool') : null;
  const { data } = useQuery({ ...accountsQuery, enabled: Boolean(account), refetchInterval: false });
  const accountKey = account && data && resolveLogicalAccounts(data).find(row => row.key === account || row.memberLoginIds.includes(account))?.key;
  const target = accountKey || machine || pool;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const view = root.current;
    if (!target || !view) return;
    const attributes = machine ? ['data-machine-id', 'data-pool-node'] : pool ? ['data-pool-id'] : ['data-account-key'];
    let found: HTMLElement | undefined;
    function locate() {
      const candidates = view!.querySelectorAll<HTMLElement>(attributes.map(attr => '[' + attr + ']').join(','));
      found = Array.from(candidates).find(el => attributes.some(attr => el.getAttribute(attr) === target));
      if (!found) return;
      found.tabIndex = -1;
      found.dataset.linkTarget = '';
      found.focus({ preventScroll: true });
      found.scrollIntoView({ block: 'center', inline: 'nearest' });
      observer.disconnect();
    }
    // The chunk and its rows can arrive separately. Stop observing as soon as the requested row exists.
    const observer = new MutationObserver(locate);
    observer.observe(view, { subtree: true, childList: true });
    locate();
    return () => {
      observer.disconnect();
      found?.removeAttribute('tabindex');
      found?.removeAttribute('data-link-target');
    };
  }, [target, machine, pool]);
  return <div ref={root} className="contents [&_[data-link-target]]:outline [&_[data-link-target]]:outline-1 [&_[data-link-target]]:-outline-offset-1 [&_[data-link-target]]:outline-[var(--fg-secondary)]">
    <V1ComputePage key={account || machine || pool || ''} />
  </div>;
}

const COMPUTE_SUBTABS = new Set(['accounts', 'slots', 'machines', 'pools', 'usage']);

// Compatibility bookmarks `#/compute/{accounts,slots,machines,pools,usage}` -> `#/compute?tab=...`
function LegacyComputeSubtabRedirect() {
  const { subtab = '' } = useParams();
  const location = useLocation();
  const normalized = subtab.trim().toLowerCase();
  if (!COMPUTE_SUBTABS.has(normalized) || normalized === 'accounts') {
    return <Navigate replace to={`/compute${location.search}`} />;
  }
  return <Navigate replace to={`/compute${mergeSearch(location.search, { tab: normalized })}`} />;
}

function LegacyMachinesRedirect() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const tab = params.has('pool') ? 'pools' : 'machines';
  return <Navigate replace to={`/compute${mergeSearch(location.search, { tab })}`} />;
}

function LegacyAccountRedirect() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const login = params.get('login') || params.get('account');
  if (login) {
    params.delete('login');
    params.set('tab', 'accounts');
    params.set('account', login);
  }
  return <Navigate replace to={{ pathname: '/compute', search: params.toString() }} />;
}

function GlobalWikiRoute() {
  const { search } = useLocation();
  if (new URLSearchParams(search).has('skill')) return <Navigate replace to={'/skills' + search} />;
  return <LazySlot><V1WikiPage /></LazySlot>;
}

function LegacyListRedirect({ area }: { area: 'work' | 'decisions' }) {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const id = params.get('id');
  const project = params.get('project');
  params.delete('id');
  params.delete('project');
  if (id) params.set(area === 'work' ? 'task' : 'item', area === 'work' ? id : 'decision:' + id);
  if (project) params.set('agent', project);
  if (area === 'work' && params.get('show') === 'ended') {
    params.delete('show');
    params.set('history', '1');
  }
  if (area === 'decisions' && params.get('filter') === 'open') params.set('filter', 'decisions');
  return <Navigate replace to={{ pathname: area === 'work' ? '/dispatch' : '/inbox', search: params.toString() }} />;
}

// Legacy `#/projects/:id/*` -> `#/agents/:id/{chat,work,files,wiki,settings}` preserving `?lead=`/`?file=`/etc.
function LegacyProjectRedirect() {
  const { id = '', '*': splat = '' } = useParams();
  const location = useLocation();
  return <Navigate replace to={mapLegacyProjectTarget(id, splat, location.search)} />;
}

// Legacy `#/task/:id` & `#/work/:id` -> `#/dispatch?task=:id` preserving existing params (`?run=`, etc.).
function LegacyTaskRedirect() {
  const { id = '' } = useParams();
  const location = useLocation();
  return <Navigate replace to={`/dispatch${mergeSearch(location.search, { task: id })}`} />;
}

// Legacy `#/settings/:place?` -> mapped v1 destination preserving search & highlighting specific setting keys.
function LegacySettingsRedirect() {
  const { place = '', '*': splat = '' } = useParams();
  const location = useLocation();
  const raw = [place, splat].filter(Boolean).join('/').trim();
  if (!raw) return <Navigate replace to={`/system/settings${location.search}`} />;
  if (raw === 'dispatch') return <Navigate replace to={`/compute${mergeSearch(location.search, { tab: 'slots' })}`} />;
  if (raw === 'inbound' || raw === 'channels' || raw === 'wecom' || raw === 'weixin') {
    return <PreserveSearchRedirect to="/system/channels" extraParams={raw === 'channels' ? undefined : { connection: raw }} />;
  }
  if (raw === 'upgrade' || raw === 'backup') return <Navigate replace to={`/system/maintenance${location.search}`} />;
  if (raw === 'health' || raw === 'doctor') {
    return <Navigate replace to={`/system${location.search}`} />;
  }
  return <Navigate replace to={settingDestination(raw, location.search)} />;
}

// Legacy `#/v1` and `#/v1/*` preview bookmarks -> canonical top-level routes preserving all query params.
function LegacyV1PrefixRedirect() {
  const { '*': splat = '' } = useParams();
  const location = useLocation();
  const segments = splat.split('/').filter(Boolean);
  if (segments.length === 0) {
    return <Navigate replace to={`/dispatch${location.search}`} />;
  }
  const [head, second, ...rest] = segments;
  if ((head === 'agents' || head === 'projects') && second) {
    return <Navigate replace to={mapLegacyProjectTarget(second, rest.join('/'), location.search)} />;
  }
  if (head === 'compute') {
    return <Navigate replace to={second ? `/compute/${second}${location.search}` : `/compute${location.search}`} />;
  }
  if (head === 'system') {
    return <Navigate replace to={second ? `/system/${second}${location.search}` : `/system${location.search}`} />;
  }
  if (head && VALID_GLOBAL_TOP.has(head)) {
    return <Navigate replace to={`/${head}${location.search}`} />;
  }
  return <Navigate replace to={`/dispatch${location.search}`} />;
}

function AgentScheduleRoute() {
  const { id = '' } = useParams();
  return <LazySlot><AgentSchedulePage projectId={id} /></LazySlot>;
}

function AgentSettingsRoute() {
  const { id = '' } = useParams();
  const params = new URLSearchParams(useLocation().search);
  if (params.get('section') === 'triggers') {
    params.delete('section');
    return <Navigate replace to={{ pathname: '/agents/' + encodeURIComponent(id) + '/schedule', search: params.toString() }} />;
  }
  const skill = params.get('skill');
  if (skill) return <Navigate replace to={'/skills?skill=' + encodeURIComponent(skill)} />;
  return <LazySlot><V1ProjectSettingsPage /></LazySlot>;
}

function AgentChatRedirect() {
  const { id = '' } = useParams();
  return <PreserveSearchRedirect to={`/agents/${encodeURIComponent(id)}/chat`} />;
}

function ReadyShell() {
  const client = useQueryClient();
  const live = useLive();
  const ready = useSyncExternalStore(live.subscribe, () => live.getState().subscriptionReady);
  const { t } = useI18n();
  useEffect(() => {
    if (!ready) return;
    const prepare = (event: Event) => {
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(link instanceof HTMLAnchorElement) || link.origin !== location.origin || link.pathname !== location.pathname
        || !link.hash.startsWith('#/') || link.hash === location.hash) return;
      if (event instanceof MouseEvent && event.relatedTarget instanceof Node && link.contains(event.relatedTarget)) return;
      prefetchRoute(client, link.hash.slice(1));
    };
    for (const type of ['focusin', 'pointerover', 'pointerdown', 'click']) document.addEventListener(type, prepare, true);
    return () => {
      for (const type of ['focusin', 'pointerover', 'pointerdown', 'click']) document.removeEventListener(type, prepare, true);
    };
  }, [client, ready]);
  if (!ready) return <div role="status" className="p-4 text-sm text-muted-foreground">{t('v1.shell.loadingView')}</div>;
  return <V1Shell />;
}

// Rendering failures belong to the console's localized error boundary.
function RouteError(): never {
  throw useRouteError();
}

export const consoleRoutes = createRoutesFromElements(
      <Route element={<ReadyShell />} errorElement={<RouteError />}>
        {/* Default root `/` -> Global Dispatch Command Center */}
        <Route index element={<PreserveSearchRedirect to="/dispatch" />} />

        {/* Canonical v1.0 global routes */}
        <Route path="dispatch" element={<V1DispatchPage />} />
        <Route path="schedule" element={<LazySlot><GlobalSchedulePage /></LazySlot>} />
        <Route path="inbox" element={<LazySlot><V1InboxPage /></LazySlot>} />
        <Route path="wiki" element={<GlobalWikiRoute />} />
        <Route path="compute" element={<LazySlot><ComputeRoute /></LazySlot>} />
        <Route path="compute/:subtab" element={<LegacyComputeSubtabRedirect />} />
        <Route path="system/:tab?" element={<LazySlot><V1SystemPage /></LazySlot>} />

        {/* Canonical v1.0 Personal Agent workspace routes */}
        <Route path="agents/:id" element={<V1AgentWorkspace />}>
          <Route index element={<AgentChatRedirect />} />
          <Route path="chat" element={<LazySlot><V1ChatPage /></LazySlot>} />
          <Route path="work" element={<LazySlot><V1WorkPage /></LazySlot>} />
          <Route path="schedule" element={<AgentScheduleRoute />} />
          <Route path="files" element={<LazySlot><V1ProjectFilesPage /></LazySlot>} />
          <Route path="wiki" element={<LazySlot><V1ProjectWikiRoomPage /></LazySlot>} />
          <Route path="settings" element={<AgentSettingsRoute />} />
          <Route path="*" element={<AgentChatRedirect />} />
        </Route>

        {/* Preview `#/v1` and `#/v1/*` compatibility aliases */}
        <Route path="v1" element={<LegacyV1PrefixRedirect />} />
        <Route path="v1/*" element={<LegacyV1PrefixRedirect />} />

        {/* Classic Console bookmark compatibility aliases (100% `<Navigate replace>`) */}
        <Route path="projects" element={<PreserveSearchRedirect to="/dispatch" />} />
        <Route path="projects/:id" element={<LegacyProjectRedirect />} />
        <Route path="projects/:id/*" element={<LegacyProjectRedirect />} />
        <Route path="task/:id" element={<LegacyTaskRedirect />} />
        <Route path="work" element={<LegacyListRedirect area="work" />} />
        <Route path="work/:id" element={<LegacyTaskRedirect />} />
        <Route path="decisions" element={<LegacyListRedirect area="decisions" />} />
        <Route path="machines" element={<LegacyMachinesRedirect />} />
        <Route path="accounts" element={<LegacyAccountRedirect />} />
        <Route path="usage" element={<PreserveSearchRedirect to="/compute" extraParams={{ tab: 'usage' }} />} />
        <Route path="inbound" element={<PreserveSearchRedirect to="/system/channels" extraParams={{ connection: 'inbound' }} />} />
        <Route path="skills" element={<LazySlot><SkillsPage /></LazySlot>} />
        <Route path="roles" element={<PreserveSearchRedirect to="/compute" extraParams={{ tab: 'slots' }} />} />
        <Route path="settings/:place?" element={<LegacySettingsRedirect />} />
        <Route path="settings/:place/*" element={<LegacySettingsRedirect />} />
        <Route path="legacy" element={<LazySlot><LegacyConversation /></LazySlot>} />

        <Route path="*" element={<Navigate replace to="/dispatch" />} />
      </Route>,
);
