import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { HashRouter, Navigate, Route, Routes, useParams } from 'react-router';
import { Shell } from '@/components/shell';
import { Button } from '@/components/ui/button';
import { getActiveLocale } from '@shared/i18n.ts';
import { I18nProvider, translate } from '@/lib/i18n';
import { createLive } from '@/lib/live';
import { LiveContext } from '@/lib/live-context';
import { AccountsPage } from '@/pages/accounts';
import { DecisionsPage } from '@/pages/decisions';
import { HomePage } from '@/pages/home';
import { InboundPage } from '@/pages/inbound';
import { MachinesPage } from '@/pages/machines';
import { LegacyPage, ProjectPage } from '@/pages/project';
import { ProjectsPage } from '@/pages/projects';
import { SettingsPage } from '@/pages/settings';
import { SkillsPage } from '@/pages/skills';
import { TaskPage } from '@/pages/task';
import { UsagePage } from '@/pages/usage';
import { WikiPage } from '@/pages/wiki';
import { WorkPage } from '@/pages/work';
import { WorkListPage } from '@/pages/work-list';

// Independent async chunk for the Console v1 bypass shell (`#/v1/*`) so classic `/` stays untouched.
const V1Routes = lazy(() => import('@/v1/routes'));

function V1RouteFallback() {
  return (
    <div role="status" aria-busy="true" className="flex h-dvh items-center justify-center bg-canvas text-sm text-muted-foreground">
      {translate('v1.nav.loadingRoute', undefined, getActiveLocale())}
    </div>
  );
}

// A page of another project, work or task starts from nothing: its drafts, its selected Run
// and its place on the page belong to the one it was opened for.
function Keyed({ page: Page }: { page: (props: { id: string }) => React.ReactNode }) {
  const { id = '' } = useParams();
  return <Page key={id} id={id} />;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleGoHome = () => {
    window.location.hash = '#/';
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      const loc = getActiveLocale();
      return (
        <div role="alert" className="flex min-h-dvh items-center justify-center bg-canvas p-6 text-foreground">
          <div className="grid w-full max-w-md gap-4 rounded-xl border border-border bg-raised p-6 shadow-card">
            <div className="grid gap-1.5">
              <h1 className="text-base font-semibold">{translate('error.renderTitle', undefined, loc)}</h1>
              <p className="text-sm text-muted-foreground wrap-anywhere">
                {this.state.error.message || translate('error.renderFallback', undefined, loc)}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="primary" size="sm" onClick={this.handleReload}>
                {translate('error.reload', undefined, loc)}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={this.handleGoHome}>
                {translate('error.goHome', undefined, loc)}
              </Button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function App() {
  // A read that fails says so on the page and is tried again by the page's own rhythm:
  // nothing is retried behind the owner's back.
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));
  const [live] = useState(() => createLive({ client }));

  useEffect(() => {
    live.start();
    return () => live.stop();
  }, [live]);

  return (
    <I18nProvider>
      <QueryClientProvider client={client}>
        <LiveContext value={live}>
          <ErrorBoundary>
            <HashRouter>
              <Routes>
                <Route path="/v1/*" element={<Suspense fallback={<V1RouteFallback />}><V1Routes /></Suspense>} />
                <Route element={<Shell />}>
                  <Route path="/work" element={<WorkListPage />} />
                  <Route path="/work/:id" element={<Keyed page={WorkPage} />} />
                  <Route path="/task/:id" element={<Keyed page={TaskPage} />} />
                  <Route path="/projects" element={<ProjectsPage />} />
                  <Route path="/projects/:id/:tab?" element={<Keyed page={ProjectPage} />} />
                  <Route path="/legacy" element={<LegacyPage />} />
                  <Route path="/roles" element={<Navigate replace to="/settings/dispatch" />} />
                  <Route path="/inbound" element={<InboundPage />} />
                  <Route path="/wiki" element={<WikiPage />} />
                  <Route path="/skills" element={<SkillsPage />} />
                  <Route path="/settings/:place?" element={<SettingsPage />} />
                  <Route path="/accounts" element={<AccountsPage />} />
                  <Route path="/machines" element={<MachinesPage />} />
                  <Route path="/decisions" element={<DecisionsPage />} />
                  <Route path="/usage" element={<UsagePage />} />
                  {/* Any other address is the overview: what waits, what moves, what just ended. */}
                  <Route path="*" element={<HomePage />} />
                </Route>
              </Routes>
            </HashRouter>
          </ErrorBoundary>
        </LiveContext>
      </QueryClientProvider>
    </I18nProvider>
  );
}
