import { ChevronRight, RotateCcw, ShieldAlert } from 'lucide-react';
import { Link } from 'react-router';
import { sanitizeRouterBannerError } from '@shared/router-tools.ts';
import { useI18n } from '@/lib/i18n';
import { V1Badge, V1Button } from '../primitives.tsx';

interface Props {
  agentId: string;
  error: string;
  restarting: boolean;
  onRestart: () => void;
}

export function RouterStoppedBanner({ agentId, error, restarting, onRestart }: Props) {
  const { t } = useI18n();
  const info = sanitizeRouterBannerError(error);
  const summary = info.text.trim().replace(/\s+/g, ' ');
  const detail = info.detail ? `${info.text}\n\n${info.detail}` : error;
  const isLong = Boolean(info.detail || info.text.includes('\n') || summary.length > 72);
  /* i18n-ignore */
  const isBreaker = /breaker_open|BREAKER_OPEN|熔断/i.test(error);

  return (
    <div
      data-slot="v1-chat-router-stopped"
      className="mx-auto w-full max-w-[960px] flex-none px-3 pt-1.5 sm:px-5 sm:pt-2"
    >
      <div
        role="alert"
        className="flex max-h-[36dvh] flex-col gap-2 overflow-y-auto rounded-[var(--radius-v1-md)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] sm:flex-row sm:items-start sm:justify-between sm:px-3.5"
      >
        <div className="min-w-0 flex-1">
          {isLong ? (
            <details data-slot="v1-chat-router-error-details" className="group/err min-w-0">
              <summary className="flex cursor-pointer list-none items-start gap-1.5 text-[var(--state-failed)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-focus)] [&::-webkit-details-marker]:hidden">
                <ChevronRight className="mt-0.5 size-3.5 flex-none transition-transform duration-150 group-open/err:rotate-90" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 align-baseline">
                    {isBreaker ? (
                      <V1Badge tone="failed">
                        <ShieldAlert className="size-3" aria-hidden="true" />
                        <span>{t('v1.chat.breakerNoticeBadge')}</span>
                      </V1Badge>
                    ) : null}
                    <span className="font-semibold">{t('v1.chat.routerStoppedTitle')}</span>
                    <span className="text-[11px] font-medium underline underline-offset-2 group-open/err:hidden">
                      {t('mach.cli.viewDetails')}
                    </span>
                    <span className="hidden text-[11px] font-medium underline underline-offset-2 group-open/err:inline">
                      {t('common.collapse')}
                    </span>
                  </span>
                  <span className="mt-0.5 line-clamp-1 group-open/err:hidden sm:line-clamp-2 wrap-anywhere">
                    {summary}
                  </span>
                </span>
              </summary>
              <div className="mt-1.5 max-h-32 overflow-y-auto rounded-[var(--radius-v1-xs)] border border-[var(--failed-border)] bg-[var(--surface-primary)] px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-[var(--fg-primary)] wrap-anywhere">
                {detail.split('\n').map((line, idx) => <div key={idx}>{line || '\u00a0'}</div>)}
              </div>
            </details>
          ) : (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {isBreaker ? (
                <V1Badge tone="failed">
                  <ShieldAlert className="size-3" aria-hidden="true" />
                  <span>{t('v1.chat.breakerNoticeBadge')}</span>
                </V1Badge>
              ) : null}
              <span className="font-semibold">{t('v1.chat.routerStoppedTitle')}</span>
              <span className="wrap-anywhere">{summary}</span>
            </div>
          )}
        </div>
        <div className="flex flex-none flex-wrap items-center gap-2 sm:pt-0.5">
          <V1Button
            size="xs"
            variant="secondary"
            className="h-auto min-h-[40px] px-2.5 py-1 sm:min-h-6 sm:px-2 pointer-coarse:min-h-[40px] pointer-coarse:px-3"
            disabled={restarting}
            onClick={onRestart}
          >
            <RotateCcw className="size-3" aria-hidden="true" />
            <span>{t('v1.chat.routerRestartBtn')}</span>
          </V1Button>
          <Link
            to={`/agents/${encodeURIComponent(agentId)}/settings`}
            className="inline-flex min-h-[40px] items-center rounded-[var(--radius-v1-xs)] px-2 text-xs font-medium text-[var(--fg-primary)] no-underline hover:underline sm:min-h-6 sm:px-1.5 sm:text-[11px] pointer-coarse:min-h-[40px] pointer-coarse:px-2.5"
          >
            {t('v1.chat.routerSettingsLink')}
          </Link>
        </div>
      </div>
    </div>
  );
}
