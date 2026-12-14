// Restrained Linear/Notion-style editor for an agent's icon (curated Lucide glyph, single emoji,
// or 1-2 char monogram) and 8-color OKLCH badge accent. Used both inline in Agent Settings and
// inside a compact dialog triggered from the sidebar `...` quick menu.
import { useQueryClient } from '@tanstack/react-query';
import { Check, RotateCcw } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import {
  AGENT_COLOR_IDS,
  AGENT_ICON_IDS,
  DEFAULT_AGENT_COLOR,
  deriveAgentColor,
  effectiveProjectIdentity,
  fallbackAgentAbbr,
  isAgentIconId,
  isDefaultAgentIdentity,
  isSingleEmoji,
  isValidAgentAbbr,
  validateAgentIdentity,
  type AgentColorId,
  type AgentIconId,
  type AgentIdentity,
  type AgentIdentityKind,
} from '@shared/agent-identity.ts';
import { AgentIdentityGlyph } from '@/components/agent-icon';
import { ProjectMark } from '@/components/bits';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { withProject } from '@/lib/projects';
import { projectsQuery, sidebarProjectsQuery, type SidebarProjectsPayload } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';
import type { Project } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Button } from '../primitives.tsx';

const QUICK_EMOJIS = [
  '🚀', '⚡', '🧠', '🛠️', '💻', '🔬', '📚', '🏠',
  '❤️', '🌿', '📅', '📊', '🔐', '🌐', '💬', '🎯',
  '✨', '🧭', '🧩', '📝', '📦', '🎨', '🛰️', '🤖',
] as const;

interface IdentityDraftState {
  kind: AgentIdentityKind;
  icon: AgentIconId;
  emoji: string;
  abbr: string;
  color: AgentColorId;
}

function initialDraftOf(
  agentId: string,
  agentName: string,
  identity: AgentIdentity | null | undefined,
  identityAuto?: boolean,
): IdentityDraftState {
  const effective = effectiveProjectIdentity(agentId, agentName, identity);
  const color = effective.identity.color;
  const isAuto = identityAuto ?? effective.auto;
  if (identity?.kind === 'icon' && isAgentIconId(identity.value)) {
    return { kind: 'icon', icon: identity.value, emoji: QUICK_EMOJIS[0], abbr: '', color };
  }
  if (identity?.kind === 'emoji' && identity.value.trim() !== '') {
    return { kind: 'emoji', icon: 'terminal', emoji: identity.value, abbr: '', color };
  }
  return {
    kind: 'abbr',
    icon: 'terminal',
    emoji: QUICK_EMOJIS[0],
    abbr: isAuto ? '' : (identity?.kind === 'abbr' ? identity.value : ''),
    color,
  };
}

function buildPreviewIdentity(draft: IdentityDraftState, agentName: string): AgentIdentity {
  if (draft.kind === 'icon') {
    return { kind: 'icon', value: draft.icon, color: draft.color };
  }
  if (draft.kind === 'emoji') {
    const trimmed = draft.emoji.trim();
    if (!isSingleEmoji(trimmed)) return { kind: 'abbr', value: '', color: draft.color };
    return { kind: 'emoji', value: trimmed, color: draft.color };
  }
  const abbr = draft.abbr.trim();
  if (!isValidAgentAbbr(abbr)) return { kind: 'abbr', value: '', color: draft.color };
  // Preserve explicit slate choice by storing the fallback monogram so validateAgentIdentity does not collapse it to auto.
  const value = abbr === '' && draft.color === DEFAULT_AGENT_COLOR ? fallbackAgentAbbr(agentName) : abbr;
  return { kind: 'abbr', value, color: draft.color };
}

