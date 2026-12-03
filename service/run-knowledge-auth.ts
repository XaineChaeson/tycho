// Ephemeral per-Run Knowledge MCP authentication registry (in-memory only).
// - Mints short-lived tokens bound to `(runId, taskId, projectId, executor)` right when a node
//   requests credentials for a launching Run (`/api/node/runs/:id/credential`).
// - Never persisted to SQLite and never clutters owner-managed `knowledge_client` rows.
// - Strictly isolates reads and proposals to that Run's `projectId` (plus global rules) and
//   revokes automatically the instant the Run settles or reaches its expiry TTL.
import { createHash, randomBytes } from 'node:crypto';
import type { WikiTokenGrant } from '../shared/wiki.ts';

export interface RunKnowledgeSession {
  readonly id: string;
  readonly name: string;
  readonly executor: string;
  readonly runId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly grants: readonly WikiTokenGrant[];
  readonly expiresAt: number;
}

interface StoredGrant extends RunKnowledgeSession {
  readonly token: string;
  readonly hash: string;
}

const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;
const GRACE_MS = 15 * 60 * 1000;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function createRunKnowledgeAuth(options: {
  isRunActive?: (runId: string) => boolean;
  defaultTtlMs?: () => number;
  graceMs?: () => number;
  now?: () => number;
} = {}) {
  const now = options.now ?? Date.now;
  const byHash = new Map<string, StoredGrant>();
  const byRunId = new Map<string, StoredGrant>();

  function sweepExpired(): void {
    const t = now();
    for (const [hash, grant] of byHash.entries()) {
      if (grant.expiresAt <= t || (options.isRunActive && !options.isRunActive(grant.runId))) {
        byHash.delete(hash);
        if (byRunId.get(grant.runId)?.hash === hash) byRunId.delete(grant.runId);
      }
    }
  }

  return {
    issue(input: {
      runId: string;
      taskId: string;
      projectId: string;
      executor: string;
      ttlMs?: number;
      grants?: readonly WikiTokenGrant[];
    }): string {
      sweepExpired();
      const existing = byRunId.get(input.runId);
      if (existing && existing.expiresAt > now()) {
        return existing.token;
      }
      const token = randomBytes(32).toString('hex');
      const hash = sha256(token);
      const baseTtl = input.ttlMs ?? options.defaultTtlMs?.() ?? DEFAULT_TTL_MS;
      const grace = options.graceMs?.() ?? GRACE_MS;
      const ttl = Math.max(60_000, baseTtl + grace);
      const grant: StoredGrant = {
        id: `run:${input.runId}`,
        name: `worker:${input.executor}`,
        executor: input.executor,
        runId: input.runId,
        taskId: input.taskId,
        projectId: input.projectId,
        grants: input.grants ?? ['read'],
        expiresAt: now() + ttl,
        token,
        hash,
      };
      byHash.set(hash, grant);
      byRunId.set(input.runId, grant);
      return token;
    },

    authenticate(rawToken: string): RunKnowledgeSession | undefined {
      if (!rawToken || rawToken.length < 32) return undefined;
      const hash = sha256(rawToken);
      const grant = byHash.get(hash);
      if (!grant) return undefined;
      if (grant.expiresAt <= now() || (options.isRunActive && !options.isRunActive(grant.runId))) {
        byHash.delete(hash);
        if (byRunId.get(grant.runId)?.hash === hash) byRunId.delete(grant.runId);
        return undefined;
      }
      return {
        id: grant.id,
        name: grant.name,
        executor: grant.executor,
        runId: grant.runId,
        taskId: grant.taskId,
        projectId: grant.projectId,
        grants: grant.grants,
        expiresAt: grant.expiresAt,
      };
    },

    tokenOf(runId: string): string | null {
      const grant = byRunId.get(runId);
      if (!grant) return null;
      if (grant.expiresAt <= now()) {
        byHash.delete(grant.hash);
        byRunId.delete(runId);
        return null;
      }
      return grant.token;
    },

    revoke(runId: string): void {
      const grant = byRunId.get(runId);
      if (!grant) return;
      byHash.delete(grant.hash);
      byRunId.delete(runId);
    },

    size(): number {
      sweepExpired();
      return byRunId.size;
    },
  };
}

export type RunKnowledgeAuth = ReturnType<typeof createRunKnowledgeAuth>;
