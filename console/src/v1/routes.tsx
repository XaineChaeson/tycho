// Tycho Console v1.0 canonical route tree (default `/` root entry).
// Canonical top-level routes:
//   - `/dispatch` (default home), `/inbox`, `/wiki`, `/compute`, `/system/:tab?`
//   - `/agents/:id/{chat,work,files,wiki,settings}`
// Full `<Navigate replace>` compatibility redirects are preserved for both `#/v1/*` preview
// bookmarks and every classic bookmark (`/projects/:id/*`, `/task/:id`, `/work/:id`,
// `/machines`, `/accounts`, `/decisions`, `/usage`, `/inbound`, `/skills`, `/roles`,
// `/settings/:place`, `/legacy`) without dropping query parameters.
import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { V1AgentWorkspace } from './agent-workspace.tsx';
import V1DispatchPage from './dispatch/index.tsx';
import V1ProjectFilesPage from './files/index.tsx';
import { V1Shell } from './shell.tsx';

const V1ChatPage = lazy(() => import('./chat/index.tsx'));
const V1WorkPage = lazy(() => import('./work/index.tsx'));
const V1InboxPage = lazy(() => import('./inbox/index.tsx'));
const V1WikiPage = lazy(() => import('./wiki/index.tsx'));
const V1ProjectWikiRoomPage = lazy(async () => {
  const mod = await import('./wiki/index.tsx');
  return { default: mod.V1ProjectWikiRoomPage };
});
const V1ComputePage = lazy(() => import('./compute/index.tsx'));
const V1SystemPage = lazy(() => import('./system/index.tsx'));
const V1ProjectSettingsPage = lazy(() => import('./project-settings/index.tsx'));

const VALID_AGENT_TABS = new Set(['chat', 'work', 'files', 'wiki', 'settings']);
const VALID_GLOBAL_TOP = new Set(['dispatch', 'inbox', 'wiki', 'compute', 'system']);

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
    return `/agents/${encodeURIComponent(id)}/work${mergeSearch(existingSearch, { view: 'timeline' })}`;
  }
  const targetTab = VALID_AGENT_TABS.has(firstSegment) ? firstSegment : 'chat';
  return `/agents/${encodeURIComponent(id)}/${targetTab}${existingSearch}`;
}

function PreserveSearchRedirect({ to, extraParams }: { to: string; extraParams?: Record<string, string> }) {
  const location = useLocation();
  const search = extraParams ? mergeSearch(location.search, extraParams) : location.search;
  return <Navigate replace to={`${to}${search}`} />;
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
    return <Navigate replace to={`/system/channels${location.search}`} />;
  }
  if (raw === 'health' || raw === 'upgrade' || raw === 'doctor' || raw === 'backup') {
    return <Navigate replace to={`/system${location.search}`} />;
  }
  return <Navigate replace to={`/system/settings${mergeSearch(location.search, { setting: raw })}`} />;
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
  if (head === 'system') {
    const tab = second && (second === 'channels' || second === 'inbound' || second === 'settings')
      ? (second === 'inbound' ? 'channels' : second)
      : '';
    return <Navigate replace to={tab ? `/system/${tab}${location.search}` : `/system${location.search}`} />;
  }
  if (head && VALID_GLOBAL_TOP.has(head)) {
    return <Navigate replace to={`/${head}${location.search}`} />;
  }
  return <Navigate replace to={`/dispatch${location.search}`} />;
}

export default function V1Routes() {
  return (
    <Routes>
      <Route element={<V1Shell />}>
        {/* Default root `/` -> Global Dispatch Command Center */}
        <Route index element={<PreserveSearchRedirect to="/dispatch" />} />

        {/* Canonical v1.0 global routes */}
        <Route path="dispatch" element={<V1DispatchPage />} />
        <Route path="inbox" element={<LazySlot><V1InboxPage /></LazySlot>} />
        <Route path="wiki" element={<LazySlot><V1WikiPage /></LazySlot>} />
        <Route path="compute" element={<LazySlot><V1ComputePage /></LazySlot>} />
        <Route path="system/:tab?" element={<LazySlot><V1SystemPage /></LazySlot>} />

        {/* Canonical v1.0 Personal Agent workspace routes */}
        <Route path="agents/:id" element={<V1AgentWorkspace />}>
          <Route index element={<PreserveSearchRedirect to="chat" />} />
          <Route path="chat" element={<LazySlot><V1ChatPage /></LazySlot>} />
          <Route path="work" element={<LazySlot><V1WorkPage /></LazySlot>} />
          <Route path="files" element={<V1ProjectFilesPage />} />
          <Route path="wiki" element={<LazySlot><V1ProjectWikiRoomPage /></LazySlot>} />
          <Route path="settings" element={<LazySlot><V1ProjectSettingsPage /></LazySlot>} />
          <Route path="*" element={<PreserveSearchRedirect to="chat" />} />
        </Route>

        {/* Preview `#/v1` and `#/v1/*` compatibility aliases */}
        <Route path="v1" element={<LegacyV1PrefixRedirect />} />
        <Route path="v1/*" element={<LegacyV1PrefixRedirect />} />

        {/* Classic Console bookmark compatibility aliases (100% `<Navigate replace>`) */}
        <Route path="projects" element={<PreserveSearchRedirect to="/dispatch" />} />
        <Route path="projects/:id" element={<LegacyProjectRedirect />} />
        <Route path="projects/:id/*" element={<LegacyProjectRedirect />} />
        <Route path="task/:id" element={<LegacyTaskRedirect />} />
        <Route path="work" element={<PreserveSearchRedirect to="/dispatch" />} />
        <Route path="work/:id" element={<LegacyTaskRedirect />} />
        <Route path="decisions" element={<PreserveSearchRedirect to="/inbox" />} />
        <Route path="machines" element={<PreserveSearchRedirect to="/compute" extraParams={{ tab: 'machines' }} />} />
        <Route path="accounts" element={<PreserveSearchRedirect to="/compute" />} />
        <Route path="usage" element={<PreserveSearchRedirect to="/compute" />} />
        <Route path="inbound" element={<PreserveSearchRedirect to="/system/channels" />} />
        <Route path="skills" element={<PreserveSearchRedirect to="/wiki" />} />
        <Route path="roles" element={<PreserveSearchRedirect to="/compute" extraParams={{ tab: 'slots' }} />} />
        <Route path="settings/:place?" element={<LegacySettingsRedirect />} />
        <Route path="settings/:place/*" element={<LegacySettingsRedirect />} />
        <Route path="legacy" element={<PreserveSearchRedirect to="/inbox" />} />

        <Route path="*" element={<Navigate replace to="/dispatch" />} />
      </Route>
    </Routes>
  );
}
