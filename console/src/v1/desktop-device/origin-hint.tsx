// Subtle per-project origin hints for Chat Composer and verified desktop source badges
// on owner messages & Worker queued inputs. Never shows raw internal IDs or local paths.
import { AlertCircle, Laptop } from 'lucide-react';
import { Link } from 'react-router';
import { mentionsLocalDevice, type ResolvedMessageOrigin } from '@shared/client-device.ts';
import type { ComposerReference } from '@shared/composer-references.ts';
import { openDesktopExecutionDialog, safeName, useDesktopDeviceBridge } from '@/lib/desktop-device';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export function ComposerOriginHint({ agentId }: { agentId: string }) {
  const { t } = useI18n();
  const { inDesktop, device, unsupported, bridge } = useDesktopDeviceBridge(agentId);
  if ((!inDesktop && !device) || unsupported) return null;

  const projectState = device?.project_state ?? device?.execution_state ?? 'console_only';
  const machineName = safeName(device?.machine_id ?? bridge?.machine_id) || t('v1.desktop.defaultName');

  if (bridge?.stage === 'revoked') {
    return (
      <button
        type="button"
        data-slot="composer-origin-hint"
        data-origin-state="revoked"
        onClick={openDesktopExecutionDialog}
        className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2 text-[11px] text-[var(--state-failed)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] sm:min-h-6"
      >
        <Laptop className="size-3 flex-none" strokeWidth={1.7} aria-hidden="true" />
        <span>{t('v1.desktop.statusDeviceRevoked')}</span>
        <span className="font-medium underline underline-offset-2">{t('v1.desktop.resetIdentityShort')}</span>
      </button>
    );
  }

  if (bridge && ['ambiguous', 'other_host', 'invalid_node', 'pending_cli', 'error', 'unsupported'].includes(bridge.stage)) {
    return (
      <button type="button" data-slot="composer-origin-hint" onClick={openDesktopExecutionDialog}
        className="min-h-10 px-2 text-xs text-[var(--fg-secondary)] underline underline-offset-2 focus-visible:ring-2 sm:min-h-6">
        {t('v1.desktop.checkDevice')}
      </button>
    );
  }

  if (projectState === 'ready' && machineName) {
    return (
      <button
        type="button"
        data-slot="composer-origin-hint"
        data-origin-state="ready"
        onClick={openDesktopExecutionDialog}
        className="inline-flex min-h-10 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-[11px] text-[var(--fg-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] sm:min-h-6 sm:px-1.5"
      >
        <Laptop className="size-3 flex-none text-[var(--state-success)]" strokeWidth={1.7} aria-hidden="true" />
        <span className="max-w-[140px] truncate">{t('v1.desktop.composerReady', { machine: machineName })}</span>
      </button>
    );
  }

  if (projectState === 'unauthorized_project') {
    return (
      <span
        data-slot="composer-origin-hint"
        data-origin-state="unauthorized_project"
        className="inline-flex items-center gap-1.5 rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-2 py-0.5 text-[11px] text-[var(--state-waiting)]"
      >
        <Laptop className="size-3 flex-none" strokeWidth={1.7} aria-hidden="true" />
        <span>{t('v1.desktop.composerUnauthorized')}</span>
        <Link
          to={`/agents/${encodeURIComponent(agentId)}/settings?section=sources`}
          className="font-medium underline underline-offset-2"
        >
          {t('v1.desktop.composerAuthorizeLink')}
        </Link>
      </span>
    );
  }

  if (projectState === 'offline') {
    return (
      <button
        type="button"
        data-slot="composer-origin-hint"
        data-origin-state="offline"
        onClick={openDesktopExecutionDialog}
        className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-2 text-[11px] text-[var(--state-waiting)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] sm:min-h-6"
      >
        <Laptop className="size-3 flex-none" strokeWidth={1.7} aria-hidden="true" />
        <span>{t('v1.desktop.composerOffline')}</span>
        <span className="font-medium underline underline-offset-2">{t('v1.desktop.composerRetryInline')}</span>
      </button>
    );
  }

  if (projectState === 'revoked_or_superseded') {
    return (
      <button
        type="button"
        data-slot="composer-origin-hint"
        data-origin-state="revoked_or_superseded"
        onClick={openDesktopExecutionDialog}
        className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-2 text-[11px] text-[var(--state-waiting)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] sm:min-h-6"
      >
        <Laptop className="size-3 flex-none" strokeWidth={1.7} aria-hidden="true" />
        <span>{t('v1.desktop.composerRevoked')}</span>
        <span className="font-medium underline underline-offset-2">{t('v1.desktop.composerRetryInline')}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      data-slot="composer-origin-hint"
      data-origin-state="console_only"
      onClick={openDesktopExecutionDialog}
      className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-xs)] px-2 text-[11px] text-[var(--fg-tertiary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] sm:min-h-6 sm:px-1.5"
    >
      <Laptop className="size-3 flex-none" strokeWidth={1.65} aria-hidden="true" />
      <span>{t(bridge?.existing_node_detected ? 'v1.desktop.candidate' : 'v1.desktop.composerConsoleOnly')}</span>
      <span className="font-medium text-[var(--accent)]">{t('v1.desktop.composerEnableInline')}</span>
    </button>
  );
}

