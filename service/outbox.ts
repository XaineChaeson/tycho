import type { Ctx, Db } from './db.ts';
import { nowIso, writeChange } from './db.ts';
import type { Degraded } from './degraded.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';

// A transport cannot establish whether its external side effect happened. Ordinary
// retry policy must not turn that uncertainty into another external side effect.
export class DeliveryUncertainError extends Error {}

const UNCERTAIN_ERROR_RE = /未确认|结果未知|uncertain|indeterminate|unknown/i;

export function isUncertainOutboxError(error: string | null | undefined): boolean {
  return typeof error === 'string' && UNCERTAIN_ERROR_RE.test(error);
}

export function normalizeUncertainReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed === '') return '发送结果未确认';
  return UNCERTAIN_ERROR_RE.test(trimmed) ? trimmed : `发送结果未确认：${trimmed}`;
}

export type OutboxSettlementOutcome = 'sent' | 'failed' | 'unknown' | 'disabled';

export interface OutboxHooks {
  beforeMarkSent?: () => void;
  beforeRetry?: (row: OutboxRow) => void;
  onSettled?: (row: OutboxRow, outcome: OutboxSettlementOutcome) => void;
}

// How a failed notification is retried: the settings outbox.giveUpAfterMs,
// outbox.retryFirstMs and outbox.retryMaxMs, as they stand at that failure.
interface RetryPolicy {
  giveUpAfterMs: number;
  firstDelayMs: number;
  maxDelayMs: number;
}

export interface OutboxRow {
  id: string;
  created_at: string;
  channel: string;
  kind: string;
  payload_json: string;
  state: 'pending' | 'sent' | 'given_up';
  tries: number;
  next_at: string;
  error: string | null;
  first_failed_at: string | null;
}

// A cap below the first wait is no cap on it: the first wait is the shortest there is.
function delayAfterFailure(tries: number, { firstDelayMs, maxDelayMs }: RetryPolicy): number {
  return Math.min(firstDelayMs * 2 ** (tries - 1), Math.max(firstDelayMs, maxDelayMs));
}

