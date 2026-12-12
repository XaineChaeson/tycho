// Responsive left-sidebar (desktop >= wide) / scrollable pill strip (mobile) navigation for Agent Settings.
import {
  AlertTriangle,
  BookText,
  Cpu,
  FolderGit2,
  ShieldCheck,
  SlidersHorizontal,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { memo, useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export type AgentSettingsSectionId =
  | 'general'
  | 'runtime'
  | 'preferences'
  | 'sources'
  | 'dispatch'
  | 'team'
  | 'danger';

export interface AgentSettingsSectionSpec {
  id: AgentSettingsSectionId;
  labelKey: MessageKey;
  descKey: MessageKey;
  icon: LucideIcon;
  danger?: boolean;
}

export const AGENT_SETTINGS_SECTIONS: readonly AgentSettingsSectionSpec[] = [
  {
    id: 'general',
    labelKey: 'v1.agentSettings.secGeneral',
    descKey: 'v1.agentSettings.secGeneralDesc',
    icon: SlidersHorizontal,
  },
  {
    id: 'runtime',
    labelKey: 'v1.agentSettings.secRuntime',
    descKey: 'v1.agentSettings.secRuntimeDesc',
    icon: Cpu,
  },
  {
    id: 'preferences',
    labelKey: 'v1.agentSettings.secPreferences',
    descKey: 'v1.agentSettings.secPreferencesDesc',
    icon: BookText,
  },
  {
    id: 'sources',
    labelKey: 'v1.agentSettings.secSources',
    descKey: 'v1.agentSettings.secSourcesDesc',
    icon: FolderGit2,
  },
  {
    id: 'dispatch',
    labelKey: 'v1.agentSettings.secDispatch',
    descKey: 'v1.agentSettings.secDispatchDesc',
    icon: ShieldCheck,
  },
  {
    id: 'team',
    labelKey: 'v1.agentSettings.secTeam',
    descKey: 'v1.agentSettings.secTeamDesc',
    icon: Users,
  },
  {
    id: 'danger',
    labelKey: 'v1.agentSettings.secDanger',
    descKey: 'v1.agentSettings.secDangerDesc',
    icon: AlertTriangle,
    danger: true,
  },
] as const;

const VALID_SECTIONS = new Set<string>(AGENT_SETTINGS_SECTIONS.map((s) => s.id));

export function parseAgentSettingsSection(raw: string | null): AgentSettingsSectionId {
  if (raw && VALID_SECTIONS.has(raw)) return raw as AgentSettingsSectionId;
  return 'general';
}

export function agentSettingsSectionTarget(
  currentSearch: string,
  section: AgentSettingsSectionId,
): { search: string } {
  const next = new URLSearchParams(currentSearch);
  if (section === 'general') next.delete('section');
  else next.set('section', section);
  const qs = next.toString();
  return { search: qs ? `?${qs}` : '' };
}

export const AgentSettingsNav = memo(function AgentSettingsNav({
  active,
  search,
  dirtySections,
  badges,
}: {
  active: AgentSettingsSectionId;
  search: string;
  dirtySections: ReadonlySet<AgentSettingsSectionId>;
  badges?: Partial<Record<AgentSettingsSectionId, number>>;
}) {
  const { t } = useI18n();
  const activeRef = useRef<HTMLAnchorElement | null>(null);

  useEffect(() => {
    const el = activeRef.current;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [active]);

  return (
    <nav
      data-slot="agent-settings-nav"
      aria-label={t('v1.agentSettings.navAria')}
      className="min-w-0 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] wide:overflow-y-auto wide:overscroll-contain wide:border-e wide:border-b-0 wide:bg-transparent wide:px-3 wide:py-5"
    >
      <ul className="flex items-center gap-1.5 overflow-x-auto overscroll-x-contain px-3 py-2 [scrollbar-width:none] wide:flex-col wide:items-stretch wide:gap-0.5 wide:overflow-visible wide:p-0">
        {AGENT_SETTINGS_SECTIONS.map((section) => {
          const isActive = active === section.id;
          const isDirty = dirtySections.has(section.id);
          const count = badges?.[section.id];
          const Icon = section.icon;
          const to = agentSettingsSectionTarget(search, section.id);

          return (
            <li
              key={section.id}
              className={cn(
                'flex-none wide:flex-auto',
                section.danger && 'wide:mt-2 wide:border-t wide:border-[var(--border-subtle)] wide:pt-2',
              )}
            >
              <Link
                ref={isActive ? activeRef : undefined}
                to={to}
                replace
                aria-current={isActive ? 'page' : undefined}
                data-settings-section={section.id}
                data-dirty={isDirty ? 'true' : undefined}
                className={cn(
                  'inline-flex min-h-[40px] items-center gap-2 rounded-full border border-transparent px-3 text-xs font-medium whitespace-nowrap no-underline transition-[background-color,color,border-color] duration-150 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-focus)] wide:min-h-9 wide:w-full wide:rounded-[var(--radius-v1-sm)] wide:px-3 wide:text-[13px]',
                  section.danger
                    ? isActive
                      ? 'border-[var(--failed-border)] bg-[var(--state-failed-soft)] font-semibold text-[var(--state-failed)] wide:border-transparent'
                      : 'text-[var(--fg-secondary)] hover:bg-[var(--state-failed-soft)] hover:text-[var(--state-failed)]'
                    : isActive
                      ? 'border-[var(--accent-border)] bg-[var(--bg-active)] font-semibold text-[var(--accent)] wide:border-transparent'
                      : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                )}
              >
                <Icon className="size-4 flex-none" strokeWidth={1.65} aria-hidden="true" />
                <span>{t(section.labelKey)}</span>
                {isDirty ? (
                  <span
                    data-slot="section-dirty-dot"
                    aria-label={t('v1.agentSettings.dirtySectionAria')}
                    title={t('v1.agentSettings.dirtySectionAria')}
                    className="size-1.5 flex-none rounded-full bg-[var(--accent)] wide:ml-auto"
                  />
                ) : typeof count === 'number' && count > 0 ? (
                  <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums wide:ml-auto">
                    {count}
                  </span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}, (a,b) => a.active === b.active && a.search === b.search && a.badges === b.badges &&
  a.dirtySections.size === b.dirtySections.size && [...a.dirtySections].every(key => b.dirtySections.has(key)));
