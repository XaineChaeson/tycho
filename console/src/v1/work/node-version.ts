// Only display known facts for this target. Older hosts retain just the detail.
import type { NodeReleaseReport } from '@shared/node-protocol.ts';
import type { Machine, Task } from '@/lib/types';
import type { WorkCopyFn } from './thread-lifecycle';
import { machineName, publicWaitText } from './task-wait';

function version(value: unknown) {
  return typeof value === 'string' && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : null;
}

const labels = ['version.workers', 'version.unknownRuns', 'version.leads', 'version.rescan',
  'version.cmd', 'version.auth', 'version.unowned'] as const;

function progress({ detail, target, state: status, sample }: NonNullable<NodeReleaseReport['upgrade']>, copy: WorkCopyFn) {
  if (status === 'failed') {
    if (detail === '主机没有可下发的发布包') return copy('version.missing'); // i18n-ignore
    if (detail === '客户端从源码目录运行，不会自己换版本') return copy('version.source'); // i18n-ignore
    return copy('version.failed');
  }
  if (sample) {
    const { workers, unknown, leads, rescan, commands, sign_ins, unowned, worker_gate } = sample;
    const values = [workers, unknown, leads, rescan, commands, sign_ins, unowned];
    if (typeof sample.at !== 'string' || !Number.isFinite(Date.parse(sample.at)) ||
      !values.every(n => Number.isSafeInteger(n) && n >= 0)) return copy('version.check');
    const counts = labels.flatMap((key, i) => values[i]! > 0 ? [copy(key, { n: values[i]! })] : []);
    if (workers && worker_gate === 'receipt') counts.unshift(copy('version.receipt'));
    if (workers && worker_gate === 'evidence') counts.unshift(copy('version.evidence'));
    if (workers && worker_gate === 'local') counts[0] = copy('version.runs', { count: workers });
    return counts.join(' · ') || copy('version.check');
  }
  if (detail === '等机器上的登录结束') return copy('version.login'); // i18n-ignore
  if (detail === '等手头的命令做完') return copy('version.commands'); // i18n-ignore
  if (detail === '这份安装上的主机升级后跟上') return copy('version.host'); // i18n-ignore
  const rounds = /^等 (\d{1,8}) 轮跑完后换到 (.+)$/.exec(detail); // i18n-ignore
  if (rounds?.[2] === target) return copy('version.runs', { count: rounds[1]! });
  if (detail === '等这台机器空闲后换到 ' + target) return copy('version.idle'); // i18n-ignore
  if (detail === '现在换到 ' + target) return copy('version.switch'); // i18n-ignore
  const busy = /^(现在|等待空闲后)换到 ([^（]+)（活 Worker (\d+)，本机待核实 (\d+)，分管 (\d+)，待重扫 (\d+)，命令 (\d+)，登录 (\d+)；归属待核实 (\d+)）(?: · [\dT:.Z-]+)?$/.exec(detail); // i18n-ignore
  if (busy?.[2] !== target) return copy('version.check');
  const counts = labels.flatMap((key, i) => {
    const n = Number(busy[i + 3]);
    return n > 0 && Number.isSafeInteger(n) ? [copy(key, { n })] : [];
  });
  const state = busy[1] === '现在' ? 'version.switch' : 'version.idle'; // i18n-ignore
  return [copy(state), ...counts].join(' · ');
}

export function nodeVersion(machine: Machine, host: string | null | undefined, copy: WorkCopyFn) {
  const { release, auto_update: auto, connected } = machine.node;
  const current = version(release?.version);
  const target = version(host);
  const up = release?.upgrade;
  const name = machineName(machine.id) ?? publicWaitText(machine.host) ?? publicWaitText(machine.note);
  const pair = [current ?? copy('version.unknown'), target ?? copy('version.unknown')].join(' → ');
  const mode = copy(auto === true ? 'version.on' : auto === false ? 'version.off' : 'version.mode');
  const matched = !!current && current === target && connected === true;
  const reason = matched ? copy('version.synced')
    : connected === false ? copy('version.offline')
    : !current || !target ? copy('version.legacy')
    : up?.target === target && (up.state === 'waiting' || up.state === 'failed') && typeof up.detail === 'string'
      ? [copy('version.last'), progress(up, copy)].join(' · ')
      : copy(auto === false ? 'version.manual' : 'version.check');
  return { name, pair, mode, reason, matched };
}

export function placementLimit(task: Task, copy: WorkCopyFn) {
  if (task.source?.pinned?.kind === 'folder') return copy('version.folder');
  if (task.login_id) return copy('version.loginPin');
  if (task.resumable || task.latest_run?.session_ref) return copy('version.session');
  if (task.machine_id) return copy('version.pin');
  if (task.pool_id || task.target_labels?.length || task.review_of_json || task.landing_json ||
    task.source === undefined || (task.source && task.source_state !== 'current')) return copy('version.policy');
  return null;
}
