import type { Usage } from '../adapters/types.ts';
import type { LeadTurnSteerOutcome, NodeLeadTurnErrorKind, NodeLeadTurnProcessEvent, NodeLeadTurnSteerSettlement } from '../shared/node-protocol.ts';
import type { ExecutionDecision, ExecutionRequestSnapshot, IsolatedLaunchSpec } from './execution-isolation.ts';
import type { ContextRow, MessageRow } from './messages.ts';
import type { Material } from './router-material.ts';
import type { RouterLaunch } from './session-host.ts';
import type { ToolDefinition } from './tools.ts';

export type RemoteLeadPlacement =
  | { mode: 'host'; fallbackReason?: string }
  | { mode: 'queue'; reason: string }
  | { mode: 'machine'; machineId: string; machineUid: string; localAccess: 'readonly' | 'controller' };

export interface RemoteLeadTurnRunner {
  shouldHandle(projectId: string, leadId: string | null): RemoteLeadPlacement;
  resolveLaunch?(projectId: string, leadId: string | null, machineId: string): Promise<RouterLaunch>;
  runTurn(args: {
    projectId: string;
    leadId: string | null;
    machineId: string;
    machineUid: string;
    localAccess: 'readonly' | 'controller';
    context: ContextRow;
    message: MessageRow;
    attached: MessageRow[];
    prompt: string;
    material: Material | null;
    knowledgeCatalog: string;
    mountedTools?: ToolDefinition[];
    inputText: string;
    spec: RouterLaunch;
    turnTimeoutMs: number;
    executionRequest?: ExecutionRequestSnapshot;
    executionDecision?: ExecutionDecision;
    isolatedLaunch?: IsolatedLaunchSpec | null;
    onDraft: (text: string) => void;
    onProcessEvents?: (batch: {
      turnId: string;
      machineId: string;
      events: readonly NodeLeadTurnProcessEvent[];
      firstSeq?: number;
      dropped?: number;
      flush?: boolean;
    }) => void;
    onStatusUnknown?: (unknown: boolean) => void;
    onSteerOutcomes?: (outcomes: readonly NodeLeadTurnSteerSettlement[]) => void;
    onSteerReady?: () => void;
  }): Promise<{
    ok: boolean;
    replied: boolean;
    finalText?: string;
    sessionRef?: string;
    confirmed?: import('../shared/router-model.ts').RouterModel;
    version?: string;
    contextTokens?: number;
    initSeen?: boolean;
    resumed?: boolean;
    exitCode?: number | null;
    toolsAdmitted?: number;
    // The machine's own name for this turn, and what it reported using: the host writes the
    // use once per turn, so a settlement that somehow arrives twice cannot count twice
    // (docs/design/usage.md §2).
    turnId?: string;
    usage?: Usage[];
    error?: string;
    interrupted?: boolean;
    notDelivered?: boolean;
    outcomeUnknown?: boolean;
    executionDenied?: boolean;
    executionSuspended?: boolean;
    // The machine's own reading of its executor's result line, passed home as it stands. Absent
    // for a machine that does not report one, and absent for a turn that did not fail.
    errorKind?: NodeLeadTurnErrorKind | 'quota';
    toolActivity?: boolean;
  }>;
  stopTurn?(projectId: string, leadId: string | null): Promise<void>;
  steerTurn?(
    projectId: string,
    leadId: string | null,
    text: string,
    messageIds: readonly string[],
  ): Promise<{ steered: boolean; outcome?: LeadTurnSteerOutcome; requestId?: string; reason?: string }>;
}
