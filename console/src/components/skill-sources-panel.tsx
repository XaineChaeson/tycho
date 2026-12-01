// Built-in Git-backed Host Skill Sources UI (`skill_source`, schema v57).
// Provides:
// - `SkillSourcesPanel`: full CRUD + one-click sync + conflict/error diagnostics in Knowledge -> Access.
// - `SkillSourcesQuickBar`: compact 1-line sync bar at the top of Knowledge -> Entries when sources exist.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GitBranch, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import {
  DEFAULT_SKILL_SOURCE_BRANCH,
  DEFAULT_SKILL_SOURCE_INTERVAL_MS,
  DEFAULT_SKILL_SOURCE_SUBPATH,
} from '@shared/skill-sources.ts';
import { Callout, Dot, Empty, Field, Mono, Note, Problem, Rows, SectionTitle, Time } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox, Choice } from '@/components/ui/checkbox';
import { Confirm, Sheet, SheetContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { KNOWLEDGE, SKILL_SOURCES, skillSourcesQuery } from '@/lib/queries';
import type { SkillSource, SkillSourceSyncResult } from '@/lib/types';
import { cn } from '@/lib/utils';

const INTERVAL_PRESETS = [
  { ms: 5 * 60_000, kind: 'minutes' as const, value: 5 },
  { ms: 15 * 60_000, kind: 'minutes' as const, value: 15 },
  { ms: 30 * 60_000, kind: 'minutes' as const, value: 30 },
  { ms: 60 * 60_000, kind: 'hours' as const, value: 1 },
  { ms: 0, kind: 'manual' as const, value: 0 },
];

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : '—';
}

function formatInterval(ms: number, t: (key: string, params?: Record<string, string | number>) => string): string {
  if (!ms || ms <= 0) return t('know.skillSources.intervalManual');
  if (ms >= 60 * 60_000 && ms % (60 * 60_000) === 0) {
    return t('know.skillSources.intervalHours', { hours: ms / (60 * 60_000) });
  }
  return t('know.skillSources.intervalMinutes', { minutes: Math.max(1, Math.round(ms / 60_000)) });
}

