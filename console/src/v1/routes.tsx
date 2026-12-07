// Complete IA v2.1 route table for Console v1 (`#/v1/*`).
// Pre-wires every feature entry with `React.lazy` so PR-A2 through PR-A6 replace only their own
// directory (`dispatch/`, `timeline/`, `files/`, `chat/`, `work/`, `inbox/`, `wiki/`, `compute/`,
// `system/`, `project-settings/`) with zero edits to this file.
import { lazy } from 'react';
import { Navigate, Route, Routes, useParams } from 'react-router';
import { V1ProjectWorkspace } from './project-workspace.tsx';
import { V1Shell } from './shell.tsx';

const V1DispatchPage = lazy(() => import('./dispatch/index.tsx'));
const V1InboxPage = lazy(() => import('./inbox/index.tsx'));
const V1WikiPage = lazy(() => import('./wiki/index.tsx'));
const V1ComputePage = lazy(() => import('./compute/index.tsx'));
const V1SystemPage = lazy(() => import('./system/index.tsx'));
const V1ChatPage = lazy(() => import('./chat/index.tsx'));
const V1WorkPage = lazy(() => import('./work/index.tsx'));
const V1FilesPage = lazy(() => import('./files/index.tsx'));
const V1ProjectSettingsPage = lazy(() => import('./project-settings/index.tsx'));

function ProjectWikiRoute() {
  const { id } = useParams<{ id: string }>();
  return <V1WikiPage {...(id ? { projectId: id } : {})} />;
}

export default function V1Routes() {
  return (
    <Routes>
      <Route element={<V1Shell />}>
        {/* Default v1 landing route: Global Dispatch Command Center */}
        <Route index element={<Navigate replace to="dispatch" />} />

        {/* Global Command routes (strictly 5 cross-system destinations) */}
        <Route path="dispatch" element={<V1DispatchPage />} />
        <Route path="inbox" element={<V1InboxPage />} />
        <Route path="wiki" element={<V1WikiPage />} />
        <Route path="compute" element={<V1ComputePage />} />
        <Route path="system" element={<V1SystemPage />} />
        <Route path="system/:tab" element={<V1SystemPage />} />

        {/* Project-scoped Workspace routes (5 exclusive project tabs) */}
        <Route path="projects/:id" element={<V1ProjectWorkspace />}>
          <Route index element={<Navigate replace to="chat" />} />
          <Route path="chat" element={<V1ChatPage />} />
          <Route path="work" element={<V1WorkPage />} />
          <Route path="files" element={<V1FilesPage />} />
          <Route path="wiki" element={<ProjectWikiRoute />} />
          <Route path="settings" element={<V1ProjectSettingsPage />} />
          <Route path="*" element={<Navigate replace to="chat" />} />
        </Route>

        {/* Unknown v1 paths return cleanly to Global Dispatch */}
        <Route path="*" element={<Navigate replace to="/v1/dispatch" />} />
      </Route>
    </Routes>
  );
}
