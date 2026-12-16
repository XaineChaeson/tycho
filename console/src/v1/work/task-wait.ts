// One reading for the compact lists and the selected thread. Never derive today's
// state from an earlier run's receipt, assignment or elapsed time.
import { queuedWaitReason } from '@shared/labels.ts';
import { heldNeedsOwner } from '@shared/task-semantics.ts';
import type { Task } from '@/lib/types';
import type { TaskMicroProjection, WorkCopyFn } from './thread-lifecycle';

const pad = (n: number) => String(n).padStart(2, '0');

export function wakeInstant(raw?: string | null): number | null {
  if (typeof raw !== 'string') return null;
  const parts = /^(\d{4})-(\d\d)-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i.exec(raw);
  if (!parts) return null;
  const ms = Date.parse(raw);
  const lastDay = new Date(Date.UTC(+parts[1]!, +parts[2]!, 0)).getUTCDate();
  return Number.isFinite(ms) && +parts[3]! <= lastDay ? ms : null;
}

// Include the offset at the instant itself so even the repeated hour is unambiguous.
function localTime(ms: number) {
  const date = new Date(ms);
  const offset = -date.getTimezoneOffset();
  const zone = (offset < 0 ? '-' : '+') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  const clock = [date.getHours(), date.getMinutes(), ...(date.getSeconds() ? [date.getSeconds()] : [])].map(pad).join(':');
  return day + ' ' + clock + ' UTC' + zone;
}

// Reasons may contain raw process output. Only carry short plain-language
// explanations into labels, tooltips and accessible names.
export function publicWaitText(value?: string | null): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 240 || /[\\\/@={}<>|\x00-\x1f\p{Cf}]/u.test(text)) return null;
  if (/[a-z0-9_-]{24,}|sk-|gh[pousr]_/i.test(text) || /\b[A-Z][A-Z_]{4,}\b/.test(text)) return null;
  if (/error|exception|traceback|stack trace|bearer|basic\s|cookie|token|secret|password|api.?key|private.?key|authorization|密钥|密码|令牌/i.test(text)) return null; // i18n-ignore
  return text;
}

export function machineName(id: string) {
  return publicWaitText(id) ?? (/^[A-Z0-9]+(?:[.-][A-Z0-9]+)+$/.test(id) && publicWaitText(id.toLowerCase()) ? id : null);
}

export function outputWait(task: Task) {
  return !task.waiting?.outdated?.length && !!task.waiting?.output_waiting?.length;
}

export function outputBinding(task: Task, copy: WorkCopyFn) {
  switch (task.output_target) {
    case 'origin': return copy('output.origin');
    case 'folder': return copy('output.folder');
    case 'fixed': return copy('output.fixed');
    case 'auto': return copy('output.auto');
    default: return copy('output.unknownPin');
  }
}

export function nodeWaitTargets(task: Task): string[] {
  if (task.state !== 'queued' || wakeInstant(task.wake_at) !== null) return [];
  const ids = outputWait(task) ? task.waiting?.output_waiting : task.waiting?.outdated;
  return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string' && id.trim()))] : [];
}

export function taskWait(task: Task, copy: WorkCopyFn, now: number): TaskMicroProjection | null {
  const wait = (stage: string, owner: string | null = null, tone: TaskMicroProjection['tone'] = 'waiting') => ({ stage, owner, tone });
  switch (task.state) {
    case 'waiting_timer': {
      const at = wakeInstant(task.wake_at);
      const due = at !== null && at <= now;
      const reason = publicWaitText(task.reason) ?? copy(typeof task.reason === 'string' && task.reason.trim() ? 'wait.hidden' : 'wait.noReason');
      const time = at === null ? copy('wait.unknownTime') : localTime(at);
      const actor = copy(due || at === null ? 'wait.pending' : 'wait.wake');
      return {
        ...wait(copy(due ? 'wait.due' : 'wait.scheduled'), [time, actor, reason].join(' · '), 'review'),
        appointment: { time, actor, reason },
      };
    }
    case 'queued': {
      const at = wakeInstant(task.wake_at);
      if (at !== null) {
        const rejected = task.reason === '节点连续未接下任务，稍后自动重试'; // i18n-ignore
        return wait(copy(rejected ? 'wait.retryRejected' : 'wait.retry'),
          at <= now ? copy('wait.pending') : copy('wait.retryAfter', { time: localTime(at) }));
      }
      const w = task.waiting;
      const targets = nodeWaitTargets(task);
      if (targets.length) {
        const names = targets.map(machineName).filter(Boolean);
        if (outputWait(task)) return wait(copy('output.blocked'), [outputBinding(task, copy), ...names].join(' · '));
        return wait(copy('version.blocked'), names.length ? names.join(', ') : copy('version.unknown'));
      }
      if (w?.source_offline) return wait(copy('wait.offline'), copy('wait.reconnect'));
      if (w?.rejected?.length || w?.missing_credentials?.length) return wait(copy('wait.login'), copy('wait.check'), 'failed');
      const waiting = w && { ...w, full: w.full ?? [], no_machine: w.no_machine ?? [] };
      // A previous admission attempt may remain in reason after the live block clears.
      const recorded = task.reason === '等待机器换到主机版本' || (typeof task.reason === 'string' && task.reason.includes('提供可用的待传输出容量')) ? null : task.reason; // i18n-ignore
      const reason = publicWaitText(queuedWaitReason({ waiting, reason: publicWaitText(recorded) }, now));
      if (w?.full?.length && !w.outdated?.length && !w.output_waiting?.length && !w.rest) {
        return wait(copy('stage.queued'), copy('wait.slot'));
      }
      if (!reason && typeof recorded === 'string' && recorded.trim()) return wait(copy('stage.queued'), copy('wait.hidden'));
      return { ...wait(copy('stage.queued'), reason ?? copy('micro.queued')), unblocked: !reason };
    }
    case 'held':
      if (heldNeedsOwner(task)) return wait(copy('wait.confirm'), publicWaitText(task.reason));
      if (task.hold_kind === 'owner_paused') return wait(copy('wait.paused'), copy('wait.manual'));
      if (task.hold_kind === 'env_waiting') return wait(copy('wait.env'), copy('wait.recheck'));
      if (task.reason === '回执无法解析') return wait(copy('wait.receipt'), copy('wait.check')); // i18n-ignore
      if (task.hold_kind === 'technical_blocked') return wait(copy('wait.technical'), copy('wait.check'), 'failed');
      return wait(copy('branch.held'), publicWaitText(task.reason) ?? copy('wait.unknown'));
    case 'needs_verification': {
      const lost = task.lost;
      const at = wakeInstant(lost?.eligible_at);
      if (lost?.cause === 'unconfirmed') return wait(copy('wait.unconfirmed'), copy('wait.verifying'));
      if (lost?.cause === 'unverified' || !lost || lost.unverifiable || lost.missing_login || at === null || lost.stopping) {
        return wait(copy('branch.needs_verification'), copy('wait.verifying'));
      }
      return wait(copy('wait.unreachable'), at > now ? copy('wait.resumeAfter', { time: localTime(at) })
        : lost.blocked === 'no_machine' ? copy('wait.noMachine') : copy('wait.still'));
    }
    case 'waiting_person': return wait(copy('wait.reply'), copy('micro.waitingPerson'));
    case 'draft': return wait(copy('wait.draft'), null, 'ended');
    default: return null;
  }
}
