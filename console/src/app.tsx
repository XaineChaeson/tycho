import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Component, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { createHashRouter, RouterProvider } from 'react-router';
import { Button } from '@/components/ui/button';
import { getActiveLocale } from '@shared/i18n.ts';
import { I18nProvider, translate } from '@/lib/i18n';
import { createLive } from '@/lib/live';
import { LiveContext } from '@/lib/live-context';
import { consoleRoutes } from '@/v1/routes';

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

function ConsoleRouter() {
  const [router, setRouter] = useState<ReturnType<typeof createHashRouter>>();
  useLayoutEffect(() => {
    const current = createHashRouter(consoleRoutes);
    setRouter(current);
    return () => current.dispose();
  }, []);
  return router ? <RouterProvider router={router} /> : null;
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
            <ConsoleRouter />
          </ErrorBoundary>
        </LiveContext>
      </QueryClientProvider>
    </I18nProvider>
  );
}
