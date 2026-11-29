// Host version check & safe one-click upgrade card inside 设置 › 上线.
// Shows current Host version, latest GitHub stable server release, SHA-256 verification status,
// release notes, and a two-stage confirmation modal that explicitly warns when the target
// release advances the Ledger schema version.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpCircle, CheckCircle2, ExternalLink, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { fullTime } from '@shared/time.ts';
import { Mono, Note, Problem } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { hostUpdateQuery, stateQuery } from '@/lib/queries';
import type { HostUpdateApplyResult, HostUpdateStatus } from '@/lib/types';

interface MigrationPrompt {
  version: string;
  currentLedger: number;
  targetLedger: number;
  basis: string | null;
}

export function HostUpdateCard({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const { data, isPending, error: queryError } = useQuery({
    ...hostUpdateQuery,
    refetchInterval: (query) => (query.state.data?.upgrading ? 3_000 : false),
  });
  const [checking, setChecking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [migrationPrompt, setMigrationPrompt] = useState<MigrationPrompt | null>(null);
  const confirmDialogRef = useRef<HTMLDialogElement>(null);
  const confirmTitleId = useId();

  useEffect(() => {
    const el = confirmDialogRef.current;
    if (!el) return;
    if (confirmOpen) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
    } else if (el.open) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [confirmOpen]);

  useEffect(() => {
    const el = confirmDialogRef.current;
    if (!el) return;
    const onCancel = (event: Event) => {
      if (applying) event.preventDefault();
    };
    const onClose = () => {
      el.returnValue = '';
      if (!applying) {
        setConfirmOpen(false);
        setMigrationPrompt(null);
      }
    };
    el.addEventListener('cancel', onCancel);
    el.addEventListener('close', onClose);
    return () => {
      el.removeEventListener('cancel', onCancel);
      el.removeEventListener('close', onClose);
    };
  }, [applying]);

  async function handleCheck(): Promise<void> {
    setChecking(true);
    setActionError(null);
    try {
      const next = await post<HostUpdateStatus>('/api/host/update/check');
      client.setQueryData(hostUpdateQuery.queryKey, next);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setChecking(false);
    }
  }

  async function handleApply(allowLedgerMigration: boolean): Promise<void> {
    if (!data?.latest) return;
    setApplying(true);
    setActionError(null);
    try {
      const result = await post<HostUpdateApplyResult>('/api/host/update/apply?confirm=1', {
        version: data.latest.version,
        allow_ledger_migration: allowLedgerMigration,
      });
      if ('requires_migration_confirm' in result && result.requires_migration_confirm) {
        setMigrationPrompt({
          version: result.version,
          currentLedger: result.current_ledger,
          targetLedger: result.target_ledger,
          basis: result.basis,
        });
        setApplying(false);
        return;
      }
      setConfirmOpen(false);
      setMigrationPrompt(null);
      client.setQueryData<HostUpdateStatus>(hostUpdateQuery.queryKey, (prev) => (prev ? { ...prev, upgrading: true } : prev));
      void client.invalidateQueries({ queryKey: stateQuery.queryKey });
      void client.invalidateQueries({ queryKey: hostUpdateQuery.queryKey });
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setApplying(false);
    }
  }

  if (isPending && !data) {
    return (
      <div className={embedded ? 'rounded-xl border border-border bg-muted/35 p-3.5' : 'mb-4 rounded-xl bg-raised p-4 shadow-card'}>
        <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
      </div>
    );
  }

  if (queryError && !data) {
    return null;
  }

  if (!data) return null;

  const canOneClick = data.update_available && data.installed && data.autostart_managed && !data.upgrading;
  const latest = data.latest;
  const lastResult = data.last_result;

  return (
    <section
      aria-label={t('set.hostUpdate.title')}
      className={embedded
        ? 'rounded-xl border border-border bg-muted/25 p-3.5'
        : 'mb-4 rounded-xl border border-border bg-raised p-4 shadow-card'}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('set.hostUpdate.title')}</h3>
            <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">
              {data.installed ? t('set.hostUpdate.installedMode') : t('set.hostUpdate.sourceMode')}
            </span>
            {data.upgrading ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-2xs font-semibold text-brand-foreground">
                <RefreshCw className="size-3 animate-spin" aria-hidden="true" />
                {t('set.hostUpdate.upgrading')}
              </span>
            ) : data.update_available && latest ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-2xs font-semibold text-brand-foreground">
                <ArrowUpCircle className="size-3" aria-hidden="true" />
                {t('set.hostUpdate.available', { version: latest.version })}
              </span>
            ) : data.last_checked_at && !data.check_error ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-done-soft px-2 py-0.5 text-2xs font-medium text-done-foreground">
                <CheckCircle2 className="size-3" aria-hidden="true" />
                {t('set.hostUpdate.upToDate')}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('set.hostUpdate.current', { version: data.current_version, ledger: data.current_ledger })}
            {data.last_checked_at ? ` · ${t('set.hostUpdate.lastChecked', { at: fullTime(data.last_checked_at) })}` : ` · ${t('set.hostUpdate.unchecked')}`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={checking || data.checking || data.upgrading}
            onClick={() => void handleCheck()}
          >
            <RefreshCw className={`size-3.5 ${checking || data.checking ? 'animate-spin' : ''}`} aria-hidden="true" />
            {checking || data.checking ? t('set.hostUpdate.checking') : t('set.hostUpdate.checkBtn')}
          </Button>
          {data.update_available && latest ? (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={!canOneClick}
              onClick={() => {
                setActionError(null);
                setMigrationPrompt(null);
                setConfirmOpen(true);
              }}
            >
              <ArrowUpCircle className="size-3.5" aria-hidden="true" />
              {t('set.hostUpdate.upgradeBtn', { version: latest.version })}
            </Button>
          ) : null}
        </div>
      </div>

      {data.upgrading ? (
        <Note className="mt-3 rounded-lg border border-brand-border bg-brand-soft/60 px-3 py-2 text-xs text-brand-foreground">
          {t('set.hostUpdate.upgradingNote')}
        </Note>
      ) : null}

      {data.check_error ? (
        <Problem role="alert" className="mt-3">{data.check_error}</Problem>
      ) : null}

      {actionError && !confirmOpen ? (
        <Problem role="alert" className="mt-3">{actionError}</Problem>
      ) : null}

      {data.update_available && latest ? (
        <div className="mt-3 space-y-2 border-t border-border pt-3 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
            {latest.sha256 ? (
              <span>
                {t('set.hostUpdate.shaDigest', { digest: `${latest.sha256.slice(0, 16)}…` })}
              </span>
            ) : null}
            {latest.url ? (
              <a
                href={latest.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-primary underline underline-offset-2 hover:opacity-80"
              >
                {t('set.hostUpdate.viewOnGitHub')}
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            ) : null}
          </div>
          {latest.notes ? (
            <details className="rounded-lg border border-border bg-muted/40 px-3 py-2">
              <summary className="cursor-pointer font-medium text-foreground select-none">
                {t('set.hostUpdate.releaseNotes', { version: latest.version })}
              </summary>
              <pre className="mt-2 max-h-56 overflow-y-auto font-sans text-xs whitespace-pre-wrap text-muted-foreground">
                {latest.notes}
              </pre>
            </details>
          ) : null}
          {!data.installed ? (
            <Note className="text-xs text-muted-foreground">{t('set.hostUpdate.cannotApplySource')}</Note>
          ) : !data.autostart_managed ? (
            <Note className="text-xs text-waiting-foreground">
              {t('set.hostUpdate.cannotApplyAutostart', { reason: data.autostart_reason ?? '—' })}
            </Note>
          ) : null}
        </div>
      ) : null}

      {lastResult ? (
        <div className="mt-3 border-t border-border pt-2.5 text-xs text-muted-foreground">
          <p className={lastResult.ok ? 'text-done-foreground' : lastResult.rolled_back ? 'text-waiting-foreground' : 'text-destructive'}>
            {lastResult.ok
              ? t('set.hostUpdate.lastResultOk', { from: lastResult.from ?? '—', to: lastResult.to, at: fullTime(lastResult.at) })
              : lastResult.rolled_back
                ? t('set.hostUpdate.lastResultRollback', { to: lastResult.to, inUse: lastResult.in_use ?? lastResult.from ?? '—', at: fullTime(lastResult.at) })
                : t('set.hostUpdate.lastResultFail', { to: lastResult.to, at: fullTime(lastResult.at) })}
          </p>
          {lastResult.lines.length > 0 ? (
            <details className="mt-1">
              <summary className="cursor-pointer text-faint underline underline-offset-2 hover:text-foreground">
                {t('set.hostUpdate.lastResultDetails')}
              </summary>
              <pre className="mt-1.5 max-h-40 overflow-y-auto rounded-md bg-muted/60 p-2 font-mono text-2xs whitespace-pre-wrap text-muted-foreground">
                {lastResult.lines.join('\n')}
              </pre>
            </details>
          ) : null}
        </div>
      ) : null}

      {/* Native nested `<dialog>` so confirmation stacks above VersionUpdateDialog in the top layer. */}
      <dialog
        ref={confirmDialogRef}
        aria-labelledby={confirmTitleId}
        className="tycho-native-dialog max-w-[480px] text-sm wrap-anywhere"
        {...({ closedby: applying ? 'none' : 'closerequest' } as Record<string, unknown>)}
      >
        {confirmOpen && latest ? (
          <>
            <header className="flex flex-none items-start justify-between gap-4 px-5 pt-4 pb-1">
              <div className="min-w-0">
                <h2 id={confirmTitleId} className="text-base font-semibold text-foreground">
                  {migrationPrompt
                    ? t('set.hostUpdate.migrationTitle')
                    : t('set.hostUpdate.confirmTitle', { version: latest.version })}
                </h2>
                <p className="mt-1 text-muted-foreground">
                  {migrationPrompt
                    ? t('set.hostUpdate.migrationWarn', {
                        version: migrationPrompt.version,
                        from: migrationPrompt.currentLedger,
                        to: migrationPrompt.targetLedger,
                      })
                    : t('set.hostUpdate.confirmDesc')}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('common.close')}
                disabled={applying}
                className="-mr-1.5 flex-none"
                onClick={() => {
                  setConfirmOpen(false);
                  setMigrationPrompt(null);
                }}
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            </header>
            <div className="grid gap-3 px-5 pt-3 pb-5 text-sm">
              {migrationPrompt ? (
                <div className="rounded-lg border border-failed-border bg-failed-soft/40 p-3 text-xs text-destructive">
                  <div className="mb-1 flex items-center gap-1.5 font-semibold">
                    <ShieldAlert className="size-4 flex-none" aria-hidden="true" />
                    <span>Schema v{migrationPrompt.currentLedger} → v{migrationPrompt.targetLedger}</span>
                  </div>
                  {migrationPrompt.basis ? (
                    <p className="text-foreground/90">{t('set.hostUpdate.migrationBasis', { basis: migrationPrompt.basis })}</p>
                  ) : null}
                </div>
              ) : latest.sha256 ? (
                <p className="text-xs text-muted-foreground">
                  SHA-256: <Mono>{latest.sha256}</Mono>
                </p>
              ) : null}
              {actionError ? <Problem role="alert">{actionError}</Problem> : null}
              <div className="mt-1 flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  autoFocus
                  disabled={applying}
                  onClick={() => {
                    setConfirmOpen(false);
                    setMigrationPrompt(null);
                  }}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  variant={migrationPrompt ? 'danger-solid' : 'primary'}
                  disabled={applying}
                  onClick={() => void handleApply(migrationPrompt !== null)}
                >
                  {applying
                    ? t('set.hostUpdate.applying')
                    : migrationPrompt
                      ? t('set.hostUpdate.migrationConfirmAction')
                      : t('set.hostUpdate.confirmAction')}
                </Button>
              </div>
            </div>
          </>
        ) : null}
      </dialog>
    </section>
  );
}
