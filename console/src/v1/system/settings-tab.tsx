// Console & Global Settings tab inside Global System (`#/v1/system/settings`):
// - Console sessions management + owner passphrase
// - Retention policies (`retention.endedDays`, `retention.ephemeralFileDays`, `backup.keepDays`, `login.sessionDays`)
// - Global parameters search/edit/reset (collapsing low-level parameters in `<details>`) + GitHub status & Router restart
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronRight,
  GitBranch,
  KeyRound,
  LogOut,
  Monitor,
  RefreshCw,
  RotateCcw,
  Search,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { formatTime } from '@shared/time.ts';
import { api, del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { PAGE } from '@/lib/queries';
import type { Setting, SettingsPage } from '@/lib/types';
import {
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
} from '../primitives.tsx';

interface ConsoleSessionItem {
  id: string;
  created_at: string;
  expires_at: string;
  current: boolean;
  temporary?: boolean;
  user_agent?: string | null;
}

interface ConsoleSessionsPayload {
  sessions: ConsoleSessionItem[];
  session_days?: number;
  temporary_ms?: number;
}

interface GitHubStatusPayload {
  connected: boolean;
  account?: string | null;
  login?: string | null;
}

const RETENTION_KEYS = new Set([
  'retention.endedDays',
  'retention.ephemeralFileDays',
  'backup.keepDays',
  'login.sessionDays',
  'login.temporarySessionMs',
]);

function SettingRow({
  setting,
  busy,
  onSave,
  onReset,
}: {
  setting: Setting;
  busy: boolean;
  onSave: (key: string, value: unknown) => Promise<void>;
  onReset: (key: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const formattedValue = Array.isArray(setting.value) ? setting.value.join(', ') : String(setting.value ?? '');
  const [draft, setDraft] = useState<string>(formattedValue);
  useEffect(() => {
    setDraft(formattedValue);
  }, [formattedValue]);
  const isBool = setting.type === 'boolean';
  const isNum = setting.type === 'number' || setting.type === 'duration' || setting.type === 'integer' || setting.type === 'int' || setting.type === 'port';
  const dirty = !isBool && draft !== formattedValue;

  return (
    <div id={`setting-${setting.key}`} className="flex flex-wrap items-start justify-between gap-4 py-3 text-xs">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-[var(--fg-primary)]">{setting.title || setting.key}</span>
          <span className="font-mono text-[10.5px] text-[var(--fg-faint)]">{setting.key}</span>
          {setting.restart ? <V1Badge tone="waiting">{t('v1b3.system.paramsRestartBadge')}</V1Badge> : null}
        </div>
        {setting.help ? <p className="text-[11.5px] leading-5 text-[var(--fg-secondary)]">{setting.help}</p> : null}
      </div>

      <div className="flex flex-none items-center gap-1.5">
        {isBool ? (
          <input
            type="checkbox"
            aria-label={setting.title || setting.key}
            checked={Boolean(setting.value)}
            disabled={busy}
            onChange={(event) => void onSave(setting.key, event.target.checked)}
            className="size-4 cursor-pointer accent-[var(--cta-bg)]"
          />
        ) : (
          <>
            <input
              type={isNum ? 'number' : 'text'}
              aria-label={setting.title || setting.key}
              value={draft}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
              autoComplete="off"
              className="h-7 w-40 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 font-mono text-xs text-[var(--fg-primary)] tabular-nums"
            />
            {dirty ? (
              <V1Button
                size="xs"
                variant="primary"
                disabled={busy}
                onClick={() => void onSave(setting.key, isNum ? Number(draft) : draft)}
              >
                {t('common.save')}
              </V1Button>
            ) : null}
          </>
        )}

        {setting.overridden ? (
          <V1Button size="xs" variant="ghost" disabled={busy} onClick={() => void onReset(setting.key)}>
            <RotateCcw className="size-3" aria-hidden="true" />
            <span>{t('v1b3.system.paramsReset')}</span>
          </V1Button>
        ) : null}
      </div>
    </div>
  );
}

export function SystemSettingsTab() {
  const { t } = useI18n();
  const client = useQueryClient();
  const [params] = useSearchParams();
  const settingQueryParam = params.get('setting') ?? '';

  const settingsInternalQuery = useQuery({
    queryKey: [PAGE, 'v1-settings-internal'],
    queryFn: ({ signal }) => api<SettingsPage>('/api/settings?include_internal=1', { signal }),
    retry: false,
  });
  const sessionsQuery = useQuery({
    queryKey: [PAGE, 'v1-console-sessions'],
    queryFn: ({ signal }) => api<ConsoleSessionsPayload>('/api/console-sessions', { signal }),
    retry: false,
  });
  const githubQuery = useQuery({
    queryKey: [PAGE, 'v1-github-status'],
    queryFn: ({ signal }) => api<GitHubStatusPayload>('/api/github', { signal }),
    retry: false,
  });

  const [search, setSearch] = useState(() => settingQueryParam);
  useEffect(() => {
    if (settingQueryParam) setSearch(settingQueryParam);
  }, [settingQueryParam]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revokeOthersOpen, setRevokeOthersOpen] = useState(false);
  const [passphraseInput, setPassphraseInput] = useState('');

  const allSettings = settingsInternalQuery.data?.settings ?? [];
  const retentionSettings = useMemo(
    () => allSettings.filter((s) => RETENTION_KEYS.has(s.key)),
    [allSettings],
  );

  const kw = search.trim().toLowerCase();
  const editableSettings = useMemo(() => {
    return allSettings.filter((s) => {
      if (RETENTION_KEYS.has(s.key)) return false;
      if (s.key === 'dispatch.presets' || s.visibility === 'internal') return false;
      if (!kw) return true;
      return `${s.key} ${s.title} ${s.help}`.toLowerCase().includes(kw);
    });
  }, [allSettings, kw]);

  const standardSettings = useMemo(() => editableSettings.filter((s) => !s.advanced), [editableSettings]);
  const advancedSettings = useMemo(() => editableSettings.filter((s) => Boolean(s.advanced)), [editableSettings]);

  async function saveSetting(key: string, value: unknown): Promise<void> {
    if (busyKey) return;
    setBusyKey(`set:${key}`);
    setError(null);
    setNotice(null);
    try {
      await put(`/api/settings/${encodeURIComponent(key)}`, { value });
      await Promise.all([
        invalidateDomains(client, ['settings', 'state']),
        client.invalidateQueries({ queryKey: [PAGE, 'v1-settings-internal'] }),
      ]);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function resetSetting(key: string): Promise<void> {
    if (busyKey) return;
    setBusyKey(`reset:${key}`);
    setError(null);
    try {
      await del(`/api/settings/${encodeURIComponent(key)}`);
      await Promise.all([
        invalidateDomains(client, ['settings', 'state']),
        client.invalidateQueries({ queryKey: [PAGE, 'v1-settings-internal'] }),
      ]);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRevokeSession(id: string): Promise<void> {
    if (busyKey) return;
    setBusyKey(`sess:${id}`);
    setError(null);
    try {
      await post(`/api/console-sessions/${encodeURIComponent(id)}/revoke`, {});
      await client.invalidateQueries({ queryKey: [PAGE, 'v1-console-sessions'] });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRevokeOthers(): Promise<void> {
    if (busyKey) return;
    setBusyKey('sess:others');
    setError(null);
    try {
      await post('/api/console-sessions/revoke-others', {});
      setRevokeOthersOpen(false);
      await client.invalidateQueries({ queryKey: [PAGE, 'v1-console-sessions'] });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSavePassphrase(): Promise<void> {
    if (passphraseInput.length < 8 || busyKey) return;
    setBusyKey('passphrase');
    setError(null);
    setNotice(null);
    try {
      await put('/api/auth/passphrase', { passphrase: passphraseInput });
      setPassphraseInput('');
      setNotice(t('set.pass.saved'));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRestartRouter(): Promise<void> {
    if (busyKey) return;
    setBusyKey('router:restart');
    setError(null);
    setNotice(null);
    try {
      await post('/api/router/restart', {});
      setNotice(t('v1b3.system.routerRestarted'));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  const sessions = sessionsQuery.data?.sessions ?? [];
  const otherSessionsCount = sessions.filter((s) => !s.current).length;

  return (
    <div data-slot="v1-system-settings" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[760px] flex-col divide-y divide-[var(--border-subtle)] px-6 py-7">
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
            {notice}
          </p>
        ) : null}

        {/* Section 1: Console Sessions & Owner Passphrase */}
        <section data-slot="v1-system-sessions" className="flex flex-col gap-4 pb-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.sessionsTitle')}</h2>
            <div className="flex items-center gap-2">
              {otherSessionsCount > 0 ? (
                <V1Button size="xs" variant="danger" disabled={Boolean(busyKey)} onClick={() => setRevokeOthersOpen(true)}>
                  {t('v1b3.system.sessionsRevokeOthers')}
                </V1Button>
              ) : null}
              <V1Button
                size="xs"
                variant="ghost"
                onClick={() => void post('/api/logout', {}).then(() => window.location.reload())}
              >
                <LogOut className="size-3" aria-hidden="true" />
                <span>{t('v1b3.system.signOut')}</span>
              </V1Button>
            </div>
          </div>

          {sessions.length === 0 ? (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.system.sessionsEmpty')}</p>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {sessions.map((sess) => (
                <div key={sess.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <Monitor className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                    <span className="truncate text-[var(--fg-primary)]">
                      {sess.user_agent || `#${sess.id.slice(-6)}`}
                    </span>
                    {sess.current ? <V1Badge tone="success">{t('v1b3.system.sessionsCurrent')}</V1Badge> : null}
                    {sess.temporary ? <V1Badge tone="waiting">{t('v1b3.system.sessionsTemporary')}</V1Badge> : null}
                    <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                      {formatTime(sess.created_at)}
                    </span>
                  </div>
                  {!sess.current ? (
                    <V1Button size="xs" variant="ghost" disabled={Boolean(busyKey)} onClick={() => void handleRevokeSession(sess.id)}>
                      {t('v1b3.system.sessionsRevoke')}
                    </V1Button>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {/* Owner passphrase quick update */}
          <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
            <KeyRound className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
            <input
              type="password"
              value={passphraseInput}
              onChange={(e) => setPassphraseInput(e.target.value)}
              placeholder={t('set.pass.placeholder')}
              aria-label={t('set.pass.ownerLabel')}
              autoComplete="new-password"
              className="h-7 min-w-[220px] flex-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
            />
            <V1Button
              size="xs"
              variant="secondary"
              disabled={passphraseInput.length < 8 || Boolean(busyKey)}
              onClick={() => void handleSavePassphrase()}
            >
              {t('set.pass.saveNewBtn')}
            </V1Button>
          </div>
        </section>

        {/* Section 2: Retention Policies */}
        <section data-slot="v1-system-retention" className="flex flex-col gap-3 py-6">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.retentionTitle')}</h2>
            <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.system.retentionDesc')}</p>
          </div>
          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {retentionSettings.map((setting) => (
              <SettingRow
                key={setting.key}
                setting={{
                  ...setting,
                  title: setting.key === 'retention.ephemeralFileDays'
                    ? t('v1b3.system.ephemeralDaysTitle')
                    : setting.title,
                }}
                busy={Boolean(busyKey)}
                onSave={saveSetting}
                onReset={resetSetting}
              />
            ))}
          </div>
        </section>

        {/* Section 3: GitHub & Router Process */}
        <section className="flex flex-wrap items-center justify-between gap-4 py-6 text-xs">
          <div className="flex items-center gap-2">
            <GitBranch className="size-4 text-[var(--fg-tertiary)]" aria-hidden="true" />
            <span className="font-semibold text-[var(--fg-primary)]">{t('v1b3.system.githubTitle')}</span>
            {githubQuery.data?.connected ? (
              <V1Badge tone="success">
                {t('v1b3.system.githubConnected', { account: githubQuery.data.login ?? githubQuery.data.account ?? 'GitHub' })}
              </V1Badge>
            ) : (
              <V1Badge tone="neutral">{t('v1b3.system.githubDisconnected')}</V1Badge>
            )}
          </div>

          <V1Button size="xs" variant="secondary" disabled={Boolean(busyKey)} onClick={() => void handleRestartRouter()}>
            <RefreshCw className="size-3" aria-hidden="true" />
            <span>{t('v1b3.system.routerRestartBtn')}</span>
          </V1Button>
        </section>

        {/* Section 4: Global Parameters */}
        <section data-slot="v1-system-params" className="flex flex-col gap-4 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.paramsTitle')}</h2>
            <div className="relative w-64 max-w-full">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('v1b3.system.paramsSearchPlaceholder')}
                aria-label={t('v1b3.system.paramsTitle')}
                autoComplete="off"
                className="h-7 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] pr-2 pl-7 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
              />
            </div>
          </div>

          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {standardSettings.map((setting) => (
              <SettingRow
                key={setting.key}
                setting={setting}
                busy={Boolean(busyKey)}
                onSave={saveSetting}
                onReset={resetSetting}
              />
            ))}
          </div>

          {advancedSettings.length > 0 ? (
            <details open={Boolean(kw)} className="rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-2.5">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-3.5" aria-hidden="true" />
                <V1SectionLabel>{t('v1b3.system.paramsAdvancedToggle', { count: advancedSettings.length })}</V1SectionLabel>
              </summary>
              <div className="mt-2 flex flex-col divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
                {advancedSettings.map((setting) => (
                  <SettingRow
                    key={setting.key}
                    setting={setting}
                    busy={Boolean(busyKey)}
                    onSave={saveSetting}
                    onReset={resetSetting}
                  />
                ))}
              </div>
            </details>
          ) : null}
        </section>
      </div>

      <V1ConfirmDialog
        open={revokeOthersOpen}
        title={t('v1b3.system.sessionsRevokeOthersTitle')}
        description={t('v1b3.system.sessionsRevokeOthersDesc')}
        confirmLabel={t('v1b3.system.sessionsRevokeOthersConfirm')}
        destructive
        busy={busyKey === 'sess:others'}
        onConfirm={handleRevokeOthers}
        onClose={() => setRevokeOthersOpen(false)}
      />
    </div>
  );
}
