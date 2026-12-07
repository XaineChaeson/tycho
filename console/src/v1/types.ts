// Shared types and route contracts for the Console v1 bypass shell (`#/v1/*`).
// Consumed across PR-A1 (shell/primitives) and parallel feature PRs A2-A6.
import type { Project, ProjectLead, ProjectRootRuntime } from '@/lib/types';

export type V1ThemeChoice = 'system' | 'light' | 'dark';

export type V1SemanticTone =
  | 'running'
  | 'info'
  | 'warn'
  | 'error'
  | 'failover'
  | 'idle'
  | 'unknown';

export type V1GlobalNavId = 'dispatch' | 'inbox' | 'wiki' | 'compute' | 'system';

export type V1ProjectTab = 'chat' | 'work' | 'files' | 'wiki' | 'settings';

export const V1_PROJECT_TABS: readonly V1ProjectTab[] = [
  'chat',
  'work',
  'files',
  'wiki',
  'settings',
];

export function isV1ProjectTab(value: string | undefined): value is V1ProjectTab {
  return value === 'chat'
    || value === 'work'
    || value === 'files'
    || value === 'wiki'
    || value === 'settings';
}

export interface V1ProjectWorkspaceContext {
  projectId: string;
  project: Project;
  leads: readonly ProjectLead[];
  rootRuntime?: ProjectRootRuntime;
  activeTab: V1ProjectTab;
  leadId: string | null;
}

export interface V1ShellOutletContext {
  openMobileMenu: () => void;
  openPalette: () => void;
  openNewProject: () => void;
}

export interface V1WikiViewProps {
  projectId?: string;
}

export interface V1TimelinePanelProps {
  projectId?: string;
  leadId?: string | null;
  compact?: boolean;
}