export function AgentIdentityEditor({
  agentId,
  agentName,
  currentIdentity,
  identityAuto,
  onSaved,
  onCancel,
  inline = false,
  onPreviewChange,
}: {
  agentId: string;
  agentName: string;
  currentIdentity: AgentIdentity | null | undefined;
  identityAuto?: boolean;
  onSaved?: (saved: AgentIdentity | null) => void;
  onCancel?: () => void;
  inline?: boolean;
  onPreviewChange?: (preview: AgentIdentity | null) => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const emojiInputId = useId();
  const abbrInputId = useId();
  const [draft, setDraft] = useState<IdentityDraftState>(
    () => initialDraftOf(agentId, agentName, currentIdentity, identityAuto),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(initialDraftOf(agentId, agentName, currentIdentity, identityAuto));
    setError(null);
  }, [agentId, agentName, currentIdentity, identityAuto]);

  const previewIdentity = useMemo(() => buildPreviewIdentity(draft, agentName), [draft, agentName]);
  const fallback = useMemo(() => fallbackAgentAbbr(agentName), [agentName]);
  const autoColor = useMemo(() => deriveAgentColor(agentId, agentName), [agentId, agentName]);

  useEffect(() => {
    onPreviewChange?.(previewIdentity);
  }, [onPreviewChange, previewIdentity]);

  const validationError = useMemo(() => {
    if (draft.kind === 'emoji' && !isSingleEmoji(draft.emoji)) {
      return t('v1.identity.errInvalidEmoji');
    }
    if (draft.kind === 'abbr' && !isValidAgentAbbr(draft.abbr)) {
      return t('v1.identity.errInvalidAbbr');
    }
    return null;
  }, [draft, t]);

  async function persist(nextIdentity: AgentIdentity | null): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { project: saved } = await put<{ project: Project }>(
        `/api/projects/${encodeURIComponent(agentId)}`,
        { identity: nextIdentity },
      );
      const storedIdentity = saved.identity ?? null;
      const storedAuto = saved.identity_auto ?? (nextIdentity === null);
      client.setQueryData<Project[]>(projectsQuery.queryKey, (prev) => (prev ? withProject(prev, saved) : prev));
      client.setQueryData<SidebarProjectsPayload>(sidebarProjectsQuery.queryKey, (prev) => (
        prev
          ? {
              ...prev,
              projects: prev.projects.map((item) => (
                item.id === saved.id
                  ? { ...item, identity: storedIdentity, identity_auto: storedAuto }
                  : item
              )),
            }
          : prev
      ));
      void invalidateDomains(client, ['projects'], { projectId: agentId });
      onSaved?.(storedIdentity);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  function handleSubmit(): void {
    const trimmedAbbr = draft.abbr.trim();
    const rawCandidate = draft.kind === 'icon'
      ? { kind: 'icon', value: draft.icon, color: draft.color }
      : draft.kind === 'emoji'
        ? { kind: 'emoji', value: draft.emoji.trim(), color: draft.color }
        : {
            kind: 'abbr',
            value: trimmedAbbr === '' && draft.color === DEFAULT_AGENT_COLOR ? fallback : trimmedAbbr,
            color: draft.color,
          };
    const checked = validateAgentIdentity(rawCandidate);
    if (!checked.ok) {
      setError(checked.code === 'invalid_emoji' ? t('v1.identity.errInvalidEmoji') : t('v1.identity.errInvalidAbbr'));
      return;
    }
    void persist(checked.value);
  }

  function handleReset(): void {
    setDraft(initialDraftOf(agentId, agentName, null, true));
    void persist(null);
  }

  const tabs: readonly { id: AgentIdentityKind; label: string }[] = [
    { id: 'icon', label: t('v1.identity.tabIcon') },
    { id: 'emoji', label: t('v1.identity.tabEmoji') },
    { id: 'abbr', label: t('v1.identity.tabAbbr') },
  ];

  const currentlyAuto = identityAuto ?? isDefaultAgentIdentity(currentIdentity);
  const isAlreadyDefault = currentlyAuto
    && draft.kind === 'abbr'
    && draft.abbr.trim() === ''
    && draft.color === autoColor;

  return (
    <div
      data-slot="v1-agent-identity-editor"
      className={cn(
        'flex flex-col gap-3.5 text-xs',
        inline && 'border-t border-[var(--border-subtle)] pt-3.5',
      )}
    >
      {/* Live dual-scale preview (dialog mode; inline mode updates the parent header directly to avoid nested cards) */}
      {!inline ? (
        <div className="flex items-center justify-between gap-3 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-3 py-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <ProjectMark
              id={agentId}
              name={agentName}
              identity={previewIdentity}
              className="size-8 rounded-[6px] text-xs"
            />
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-[13px] font-medium text-[var(--fg-primary)]">{agentName}</span>
              <span className="text-[11px] text-[var(--fg-tertiary)]">
                {t(`v1.identity.color.${draft.color}`)}
              </span>
            </div>
          </div>
          <div
            aria-label={t('v1.identity.previewLabel')}
            className="inline-flex max-w-[44%] flex-none items-center gap-1.5 rounded-[var(--radius-v1-sm)] bg-[var(--surface-chrome)] px-2 py-1 text-[12px] text-[var(--fg-secondary)]"
          >
            <ProjectMark
              id={agentId}
              name={agentName}
              identity={previewIdentity}
              className="size-[15px] rounded-[3px] text-[9.5px]"
            />
            <span className="truncate">{agentName}</span>
          </div>
        </div>
      ) : null}

      {/* Mode selector: Icon / Emoji / Monogram */}
      <div
        role="tablist"
        aria-label={t('v1.identity.sectionLabel')}
        className="grid grid-cols-3 gap-1 rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5"
      >
        {tabs.map((tab) => {
          const active = draft.kind === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              disabled={busy}
              onClick={() => { setError(null); setDraft((prev) => ({ ...prev, kind: tab.id })); }}
              className={cn(
                'h-7 cursor-pointer rounded-[var(--radius-v1-xs)] px-2 text-xs font-medium transition-[background-color,color] duration-100',
                active
                  ? 'bg-[var(--surface-elevated)] text-[var(--fg-primary)] shadow-[var(--shadow-card)]'
                  : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
              )}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Mode panel */}
      {draft.kind === 'icon' ? (
        <div
          role="group"
          aria-label={t('v1.identity.iconGridAria')}
          className="grid grid-cols-5 gap-1.5"
        >
          {AGENT_ICON_IDS.map((iconId) => {
            const active = draft.icon === iconId;
            const label = t(`v1.identity.icon.${iconId}`);
            return (
              <button
                key={iconId}
                type="button"
                aria-label={label}
                aria-pressed={active}
                title={label}
                disabled={busy}
                onClick={() => { setError(null); setDraft((prev) => ({ ...prev, kind: 'icon', icon: iconId })); }}
                className={cn(
                  'inline-flex h-8 cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] border transition-[background-color,border-color,color] duration-100',
                  active
                    ? 'border-[var(--accent-border)] bg-[var(--bg-active)] text-[var(--accent)]'
                    : 'border-transparent bg-[var(--surface-primary)] text-[var(--fg-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                )}
              >
                <AgentIdentityGlyph icon={iconId} className="size-4" />
              </button>
            );
          })}
        </div>
      ) : null}

      {draft.kind === 'emoji' ? (
        <div className="flex flex-col gap-2.5">
          <div
            role="group"
            aria-label={t('v1.identity.emojiGridAria')}
            className="grid grid-cols-8 gap-1 [.v1-drawer-dialog_&]:grid-cols-[repeat(auto-fit,minmax(44px,1fr))]"
          >
            {QUICK_EMOJIS.map((emoji) => {
              const active = draft.emoji.trim() === emoji;
              return (
                <button
                  key={emoji}
                  type="button"
                  aria-label={emoji}
                  aria-pressed={active}
                  disabled={busy}
                  onClick={() => { setError(null); setDraft((prev) => ({ ...prev, kind: 'emoji', emoji })); }}
                  className={cn(
                    'inline-flex h-8 cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] border text-base leading-none transition-[background-color,border-color] duration-100',
                    active
                      ? 'border-[var(--accent-border)] bg-[var(--bg-active)]'
                      : 'border-transparent bg-[var(--surface-primary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  {emoji}
                </button>
              );
            })}
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={emojiInputId} className="text-[11.5px] text-[var(--fg-secondary)]">
              {t('v1.identity.emojiInputLabel')}
            </label>
            <input
              id={emojiInputId}
              type="text"
              autoComplete="off"
              disabled={busy}
              value={draft.emoji}
              placeholder={t('v1.identity.emojiPlaceholder')}
              onChange={(event) => { setError(null); setDraft((prev) => ({ ...prev, kind: 'emoji', emoji: event.target.value })); }}
              className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 text-sm text-[var(--fg-primary)] placeholder:text-xs placeholder:text-[var(--fg-tertiary)]"
            />
          </div>
        </div>
      ) : null}

      {draft.kind === 'abbr' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={abbrInputId} className="text-[11.5px] text-[var(--fg-secondary)]">
            {t('v1.identity.abbrInputLabel')}
          </label>
          <input
            id={abbrInputId}
            type="text"
            autoComplete="off"
            maxLength={6}
            disabled={busy}
            value={draft.abbr}
            placeholder={t('v1.identity.abbrPlaceholder', { fallback })}
            onChange={(event) => { setError(null); setDraft((prev) => ({ ...prev, kind: 'abbr', abbr: event.target.value })); }}
            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
          />
        </div>
      ) : null}

      {/* Curated 8-color OKLCH palette */}
      <div className="flex flex-col gap-1.5">
        <span className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1.identity.colorGroupLabel')}</span>
        <div
          role="radiogroup"
          aria-label={t('v1.identity.colorGroupLabel')}
          className="flex flex-wrap items-center gap-2"
        >
          {AGENT_COLOR_IDS.map((colorId) => {
            const active = draft.color === colorId;
            const label = t(`v1.identity.color.${colorId}`);
            return (
              <button
                key={colorId}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={label}
                title={label}
                disabled={busy}
                onClick={() => { setError(null); setDraft((prev) => ({ ...prev, color: colorId })); }}
                className={cn(
                  'inline-flex size-7 cursor-pointer items-center justify-center rounded-full border transition-[transform,border-color] duration-100',
                  active
                    ? 'border-[var(--accent)] ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--surface-elevated)]'
                    : 'border-transparent hover:scale-105',
                )}
              >
                <span
                  data-agent-color={colorId}
                  className="agent-swatch inline-flex size-5 items-center justify-center rounded-full text-[var(--cta-fg)]"
                >
                  {active ? <Check className="size-3" strokeWidth={2.5} aria-hidden="true" /> : null}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {error || validationError ? (
        <p role="alert" className="text-[11.5px] text-[var(--state-failed)]">
          {error ?? validationError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
        <V1Button
          size="xs"
          variant="ghost"
          disabled={busy || isAlreadyDefault}
          onClick={handleReset}
        >
          <RotateCcw className="size-3" aria-hidden="true" />
          <span>{t('v1.identity.reset')}</span>
        </V1Button>
        <div className="flex items-center gap-1.5">
          {onCancel ? (
            <V1Button size="xs" variant="secondary" disabled={busy} onClick={onCancel}>
              {t('common.cancel')}
            </V1Button>
          ) : null}
          <V1Button
            size="xs"
            variant="primary"
            disabled={busy || validationError !== null}
            onClick={handleSubmit}
          >
            {busy ? t('common.saving') : t('v1.identity.save')}
          </V1Button>
        </div>
      </div>
    </div>
  );
}

export function AgentIdentityDialog({
  agent,
  container,
  onClose,
}: {
  agent: { id: string; name: string; identity?: AgentIdentity | null; identity_auto?: boolean } | null;
  container?: HTMLElement | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open={agent !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {agent ? (
        <DialogContent
          container={container}
          title={t('v1.identity.dialogTitle')}
          description={t('v1.identity.dialogDesc', { name: agent.name })}
          className="max-w-[400px]"
        >
          <AgentIdentityEditor
            agentId={agent.id}
            agentName={agent.name}
            currentIdentity={agent.identity}
            identityAuto={agent.identity_auto}
            onSaved={() => onClose()}
            onCancel={onClose}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
