import type { TaskRow } from './ledger.ts';
import type { Login, Machine } from '../runner/snapshot.ts';
import { otherOutText } from '../shared/review.ts';
import { unusableHere, type Reported } from './executor-status.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import { blockedBy, outReason, type Candidate } from './pick.ts';

type Standing = Candidate & { login: Login };

export function reviewerReasons(rows: Standing[], at: number) {
  const reasons: string[] = [];
  for (const row of rows) {
    const reason = outReason(row, at);
    if (reason === undefined) return undefined;
    reasons.push(otherOutText(row.login.name, reason,
      row.restUntil === undefined ? undefined : new Date(row.restUntil).toISOString(), new Date(at)));
  }
  return reasons;
}

type AdmissionOptions = {
  connected?: (id: string) => boolean;
  protocolRefusal?: (id: string) => { version: number | null } | null;
  releaseDraining?: (id: string) => boolean;
  outputReady?: (id: string, task?: TaskRow) => boolean;
  startReady?: (id: string) => boolean;
};

export function queuedReason(rows: Standing[], at: number, machines: (login: Login) => Machine[],
  fitting: (login: Login) => Machine[], options: AdmissionOptions & { reported?: Reported }, task?: TaskRow) {
  const reasons = rows.map(row => {
    const label = row.login.name;
    switch (blockedBy(row, at)) {
      case 'missing_credential': return label + ' 缺少登录凭据';
      case 'rejected': return label + ' 的凭据已被拒绝';
      case 'resting': return label + ' 正在歇息，等待冷却结束';
      case 'full': return label + ' 已达到并发上限';
    }
    const pool = machines(row.login);
    const executor = row.login.executor;
    if (!pool.length) return '当前允许的机器范围内没有可运行 ' + executor + ' 的节点';
    const { outputWaiting } = admissionWait(pool, fitting(row.login), options, task);
    return pool.map(m => {
      if (options.connected?.(m.id) === false) return '机器 ' + m.id + ' 已离线';
      const reported = options.reported?.(m.id, executor) ?? null;
      const problem = unusableHere(reported);
      if (problem !== undefined) {
        if (problem === '没装') return '机器 ' + m.id + ' 未检测到 ' + executor;
        return '机器 ' + m.id + ' 上的 ' + executor + ' 不可用（' + problem + '）';
      }
      if (row.login.machine === m.id && reported?.logged_in === false) return '机器 ' + m.id + ' 上的 ' + executor + ' 尚未登录';
      if (options.startReady?.(m.id) === false) return '等待主机内存或启动名额释放（' + m.id + '）';
      if (outputWaiting.includes(m.id)) return '等待机器 ' + m.id + ' 提供可用的待传输出容量';
      return '等待机器 ' + m.id + ' 提供可用的 ' + executor + ' 执行环境';
    }).join('、');
  });
  return [...new Set(reasons)].join('；');
}

// An unrelated old client cannot explain a queued task when another offered node may take it.
export function upgradeWait(machines: Machine[], refusal?: (id: string) => { version: number | null } | null, draining?: (id: string) => boolean): string[] {
  const ids = [...new Set(machines.map(machine => machine.id))];
  return ids.every(id => {
    if (draining?.(id)) return true;
    const version = refusal?.(id)?.version;
    return typeof version === 'number' && version > 0 && version < NODE_PROTOCOL;
  }) ? ids : [];
}

export function admissionWait(offered: Machine[], fitting: Machine[], options: AdmissionOptions, task?: TaskRow) {
  const outdated = upgradeWait(offered, options.protocolRefusal, options.releaseDraining);
  const online = fitting.filter(machine => options.connected?.(machine.id) !== false && !options.protocolRefusal?.(machine.id)
    && !options.releaseDraining?.(machine.id) && options.startReady?.(machine.id) !== false);
  const outputWaiting = !outdated.length && online.length && online.every(m => options.outputReady?.(m.id, task) !== true)
    ? [...new Set(online.map(m => m.id))] : [];
  return { outdated, outputWaiting };
}

export function executionRecord(executionAuth?: import('./execution-isolation.ts').ExecutionAuthorization) {
  return executionAuth === undefined ? undefined : {
    decision: executionAuth.decision,
    ...(executionAuth.reasons.length > 0 ? { reasons: executionAuth.reasons } : {}),
    ...(executionAuth.profile ? { mechanism: executionAuth.profile.mechanism, bootId: executionAuth.profile.bootId } : {}),
  };
}
