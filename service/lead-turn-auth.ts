// Ephemeral per-turn MCP authentication registry for node-hosted Domain Leads (in-memory only).
// - Mints short-lived tokens bound to `(turnId, projectId, leadId, machineId, messageId, contextId)`
//   right when Host dispatches a `lead_turn_start` command to a remote node.
// - Stored in memory only, indexed by SHA-256 hash; never persisted to SQLite.
// - Enforces strict scope derivation from the token (never trusting tool arguments) and
//   immediate revocation on turn end or interrupt. A disconnect or degraded mode
//   suspends authentication while the original turn may still recover.
import { createHash, randomBytes } from 'node:crypto';
import type { PauseEpochToken } from './execution-policy.ts';
import type { ToolDefinition } from './tools.ts';
import { scopeKey } from './leads.ts';

export interface LeadTurnSession {
  readonly turnId: string;
  readonly projectId: string;
  // Null is the Project Router's own scope: since v1.4.0 Wave B4 it is dispatched through this
  // same channel when its project's placement names a machine.
  readonly leadId: string | null;
  readonly machineId: string;
  readonly machineUid: string;
  readonly messageId: string;
  readonly messageIds: readonly string[];
  readonly contextId: string;
  readonly pauseEpoch?: PauseEpochToken | null;
  readonly expiresAt: number;
  readonly mountedTools?: readonly ToolDefinition[];
}

interface StoredTurnGrant extends Omit<LeadTurnSession, 'messageIds'> {
  readonly messageIds: string[];
  readonly hash: string;
  readonly scope: string;
  toolsAdmitted: number;
}

const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_GRACE_MS = 15 * 60 * 1000;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function createLeadTurnAuth(options: {
  isWritable?: () => boolean;
  isMachineConnected?: (machineId: string, machineUid: string) => boolean;
  defaultTtlMs?: () => number;
  graceMs?: () => number;
  now?: () => number;
} = {}) {
  const now = options.now ?? Date.now;
  const byHash = new Map<string, StoredTurnGrant>();
  const byTurnId = new Map<string, StoredTurnGrant>();
  const byScope = new Map<string, StoredTurnGrant>();

  function deleteGrant(grant: StoredTurnGrant): void {
    byHash.delete(grant.hash);
    if (byTurnId.get(grant.turnId)?.hash === grant.hash) byTurnId.delete(grant.turnId);
    if (byScope.get(grant.scope)?.hash === grant.hash) byScope.delete(grant.scope);
  }

  function sweepExpired(): void {
    const t = now();
    for (const grant of [...byHash.values()]) {
      if (grant.expiresAt <= t) {
        deleteGrant(grant);
      }
    }
  }

  return {
    issue(input: Omit<LeadTurnSession, 'expiresAt'> & { ttlMs?: number }): string {
      sweepExpired();
      const scope = scopeKey(input.projectId, input.leadId);
      const prevTurn = byTurnId.get(input.turnId);
      if (prevTurn) deleteGrant(prevTurn);
      const prevScope = byScope.get(scope);
      if (prevScope) deleteGrant(prevScope);

      const token = randomBytes(32).toString('hex');
      const hash = sha256(token);
      const baseTtl = input.ttlMs ?? options.defaultTtlMs?.() ?? DEFAULT_TTL_MS;
      const grace = options.graceMs?.() ?? DEFAULT_GRACE_MS;
      const ttl = Math.max(30_000, baseTtl + grace);

      const grant: StoredTurnGrant = {
        turnId: input.turnId,
        projectId: input.projectId,
        leadId: input.leadId,
        machineId: input.machineId,
        machineUid: input.machineUid,
        messageId: input.messageId,
        messageIds: [...input.messageIds],
        mountedTools: input.mountedTools,
        contextId: input.contextId,
        pauseEpoch: input.pauseEpoch ?? null,
        expiresAt: now() + ttl,
        hash,
        scope,
        toolsAdmitted: 0,
      };
      byHash.set(hash, grant);
      byTurnId.set(input.turnId, grant);
      byScope.set(scope, grant);
      return token;
    },

    authenticate(rawToken: string | undefined): LeadTurnSession | undefined {
      if (!rawToken || rawToken.length < 32) return undefined;
      if (options.isWritable && !options.isWritable()) return undefined;
      const hash = sha256(rawToken);
      const grant = byHash.get(hash);
      if (!grant) return undefined;
      if (grant.expiresAt <= now()) {
        deleteGrant(grant);
        return undefined;
      }
      if (options.isMachineConnected && !options.isMachineConnected(grant.machineId, grant.machineUid)) {
        return undefined;
      }
      return {
        turnId: grant.turnId,
        projectId: grant.projectId,
        leadId: grant.leadId,
        machineId: grant.machineId,
        machineUid: grant.machineUid,
        messageId: grant.messageId,
        messageIds: grant.messageIds,
        mountedTools: grant.mountedTools,
        contextId: grant.contextId,
        pauseEpoch: grant.pauseEpoch ?? null,
        expiresAt: grant.expiresAt,
      };
    },

    attachMessages(turnId: string, ids: readonly string[]): void {
      const grant = byTurnId.get(turnId);
      if (!grant) return;
      for (const id of ids) {
        if (id && !grant.messageIds.includes(id)) grant.messageIds.push(id);
      }
    },

    recordToolCall(turnId: string): void {
      const grant = byTurnId.get(turnId);
      if (grant) grant.toolsAdmitted += 1;
    },

    admittedCount(turnId: string): number {
      return byTurnId.get(turnId)?.toolsAdmitted ?? 0;
    },

    revokeTurn(turnId: string): boolean {
      const grant = byTurnId.get(turnId);
      if (!grant) return false;
      deleteGrant(grant);
      return true;
    },

    revokeScope(projectId: string, leadId: string): boolean {
      const grant = byScope.get(scopeKey(projectId, leadId));
      if (!grant) return false;
      deleteGrant(grant);
      return true;
    },

    revokeMachine(machineId: string): number {
      let removed = 0;
      for (const grant of [...byHash.values()]) {
        if (grant.machineId === machineId) {
          deleteGrant(grant);
          removed += 1;
        }
      }
      return removed;
    },

    revokeAll(): void {
      byHash.clear();
      byTurnId.clear();
      byScope.clear();
    },

    activeCount(): number {
      sweepExpired();
      return byTurnId.size;
    },
  };
}

export type LeadTurnAuth = ReturnType<typeof createLeadTurnAuth>;