export function createOutbox(db: Db, degraded: Degraded, hooks: OutboxHooks = {}) {
  function load(id: string): OutboxRow {
    const row = db.get<OutboxRow>('SELECT * FROM outbox WHERE id = ?', id);
    if (!row) throw new InputError(`出站消息不存在：${id}`);
    return row;
  }

  function loadPending(id: string): OutboxRow {
    const row = load(id);
    if (row.state !== 'pending') throw new InputError(`出站消息 ${id} 状态为 ${row.state}，不是待发送`);
    return row;
  }

  return {
    // A payload with a batch_key names one digest batch per channel; otherwise an external_id
    // names what it notifies about, once per channel, whatever state the first copy has reached.
    enqueue(channel: string, kind: string, payload: unknown): OutboxRow {
      return degraded.write(() => {
        const record = payload as { batch_key?: unknown; external_id?: unknown } | null;
        if (typeof record?.batch_key === 'string') {
          const known = db.get<OutboxRow>(
            `SELECT * FROM outbox WHERE channel = ? AND json_extract(payload_json, '$.batch_key') = ?`,
            channel,
            record.batch_key,
          );
          if (known) return known;
        } else if (typeof record?.external_id === 'string') {
          const known = db.get<OutboxRow>(
            `SELECT * FROM outbox WHERE channel = ? AND json_extract(payload_json, '$.external_id') = ?`,
            channel,
            record.external_id,
          );
          if (known) return known;
        }
        const id = ulid();
        const at = nowIso();
        db.run(
          `INSERT INTO outbox (id, created_at, channel, kind, payload_json, state, next_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
          id,
          at,
          channel,
          kind,
          JSON.stringify(payload),
          at,
        );
        return load(id);
      });
    },

    // Taking an item licenses a send, and a send that cannot be recorded would
    // be repeated, so this read is refused in degraded mode too. Blocking / interrupt
    // notifications take priority ahead of normal operational messages and digest batches.
    takeDue(now: Date = new Date()): OutboxRow[] {
      degraded.assertHealthy();
      return db.all<OutboxRow>(
        `SELECT * FROM outbox
         WHERE state = 'pending' AND next_at <= ?
         ORDER BY
           CASE
             WHEN kind IN (
               'approval', 'held', 'verify', 'breaker_open',
               'account_credential_rejected', 'machine_login_refused',
               'no_machine', 'trigger_problem', 'account_expiry'
             ) OR (json_valid(payload_json) AND json_extract(payload_json, '$.delivery_tier') = 'interrupt') THEN 0
             WHEN kind IN ('results', 'brief')
               OR (json_valid(payload_json) AND (
                 json_extract(payload_json, '$.batch_key') IS NOT NULL
                 OR json_extract(payload_json, '$.delivery_tier') = 'digest'
               )) THEN 2
             ELSE 1
           END ASC,
           next_at ASC,
           rowid ASC`,
        now.toISOString(),
      );
    },

    counts(): { pending: number; given_up: number } {
      const rows = db.all<{ state: string; n: number }>(
        `SELECT state, count(*) AS n FROM outbox WHERE state != 'sent' GROUP BY state`,
      );
      const of = (state: string): number => rows.find((row) => row.state === state)?.n ?? 0;
      return { pending: of('pending'), given_up: of('given_up') };
    },

    // Called inside the transaction that seals a restored backup.
    giveUpPending(reason: string): number {
      return degraded.write(() => {
        const pending = db.all<{ id: string }>(`SELECT id FROM outbox WHERE state = 'pending' ORDER BY rowid`);
        if (pending.length === 0) return 0;
        db.run(`UPDATE outbox SET state = 'given_up', error = ? WHERE state = 'pending'`, reason);
        for (const { id } of pending) hooks.onSettled?.(load(id), 'failed');
        return pending.length;
      });
    },

    isPending(id: string): boolean {
      const row = db.get<{ state: OutboxRow['state'] }>('SELECT state FROM outbox WHERE id = ?', id);
      return row?.state === 'pending';
    },

    listGivenUp(): OutboxRow[] {
      return db.all<OutboxRow>(`SELECT * FROM outbox WHERE state = 'given_up' ORDER BY rowid DESC`);
    },

    listInboxFailures(resolved: boolean, opts: { limit?: number; cursor?: string } = {}) {
      // Explicit retry clears failure fields. Its audit still identifies the row after a successful send.
      const condition = resolved
        ? `o.state = 'sent' AND (o.first_failed_at IS NOT NULL OR o.error = '主人已确认收到' OR o.id IN (
            SELECT json_extract(detail_json, '$.outbox_id') FROM change
            WHERE action IN ('outbox.retry', 'outbox.force_resend')
          ))`
        : "o.state = 'given_up'";
      const params: (string | number)[] = [];
      // Resolved to the ordering key once: the rowid is what `ORDER BY o.rowid DESC` pages along.
      if (opts.cursor !== undefined) {
        const found = db.get<{ rid: number }>('SELECT rowid AS rid FROM outbox WHERE id = ?', opts.cursor);
        if (!found) throw new InputError('历史游标已失效，请重新从第一页读');
        params.push(found.rid);
      }
      const cursorClause = opts.cursor === undefined ? '' : ' AND o.rowid < ?';
      const cap = opts.limit !== undefined && Number.isInteger(opts.limit) && opts.limit > 0 ? ' LIMIT ?' : '';
      if (cap) params.push(opts.limit!);
      return db.all<OutboxRow & { channel_disabled: 0 | 1; task_state: string | null; task_title: string | null; project_id: string | null }>(
        `SELECT o.*, t.title AS task_title, t.state AS task_state, o.error IS '通道未启用' AS channel_disabled,
                COALESCE(t.project_id, json_extract(CASE WHEN json_valid(o.payload_json) THEN o.payload_json END, '$.project_id')) AS project_id
         FROM outbox o LEFT JOIN task t ON t.id = json_extract(CASE WHEN json_valid(o.payload_json) THEN o.payload_json END, '$.task_id')
         WHERE ${condition}${cursorClause} ORDER BY o.rowid DESC${cap}`,
        ...params,
      );
    },

    markSent(id: string, note?: string): void {
      degraded.write(() => {
        loadPending(id);
        hooks.beforeMarkSent?.();
        db.run(`UPDATE outbox SET state = 'sent', error = ?, first_failed_at = NULL WHERE id = ?`, note ?? null, id);
        hooks.onSettled?.(load(id), 'sent');
      });
    },

    markFailed(id: string, error: string, retry: RetryPolicy, now: Date = new Date()): void {
      degraded.write(() => {
        const row = loadPending(id);
        const tries = row.tries + 1;
        const firstFailedAt = row.first_failed_at ?? now.toISOString();
        if (now.getTime() - new Date(firstFailedAt).getTime() >= retry.giveUpAfterMs) {
          db.run(`UPDATE outbox SET state = 'given_up', tries = ?, error = ? WHERE id = ?`, tries, error, id);
          hooks.onSettled?.(load(id), 'failed');
          return;
        }
        const nextAt = new Date(now.getTime() + delayAfterFailure(tries, retry)).toISOString();
        db.run(
          `UPDATE outbox SET tries = ?, next_at = ?, error = ?, first_failed_at = ? WHERE id = ?`,
          tries,
          nextAt,
          error,
          firstFailedAt,
          id,
        );
      });
    },

    markUncertain(id: string, reason: string): void {
      degraded.write(() => {
        const row = loadPending(id);
        const normalized = normalizeUncertainReason(reason);
        db.run(
          `UPDATE outbox SET state = 'given_up', tries = ?, error = ?, first_failed_at = COALESCE(first_failed_at, ?) WHERE id = ?`,
          row.tries + 1,
          normalized,
          nowIso(),
          id,
        );
        hooks.onSettled?.(load(id), 'unknown');
      });
    },

    confirmReceived(id: string, ctx: Ctx): void {
      degraded.write(() => {
        const row = load(id);
        if (row.state === 'sent') return;
        if (row.state !== 'given_up') throw new InputError('只能确认已停止自动重试的通知，请先核对原聊天');
        db.run(`UPDATE outbox SET state = 'sent', error = '主人已确认收到' WHERE id = ?`, id);
        writeChange(db, 'outbox.confirm_received', ctx, {}, { outbox_id: id, kind: row.kind });
        hooks.onSettled?.(load(id), 'sent');
      });
    },

    confirmReceivedBatch(ids: string[], ctx: Ctx): number {
      return degraded.write(() => {
        const scope = JSON.stringify(ids);
        const rows = db.all<{ id: string }>(
          `UPDATE outbox SET state = 'sent', error = '主人已确认收到'
           WHERE state = 'given_up' AND id IN (SELECT value FROM json_each(?)) RETURNING id`, scope,
        );
        if (rows.length === 0) return 0;
        writeChange(db, 'outbox.confirm_all_received', ctx, {}, { count: rows.length });
        for (const row of rows) hooks.onSettled?.(load(row.id), 'sent');
        return rows.length;
      });
    },

    retry(id: string, ctx: Ctx): void {
      degraded.write(() => {
        const row = load(id);
        if (row.state === 'sent') throw new InputError(`出站消息 ${id} 已发送，不能重试`);
        if (row.state === 'given_up' && isUncertainOutboxError(row.error)) {
          throw new InputError('该通知送达结果未确认，不能走普通重试；请先在原聊天核对，再选择“已确认收到”或“强制补发”');
        }
        hooks.beforeRetry?.(row);
        db.run(
          `UPDATE outbox SET state = 'pending', tries = 0, next_at = ?, error = NULL, first_failed_at = NULL WHERE id = ?`,
          nowIso(),
          id,
        );
        writeChange(db, 'outbox.retry', ctx, {}, { outbox_id: id, kind: row.kind });
      });
    },

    // Explicit owner-initiated resend for a given-up item (such as an uncertain Weixin send):
    // advances `force_resend_seq` inside payload_json so the channel issues a fresh idempotency key.
    forceResend(id: string, ctx: Ctx): number {
      return degraded.write(() => {
        const row = load(id);
        if (row.state !== 'given_up') throw new InputError('只能强制重发已停止自动重试的通知');
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.payload_json);
        } catch {
          throw new InputError(`出站消息 ${id} 的载荷不是合法 JSON，无法强制重发`);
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new InputError(`出站消息 ${id} 的载荷不是对象，无法强制重发`);
        }
        const payload = parsed as Record<string, unknown>;
        const prev = typeof payload.force_resend_seq === 'number' && Number.isInteger(payload.force_resend_seq) && payload.force_resend_seq >= 0
          ? payload.force_resend_seq
          : 0;
        const nextSeq = prev + 1;
        const nextPayload = JSON.stringify({ ...payload, force_resend_seq: nextSeq });
        db.run(
          `UPDATE outbox SET payload_json = ?, state = 'pending', tries = 0, next_at = ?, error = NULL, first_failed_at = NULL WHERE id = ?`,
          nextPayload,
          nowIso(),
          id,
        );
        writeChange(db, 'outbox.force_resend', ctx, {}, { outbox_id: id, kind: row.kind, force_resend_seq: nextSeq });
        return nextSeq;
      });
    },
  };
}
