// Console v1 route tree (mounted lazily at `/v1/*` from `console/src/app.tsx`).
// Exclusive feature directories allow Batch 2/3 PRs to replace each view without editing this file.
import './tokens.css';
import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { useI18n } from '@/lib/i18n';
import V1DispatchPage from './dispatch/index.tsx';
import V1ProjectFilesPage from './files/index.tsx';
import { V1ProjectWorkspace } from './project-workspace.tsx';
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

export default function V1Routes() {
  return (
    <Routes>
      <Route element={<V1Shell />}>
        <Route index element={<Navigate replace to="/v1/dispatch" />} />
        <Route path="dispatch" element={<V1DispatchPage />} />
        <Route path="inbox" element={<LazySlot><V1InboxPage /></LazySlot>} />
        <Route path="wiki" element={<LazySlot><V1WikiPage /></LazySlot>} />
        <Route path="compute" element={<LazySlot><V1ComputePage /></LazySlot>} />
        <Route path="system/:tab?" element={<LazySlot><V1SystemPage /></LazySlot>} />

        <Route path="projects/:id" element={<V1ProjectWorkspace />}>
          <Route index element={<Navigate replace to="chat" />} />
          <Route path="chat" element={<LazySlot><V1ChatPage /></LazySlot>} />
          <Route path="work" element={<LazySlot><V1WorkPage /></LazySlot>} />
          <Route path="files" element={<V1ProjectFilesPage />} />
          <Route path="wiki" element={<LazySlot><V1ProjectWikiRoomPage /></LazySlot>} />
          <Route path="settings" element={<LazySlot><V1ProjectSettingsPage /></LazySlot>} />
          <Route path="*" element={<Navigate replace to="chat" />} />
        </Route>

        <Route path="*" element={<Navigate replace to="/v1/dispatch" />} />
      </Route>
    </Routes>
  );
}
