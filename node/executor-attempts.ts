// A node owns the only transition that may launch an installer. A status query can
// seal a missing attempt before a delayed apply arrives, but cannot run an installer.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ExecutorInstallPlan, NodeExecutorAttempt, NodeExecutorReport, NodeExecutorStatus, NodeUpdateExecutor, NodeUpdateExecutorResult as Result } from '../shared/node-protocol.ts';
import { installationsOverlap, isVersionBehind, versionOf } from '../shared/executor-updates.ts';
import { machineScope } from './runbox.ts';
import { digest, installation, prefixIdentity } from './executor-install.ts';
import { runExecutorUpdate, verifyExecutorUpdate, type RunExecutorUpdateOptions, type RunExecutorUpdateOutcome } from './executor-updater.ts';

interface Claim { executor: string; plan?: ExecutorInstallPlan }
interface RecordOnDisk extends Claim {
  binding: string;
  attempt: string;
  destination?: string;
  destinations?: string[];
  outcome?: RunExecutorUpdateOutcome;
  result?: Result;
}

export function executorAttempts(options: {
  dataDir: string;
  nodeId: string;
  report: () => NodeExecutorReport | null;
  probe: () => Promise<NodeExecutorReport>;
  env: () => Promise<NodeJS.ProcessEnv>;
  occupants: () => Promise<(Claim | string | undefined)[]>;
  runtime: Pick<RunExecutorUpdateOptions, 'exclude' | 'signal' | 'run' | 'platform'>;
  now?: () => number;
}) {
  const root = join(machineScope(options.dataDir), 'executor-updates');
  const path = (id: string) => join(root, id + '.json');
  const read = (id: string): RecordOnDisk => JSON.parse(readFileSync(path(id), 'utf8'));
  const save = (id: string, value: RecordOnDisk) => {
    mkdirSync(root, { recursive: true });
    const draft = path(id) + '.' + randomUUID();
    writeFileSync(draft, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(draft, path(id));
  };
  const locks = new Map<string, Claim>();
  const starting = new Set<Claim>();
  const processing = new Set<string>();
  if (existsSync(root)) {
    for (const file of readdirSync(root)) {
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      const held = read(id);
      if (!held.result) locks.set(id, held);
    }
  }

  const status = (executor: string) => options.report()?.executors.find(item => item.executor === executor);
  const conflict = (a: Claim, b: Claim) => a.executor === b.executor || installationsOverlap(a.plan, b.plan);
  const claim = (executor: string): Claim => ({ executor, plan: status(executor)?.update_plan });
  const blocking = (executor: string) => [...locks.values()].find(other => conflict(claim(executor), other));

  async function duringStart<T>(executor: string, start: () => Promise<T>) {
    const occupant = claim(executor);
    starting.add(occupant);
    try { return await start(); }
    finally { starting.delete(occupant); }
  }

  async function execute(command: NodeUpdateExecutor | NodeExecutorAttempt): Promise<Result> {
    const executor = command.executor.trim();
    const scoped = command.kind !== 'update_executor';
    const attempt = scoped ? command.attempt_id : digest(command.id);
    // Repeated busy polls replace one refusal per job. A completed or uncertain
    // attempt never admits a successor, even after restoring an older Host backup.
    const sequence = /^([0-9A-Z]{26})-([1-9]\d*)$/.exec(attempt);
    const id = sequence?.[1] ?? attempt;
    const target = scoped ? command.target_version : undefined;
    if (!executor || !/^[a-zA-Z0-9-]{16,64}$/.test(attempt) || (target !== undefined && versionOf(target) !== target)
        || (scoped && command.node_id !== options.nodeId)) throw new Error('执行器更新的目标或节点身份不符');
    const now = options.now ?? Date.now;
    const targetPlatform = options.runtime.platform ?? process.platform;
    const install = scoped && (command.install === true || command.repair === true);
    const binding = digest([options.nodeId, executor, scoped && command.plan_key, scoped && command.before_version, target,
      ...(install ? ['install'] : [])]);
    const before = scoped ? command.before_version : status(executor)?.version ?? null;
    const base: Result = { executor, before_version: before, after_version: null, ok: false, updated: false,
      method: 'unknown', ...(scoped && { attempt_id: attempt, plan_key: command.plan_key }) };
    const pending = { ...base, pending: true };
    if (processing.has(id)) return pending;
    let durable = existsSync(path(id));
    let record: RecordOnDisk = durable ? read(id) : { executor, binding, attempt };
    processing.add(id);
    const normDestination = (p: string) => (targetPlatform === 'win32' ? p.toLowerCase() : p);
    const matches = (item: NodeExecutorStatus) => !scoped || (record.destinations
      ? Boolean(item.path) && record.destinations.includes(digest(normDestination(item.path!)))
      : record.destination
      ? record.destination === prefixIdentity(item.path) && item.update_plan?.method === 'npm-tycho-local'
      : item.update_plan?.key === command.plan_key);
    const finish = (result: Result) => {
      const answer = { ...base, ...result };
      const { report: _report, ...receipt } = answer;
      save(id, { executor, binding, attempt, destination: record.destination, destinations: record.destinations, result: receipt });
      locks.delete(id);
      return answer;
    };
    try {
      if (record.binding !== binding) throw new Error('更新尝试与原授权不符');
      if (record.attempt !== attempt) {
        if (!sequence || !record.result?.busy || Number(sequence[2]) !== Number(record.attempt.split('-')[1]) + 1) {
          throw new Error('更新尝试已封存或序号不符');
        }
        durable = false;
        record = { executor, binding, attempt };
      }
      if (record.result) {
        if (!record.result.ok || !scoped) return record.result;
        const report = await options.probe();
        const item = report.executors.find(item => item.executor === executor);
        if (!item?.installed || !item.version) return pending;
        if (item.version !== record.result.after_version || !matches(item)) {
          return { ...record.result, ok: false, updated: false, report, after_version: item.version, error: '安装回执与当前版本或位置不一致' };
        }
        return { ...record.result, report };
      }
      if (durable && !record.outcome) return { ...pending, manual_check: true };
      if (!durable && command.kind === 'executor_update_status') {
        return finish({ ...base, busy: true, method: 'not-started' });
      }
      let beforeStatus: NodeExecutorStatus = { executor, version: before, installed: !install, logged_in: null };
      if (!record.outcome) {
        const fresh = await options.probe();
        const current = fresh.executors.find(item => item.executor === executor);
        const env = await options.env();
        const local = current && installation(current, env, options.runtime.platform);
        if (!current || current.installed === install || !local || (install && (before !== null || target)) || (scoped && local.descriptor.key !== command.plan_key)) {
          return finish({ ...base, method: 'unsupported', error: '安装位置或本机更新方式已变化，请重新检查版本' });
        }
        beforeStatus = current;
        if (target && current.version && versionOf(current.version) && !isVersionBehind(current.version, target)) {
          return finish({ ...base, ok: true, method: local.descriptor.method, after_version: current.version, report: fresh });
        }
        if (scoped && before !== current.version) return finish({ ...base, error: '原版本已变化，请重新检查版本' });
        record.plan = scoped ? local.descriptor : undefined;
        record.destinations = local.destinations;
        if (local.descriptor.method === 'npm-tycho-local') record.destination = digest(local.prefix);
        const busy = (blocker?: string) => finish({ ...base, method: 'busy', busy: true, blocker });
        // Reservation precedes the asynchronous survey. Starts already past their
        // admission point are visible here until their process evidence is written.
        const other = [...locks.values(), ...starting].find(other => conflict(other, record));
        if (other) return busy(other.executor);
        locks.set(id, record);
        for (const occupant of await options.occupants()) {
          if (!occupant) return busy();
          const held = typeof occupant === 'string' ? claim(occupant) : occupant;
          if (conflict(held, record)) return busy(held.executor);
        }
        // Prefer relative TTL (immune to cross-machine clock skew); fall back to legacy authorized_until.
        if (install && scoped) {
          if (command.authorized_ttl_ms !== undefined) {
            if (!Number.isSafeInteger(command.authorized_ttl_ms) || command.authorized_ttl_ms <= 0) {
              return finish({ ...base, error: '恢复授权已到期，请重新核对' });
            }
          } else if (command.authorized_until !== undefined && (!Number.isSafeInteger(command.authorized_until) || now() >= command.authorized_until)) {
            return finish({ ...base, error: '恢复授权已到期，请重新核对' });
          }
        }
        save(id, record);
        durable = true;
        const outcome = await runExecutorUpdate({
          ...options.runtime, executor, installedPath: current.path, env, timeoutMs: command.timeout_ms,
          approved: { plan: local.plan, prefix: local.prefix, target },
        });
        if (outcome.unconfirmed) return { ...pending, manual_check: true };
        if (local.plan.verifiedNpmPrefix) outcome.verifiedNpmPrefix = local.plan.verifiedNpmPrefix;
        if (install) {
          delete outcome.output;
          if (outcome.error) outcome.error = '安装未完成，请核对网络和当前用户的安装权限';
        } else if (local.plan.method === 'custom') {
          delete outcome.output;
          if (outcome.error) outcome.error = '本机自定义更新命令失败';
        }
        record.outcome = outcome;
        save(id, record);
      }
      // An exited installer can be checked repeatedly. A timeout alone says nothing
      // about what is installed. Require a fresh probe even on an unsuccessful exit.
      const outcome = record.outcome;
      const report = await options.probe();
      const after = report.executors.find(item => item.executor === executor);
      const result = await verifyExecutorUpdate(executor, beforeStatus, { ...outcome, ok: true }, async () => report);
      const version = after?.version && versionOf(after.version);
      if (install && (!outcome.ok || !after?.installed || !version || after.command_missing || after.unusable)) {
        return finish({ ...result, ok: false, updated: false, error: outcome.error ?? after?.unusable ?? result.error });
      }
      // A completed update that leaves the binary broken must release its claim so separately approved repair can proceed.
      if (!install && !after?.installed && after?.probe_failure) {
        return finish({
          ...base,
          method: outcome.method,
          report,
          error: '更新进程已结束，原机命令不可用。请核对依赖和安装位置后单独确认修复。',
        });
      }
      if (!after?.installed || !version) return pending;
      const same = matches(after);
      const reached = target ? !isVersionBehind(version, target) : outcome.ok || result.updated;
      if (!same || !reached || !result.ok) return finish({ ...result, ok: false, updated: false,
        error: result.error ?? outcome.error ?? '未能在获准位置核实目标版本' });
      return finish(result);
    } finally {
      processing.delete(id);
      if (!durable) locks.delete(id);
    }
  }
  return { execute, blocking, duringStart, locks };
}
