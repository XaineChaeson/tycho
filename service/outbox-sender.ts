import type { Ledger } from './ledger.ts';
import { DeliveryUncertainError, NotDeliveredError, type DeliveryResult, type OutboxAttempt, type OutboxRow } from './outbox.ts';

const INTERVAL_MS = 2000;

export interface OutboxSenderOptions {
  outbox: Ledger['outbox'];
  // Returning a note records a skipped delivery without retrying it.
  channels: Record<string, (row: OutboxRow, attemptId: string) => Promise<void | string>>;
  // A local, read-only receipt lookup, never another call to send.
  confirmed?: (attempt: OutboxAttempt) => boolean;
  owner?: (channel: string) => string | undefined;
  // Runs ahead of each round, also when the round itself cannot run.
  beforeRound?: () => void;
  // Nothing goes out until the inventory after a failure has finished.
  recovering?: () => boolean;
  // The retry settings, read at each failure.
  giveUpAfterMs: () => number;
  retryFirstMs: () => number;
  retryMaxMs: () => number;
  intervalMs?: number;
  log?: (line: string) => void;
}

export function createOutboxSender(options: OutboxSenderOptions) {
  const { outbox, beforeRound } = options;
  const log = options.log ?? ((line: string) => console.error(line));
  // The Console reads the ledger, so being recorded is being delivered.
  const channels = new Map(Object.entries({ console: async () => {}, ...options.channels }));
  const running = new Map<string, Promise<void>>();
  const live = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let generation = 0;
  let lastError: string | undefined;
  let needsRecovery = true;

  function recover(): void {
    for (const attempt of outbox.unsettledAttempts()) {
      if (live.has(attempt.attemptId)) continue;
      const confirmed = attempt.row.channel === 'console' || options.confirmed?.(attempt);
      outbox.settleAttempt(attempt, confirmed
        ? { outcome: 'sent' }
        : { outcome: 'unknown', reason: '发送中断，结果未确认，请先在原聊天核对' });
    }
    needsRecovery = false;
  }

  function recipient(row: OutboxRow): string {
    try {
      const chat = JSON.parse(row.payload_json)?.target?.chatid;
      if (typeof chat === 'string') return chat;
    } catch {
      // Let the channel handle a malformed historical payload in isolation.
      return row.id;
    }
    return options.owner?.(row.channel) ?? '';
  }

  async function deliver(attempt: OutboxAttempt, send: OutboxSenderOptions['channels'][string]): Promise<DeliveryResult> {
    try {
      const note = await send(attempt.row, attempt.attemptId);
      return { outcome: 'sent', note: typeof note === 'string' ? note : undefined };
    } catch (err) {
      return err instanceof NotDeliveredError
        ? { outcome: 'failed', reason: err.message, retry: {
            giveUpAfterMs: options.giveUpAfterMs(), firstDelayMs: options.retryFirstMs(), maxDelayMs: options.retryMaxMs(),
          } }
        : { outcome: 'unknown', reason: err instanceof DeliveryUncertainError ? err.message : '发送结果未确认，请先在原聊天核对' };
    }
  }

  function pause(err: unknown): void {
    generation++;
    needsRecovery = true;
    const message = String(err);
    if (message !== lastError) log(`Outbox 发送暂停：${message}`);
    lastError = message;
  }

  // One drain per configured channel, including across ticks. A slow channel
  // cannot keep a newly queued row on an idle channel out of the next scan.
  async function drain(rows: OutboxRow[], send: OutboxSenderOptions['channels'][string], epoch: number): Promise<void> {
    const cooling = new Set<string>();
    try {
      for (const row of rows) {
        if (!timer || epoch !== generation || options.recovering?.()) break;
        const target = recipient(row);
        if (cooling.has(target)) continue;
        if (row.next_at > new Date().toISOString()) {
          cooling.add(target);
          continue;
        }
        const attempt = outbox.beginAttempt(row.id);
        if (!attempt) continue;
        live.add(attempt.attemptId);
        try {
          const result = await deliver(attempt, send);
          outbox.settleAttempt(attempt, result);
          if (result.outcome === 'failed') cooling.add(target);
        } finally {
          live.delete(attempt.attemptId);
        }
      }
    } catch (err) {
      pause(err);
    }
  }

  function tick(): void {
    try {
      beforeRound?.();
      if (options.recovering?.()) return;
      if (needsRecovery) recover();
      const queues = new Map<string, OutboxRow[]>();
      for (const row of outbox.takeDue(new Date(), true)) {
        if (running.has(row.channel) || !channels.has(row.channel)) continue;
        const queue = queues.get(row.channel);
        if (queue) queue.push(row);
        else queues.set(row.channel, [row]);
      }
      const epoch = generation;
      for (const [channel, rows] of queues) {
        if (epoch !== generation) return;
        const work = drain(rows, channels.get(channel)!, epoch);
        running.set(channel, work.finally(() => { running.delete(channel); }));
      }
      lastError = undefined;
    } catch (err) {
      pause(err);
    }
  }

  return {
    start(): void {
      if (timer) return;
      timer = setInterval(tick, options.intervalMs ?? INTERVAL_MS);
      timer.unref();
      tick();
    },

    async stop(): Promise<void> {
      clearInterval(timer);
      timer = undefined;
      generation++;
      await Promise.all(running.values());
    },
  };
}

export type OutboxSender = ReturnType<typeof createOutboxSender>;