function SkillSourceSheet({
  initial,
  onSaved,
  onClose,
}: {
  initial: SkillSource | null;
  onSaved: (notice: string | null) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const isEdit = initial !== null;
  const [name, setName] = useState(initial?.name ?? '');
  const [remoteUrl, setRemoteUrl] = useState(initial?.remote_url ?? '');
  const [branch, setBranch] = useState(initial?.branch ?? DEFAULT_SKILL_SOURCE_BRANCH);
  const [subpath, setSubpath] = useState(initial ? initial.subpath : DEFAULT_SKILL_SOURCE_SUBPATH);
  const [includeText, setIncludeText] = useState(initial?.include_slugs.join(', ') ?? '');
  const [intervalMs, setIntervalMs] = useState<number>(initial?.auto_sync_interval_ms ?? DEFAULT_SKILL_SOURCE_INTERVAL_MS);
  const [enabled, setEnabled] = useState<boolean>(initial?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const presetMatches = INTERVAL_PRESETS.some((p) => p.ms === intervalMs);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const payload = {
        name: name.trim(),
        remote_url: remoteUrl.trim(),
        branch: branch.trim() || DEFAULT_SKILL_SOURCE_BRANCH,
        subpath: subpath.trim(),
        include_slugs: includeText,
        auto_sync_interval_ms: intervalMs,
        enabled,
      };
      if (isEdit) {
        const res = await put<{ source: SkillSource; sync?: SkillSourceSyncResult }>(
          `/api/skill-sources/${encodeURIComponent(initial.id)}`,
          { ...payload, sync: enabled },
        );
        const notice = res.sync && !res.sync.error
          ? t(res.sync.changed ? 'know.skillSources.syncedNotice' : 'know.skillSources.unchangedNotice', {
            name: res.source.name,
            commit: shortSha(res.sync.commit),
            count: res.sync.synced_slugs.length,
          })
          : null;
        onSaved(notice);
      } else {
        const res = await post<{ source: SkillSource; sync?: SkillSourceSyncResult }>(
          '/api/skill-sources',
          { ...payload, auto_sync: enabled },
        );
        const notice = res.sync && !res.sync.error
          ? t('know.skillSources.syncedNotice', {
            name: res.source.name,
            commit: shortSha(res.sync.commit),
            count: res.sync.synced_slugs.length,
          })
          : null;
        onSaved(notice);
      }
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <SheetContent
        title={isEdit ? t('know.skillSources.editTitle') : t('know.skillSources.createTitle')}
        footer={(
          <>
            <Button
              variant="primary"
              disabled={busy || !name.trim() || !remoteUrl.trim()}
              onClick={() => void submit()}
            >
              {busy ? t('know.skillSources.saving') : t('know.skillSources.saveBtn')}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </Button>
          </>
        )}
      >
        <div className="grid grid-cols-1 gap-4">
          <Field label={t('know.skillSources.fieldName')}>
            <Input
              aria-label={t('know.skillSources.fieldName')}
              placeholder={t('know.skillSources.fieldNamePlaceholder')}
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label={t('know.skillSources.fieldUrl')}>
            <Input
              aria-label={t('know.skillSources.fieldUrl')}
              placeholder={t('know.skillSources.fieldUrlPlaceholder')}
              value={remoteUrl}
              disabled={busy}
              onChange={(e) => setRemoteUrl(e.target.value)}
            />
          </Field>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t('know.skillSources.fieldBranch')}>
              <Input
                aria-label={t('know.skillSources.fieldBranch')}
                value={branch}
                disabled={busy}
                onChange={(e) => setBranch(e.target.value)}
              />
            </Field>
            <Field label={t('know.skillSources.fieldSubpath')}>
              <Input
                aria-label={t('know.skillSources.fieldSubpath')}
                placeholder={t('know.skillSources.fieldSubpathPlaceholder')}
                value={subpath}
                disabled={busy}
                onChange={(e) => setSubpath(e.target.value)}
              />
            </Field>
          </div>
          <Field label={t('know.skillSources.fieldInclude')}>
            <Input
              aria-label={t('know.skillSources.fieldInclude')}
              placeholder={t('know.skillSources.fieldIncludePlaceholder')}
              value={includeText}
              disabled={busy}
              onChange={(e) => setIncludeText(e.target.value)}
            />
          </Field>
          <Field label={t('know.skillSources.fieldInterval')}>
            <Select
              aria-label={t('know.skillSources.fieldInterval')}
              wrapperClassName="flex"
              value={String(intervalMs)}
              disabled={busy}
              onChange={(e) => setIntervalMs(Number(e.target.value))}
            >
              {!presetMatches ? (
                <Option value={String(intervalMs)}>{formatInterval(intervalMs, t)}</Option>
              ) : null}
              {INTERVAL_PRESETS.map((preset) => (
                <Option key={preset.ms} value={String(preset.ms)}>
                  {preset.kind === 'manual'
                    ? t('know.skillSources.intervalManual')
                    : preset.kind === 'hours'
                      ? t('know.skillSources.intervalHours', { hours: preset.value })
                      : t('know.skillSources.intervalMinutes', { minutes: preset.value })}
                </Option>
              ))}
            </Select>
          </Field>
          {isEdit ? (
            <Choice>
              <Checkbox
                checked={enabled}
                disabled={busy}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              {t('know.skillSources.fieldEnabled')}
            </Choice>
          ) : null}
          {error ? <Problem role="alert">{error}</Problem> : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function SkillSourcesPanel() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data: sources = [], isPending, error } = useQuery(skillSourcesQuery);

  const [editing, setEditing] = useState<{ mode: 'create' } | { mode: 'edit'; source: SkillSource } | null>(null);
  const [deleting, setDeleting] = useState<SkillSource | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refreshAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: SKILL_SOURCES }),
      queryClient.invalidateQueries({ queryKey: KNOWLEDGE }),
    ]);
  };

  const syncOne = async (source: SkillSource) => {
    setSyncingId(source.id);
    setActionError(null);
    setNotice(null);
    try {
      const res = await post<SkillSourceSyncResult>(`/api/skill-sources/${encodeURIComponent(source.id)}/sync`);
      await refreshAll();
      if (res.error) {
        setActionError(res.error);
      } else {
        setNotice(t(res.changed ? 'know.skillSources.syncedNotice' : 'know.skillSources.unchangedNotice', {
          name: source.name,
          commit: shortSha(res.commit),
          count: res.synced_slugs.length,
        }));
      }
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setSyncingId(null);
    }
  };

  const syncAll = async () => {
    setSyncingAll(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await post<{ results: SkillSourceSyncResult[]; sources: SkillSource[] }>('/api/skill-sources/sync-all');
      await refreshAll();
      const changed = res.results.filter((r) => r.changed).length;
      const failed = res.results.filter((r) => Boolean(r.error)).length;
      setNotice(t('know.skillSources.syncAllNotice', { total: res.results.length, changed, failed }));
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setSyncingAll(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setActionError(null);
    try {
      await del(`/api/skill-sources/${encodeURIComponent(deleting.id)}`);
      setDeleting(null);
      await refreshAll();
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <section aria-label={t('know.skillSources.aria')} className="grid gap-3">
      <SectionTitle
        count={sources.length > 0 ? sources.length : undefined}
        action={(
          <div className="flex flex-wrap items-center gap-1.5">
            {sources.length > 0 ? (
              <Button
                type="button"
                size="sm"
                disabled={syncingAll || syncingId !== null}
                onClick={() => void syncAll()}
              >
                <RefreshCw className={cn('size-3.5', syncingAll && 'animate-spin')} aria-hidden="true" />
                {syncingAll ? t('know.skillSources.syncing') : t('know.skillSources.syncAllBtn')}
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="primary" onClick={() => setEditing({ mode: 'create' })}>
              <Plus className="size-3.5" aria-hidden="true" />
              {t('know.skillSources.addBtn')}
            </Button>
          </div>
        )}
      >
        {t('know.skillSources.title')}
      </SectionTitle>
      <Note className="-mt-2 text-xs">{t('know.skillSources.desc')}</Note>

      {error ? <Problem role="alert">{error.message}</Problem> : null}
      {actionError && !deleting ? <Problem role="alert">{actionError}</Problem> : null}
      {notice ? (
        <Callout tone="plain" role="status">{notice}</Callout>
      ) : null}

      {isPending ? null : sources.length === 0 ? (
        <Empty icon={<GitBranch />} title={t('know.skillSources.emptyTitle')}>
          {t('know.skillSources.emptyBody')}
        </Empty>
      ) : (
        <Rows>
          <ul className="divide-y divide-border">
            {sources.map((source) => {
              const busy = syncingId === source.id || syncingAll;
              const tone = !source.enabled
                ? 'ended'
                : source.sync_error
                  ? 'failed'
                  : source.published_commit
                    ? 'success'
                    : 'waiting';
              return (
                <li key={source.id} aria-label={source.name} className="px-3.5 py-3 text-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Dot tone={tone} />
                        <span className={cn('font-semibold wrap-anywhere', !source.enabled && 'text-muted-foreground')}>
                          {source.name}
                        </span>
                        {!source.enabled ? (
                          <Badge tone="ended">{t('know.skillSources.disabledBadge')}</Badge>
                        ) : null}
                        <Mono className="text-[11px]">
                          {source.branch}{source.subpath ? ` · ${source.subpath}` : ` · ${t('know.skillSources.rootSubpath')}`}
                        </Mono>
                        {source.published_commit ? (
                          <Badge tone="plain" className="font-mono text-[11px]">{shortSha(source.published_commit)}</Badge>
                        ) : null}
                      </div>

                      <p className="mt-1 text-xs text-muted-foreground font-mono wrap-anywhere">{source.remote_url}</p>

                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {source.synced_slugs.length > 0 ? (
                          source.synced_slugs.map((slug) => (
                            <Badge key={slug} tone="plain">{slug}</Badge>
                          ))
                        ) : (
                          <span className="text-xs text-faint">{t('know.skillSources.noSyncedSlugs')}</span>
                        )}
                      </div>

                      {source.skipped_slugs.length > 0 ? (
                        <p className="mt-1.5 text-xs text-waiting-foreground wrap-anywhere">
                          {t('know.skillSources.skippedTitle')}:{' '}
                          {source.skipped_slugs.map((s) => `${s.slug} (${s.reason})`).join('; ')}
                        </p>
                      ) : null}

                      {source.sync_error ? (
                        <Problem role="alert" className="mt-2 text-xs">{source.sync_error}</Problem>
                      ) : null}

                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-faint">
                        <span>{formatInterval(source.auto_sync_interval_ms, t)}</span>
                        {source.last_synced_at ? (
                          <Time at={source.last_synced_at} prefix={t('know.skillSources.lastSyncedPrefix')} />
                        ) : (
                          <span>{t('know.skillSources.neverSynced')}</span>
                        )}
                        {source.last_checked_at && source.last_checked_at !== source.last_synced_at ? (
                          <Time at={source.last_checked_at} prefix={t('know.skillSources.lastCheckedPrefix')} />
                        ) : null}
                      </div>
                    </div>

                    <div className="flex flex-none flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy || !source.enabled}
                        onClick={() => void syncOne(source)}
                      >
                        <RefreshCw className={cn('size-3.5', syncingId === source.id && 'animate-spin')} aria-hidden="true" />
                        {syncingId === source.id ? t('know.skillSources.syncing') : t('know.skillSources.syncNowBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setEditing({ mode: 'edit', source })}
                      >
                        <Pencil className="size-3.5" aria-hidden="true" />
                        {t('know.skillSources.editBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => { setActionError(null); setDeleting(source); }}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        {t('know.skillSources.deleteBtn')}
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </Rows>
      )}

      {editing ? (
        <SkillSourceSheet
          initial={editing.mode === 'edit' ? editing.source : null}
          onSaved={(msg) => {
            setEditing(null);
            setNotice(msg);
            void refreshAll();
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}

      <Confirm
        open={deleting !== null}
        title={deleting ? t('know.skillSources.deleteConfirmTitle', { name: deleting.name }) : ''}
        description={t('know.skillSources.deleteConfirmDesc')}
        confirm={t('know.skillSources.deleteConfirmBtn')}
        busy={deleteBusy}
        error={deleting ? actionError : null}
        onConfirm={() => void confirmDelete()}
        onCancel={() => { setDeleting(null); setActionError(null); }}
      />
    </section>
  );
}

export function SkillSourcesQuickBar() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data: sources = [] } = useQuery(skillSourcesQuery);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'failed'; text: string } | null>(null);

  if (sources.length === 0) return null;

  const enabledSources = sources.filter((s) => s.enabled);
  const totalSkills = enabledSources.reduce((sum, s) => sum + s.synced_slugs.length, 0);
  const errorCount = enabledSources.filter((s) => Boolean(s.sync_error)).length;

  const syncAll = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await post<{ results: SkillSourceSyncResult[]; sources: SkillSource[] }>('/api/skill-sources/sync-all');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SKILL_SOURCES }),
        queryClient.invalidateQueries({ queryKey: KNOWLEDGE }),
      ]);
      const changed = res.results.filter((r) => r.changed).length;
      const failed = res.results.filter((r) => Boolean(r.error)).length;
      setFeedback({
        tone: failed > 0 ? 'failed' : 'success',
        text: t('know.skillSources.syncAllNotice', { total: res.results.length, changed, failed }),
      });
    } catch (err) {
      setFeedback({ tone: 'failed', text: messageOf(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-slot="skill-sources-quickbar"
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface/60 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Dot tone={errorCount > 0 ? 'failed' : 'success'} />
        <span className="font-medium text-foreground">
          {t('know.skillSources.quickBarSummary', { enabled: enabledSources.length, skills: totalSkills })}
        </span>
        {errorCount > 0 ? (
          <Badge tone="failed">{t('know.skillSources.quickBarErrors', { count: errorCount })}</Badge>
        ) : null}
        {feedback ? (
          <span className={cn(feedback.tone === 'failed' ? 'text-failed-foreground' : 'text-success-foreground')}>
            {feedback.text}
          </span>
        ) : null}
      </div>
      <div className="flex flex-none items-center gap-1.5">
        <Button type="button" size="sm" disabled={busy} onClick={() => void syncAll()}>
          <RefreshCw className={cn('size-3.5', busy && 'animate-spin')} aria-hidden="true" />
          {busy ? t('know.skillSources.syncing') : t('know.skillSources.syncAllBtn')}
        </Button>
        <Button type="button" size="sm" variant="ghost" asChild>
          <Link to="/knowledge?view=access">{t('know.skillSources.manageLink')}</Link>
        </Button>
      </div>
    </div>
  );
}