/** Calm non-blocking hint shown only in browser sessions when draft mentions "本机" without an explicit @machine/@pool target. */
export function ComposerBrowserLocalBanner({
  agentId,
  draft,
  references,
}: {
  agentId: string;
  draft: string;
  references: readonly ComposerReference[];
}) {
  const { t } = useI18n();
  const { inDesktop, device } = useDesktopDeviceBridge(agentId);
  if (inDesktop || device) return null;
  if (!mentionsLocalDevice(draft)) return null;
  if (references.some((ref) => ref.kind === 'machine' || ref.kind === 'pool')) return null;

  return (
    <div
      role="status"
      data-slot="composer-browser-local-hint"
      className="flex items-start gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11px] leading-4 text-[var(--fg-secondary)]"
    >
      <AlertCircle className="mt-0.5 size-3.5 flex-none text-[var(--state-waiting)]" strokeWidth={1.7} aria-hidden="true" />
      <span>{t('v1.desktop.composerBrowserLocalHint')}</span>
    </div>
  );
}

function originStatusSuffixKey(origin: ResolvedMessageOrigin): string | null {
  switch (origin.state) {
    case 'console_only': return 'v1.desktop.originSuffixConsoleOnly';
    case 'offline': return 'v1.desktop.originSuffixOffline';
    case 'unauthorized_project': return 'v1.desktop.originSuffixUnauthorized';
    case 'revoked_or_superseded': return 'v1.desktop.originSuffixRevoked';
    default: return null;
  }
}

/** Displays verified Desktop origin beside an owner message or Worker queued input. */
export function MessageOriginBadge({
  origin,
  className,
}: {
  origin?: ResolvedMessageOrigin;
  className?: string;
}) {
  const { t } = useI18n();
  if (!origin || origin.kind !== 'desktop') return null;

  const displayName = safeName(origin.machine_id || origin.device_label) || t('v1.desktop.defaultName');
  const suffixKey = originStatusSuffixKey(origin);
  const suffix = suffixKey ? t(suffixKey) : null;
  const label = suffix ? `${displayName} · ${suffix}` : displayName;

  return (
    <span
      data-slot="message-origin-badge"
      data-origin-state={origin.state}
      title={t('v1.desktop.originFrom', { name: label })}
      className={cn(
        'inline-flex max-w-[200px] items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 py-0.5 text-[10.5px] leading-none',
        origin.state === 'ready' || origin.state === 'console_only'
          ? 'bg-[var(--surface-subtle)] text-[var(--fg-secondary)]'
          : 'bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]',
        className,
      )}
    >
      <Laptop className="size-2.5 flex-none" strokeWidth={1.7} aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  );
}
