// Wave B1: the 8 host-operations actions. Each one forwards to the service's existing
// executor (the ledger pause / restore-confirm gates, the backup service, the Router session,
// the release launcher, the host update service, the isolated replay console) supplied through
// `ConfigActionContext.ops`; no business logic is copied here.
import { InputError } from '../errors.ts';
import type { ConfigActionContext, ConfigActionSpec, HostOpsServices } from './index.ts';

type ReleaseChoice = { name: string; sha256: string; bytes: number };

function opsOf(ctx: ConfigActionContext): HostOpsServices {
  const ops = ctx.ops;
  if (!ops) throw new InputError('此服务没有装配主机运维动作');
  return ops;
}

function need<T>(value: T | undefined, why: string): T {
  if (value === undefined) throw new InputError(why);
  return value;
}

// main.ts hands over lazily for services it creates after the registry.
function unwrap<T>(value: T | (() => T) | undefined): T | undefined {
  return typeof value === 'function' ? (value as () => T)() : value;
}

// The console handlers await these services; an Agent action records the approved intent and
// lets the same long-running executor do its work, with a failure written to the service log.
function fire(result: Promise<unknown> | unknown, ops: HostOpsServices, what: string): void {
  if (result && typeof (result as Promise<unknown>).then === 'function') {
    void Promise.resolve(result).catch((error: unknown) => ops.log?.(`${what}失败：${String(error)}`));
  }
}

const beforeAfter = (label: string, before: unknown, after: unknown, beforeText: string, afterText: string) => ({
  field: label, label, before, after, before_text: beforeText, after_text: afterText,
});

function createPauseAction(): ConfigActionSpec<{ paused: boolean }> {
  return {
    actionId: 'host.pause.set', domain: 'security', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false,
    title: '暂停或恢复全局派发', summary: '暂停后不再向任何机器派发新轮次；主人批准即写入，可一键撤销回原状态', ulidFallback: '已移除对象',
    inputSchema: { type: 'object', properties: { paused: { type: 'boolean', description: 'true 暂停，false 恢复' } }, required: ['paused'], additionalProperties: false },
    targetKey: () => 'host:pause',
    readCurrent: (ctx) => ({ paused: ctx.ledger.dispatchConditions().paused === true }),
    readState: (_params, ctx) => {
      const paused = ctx.ledger.dispatchConditions().paused === true;
      return { ok: true, version: String(paused), before: { paused } };
    },
    normalize(raw, callerProjectId, ctx) {
      const paused = raw.paused;
      if (typeof paused !== 'boolean') throw new InputError('paused 应为布尔值');
      const before = ctx.ledger.dispatchConditions().paused === true;
      return {
        params: { paused }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { paused: before },
        diff: [beforeAfter('全局派发', before, paused, before ? '已暂停' : '运行中', paused ? '已暂停' : '运行中')],
        summary: paused ? '暂停全局派发' : '恢复全局派发', beforeText: before ? '已暂停' : '运行中', afterText: paused ? '已暂停' : '运行中',
      };
    },
    apply: (params, ctx, actorCtx) => ctx.ledger.setPause(params.paused, actorCtx),
    revert: (_params, before, ctx, actorCtx) => ctx.ledger.setPause((before as { paused?: boolean } | undefined)?.paused === true, actorCtx),
  };
}

function createRestoreConfirmAction(): ConfigActionSpec<Record<string, never>> {
  return {
    actionId: 'host.restore.confirm', domain: 'security', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '确认恢复清点完成', summary: '恢复后清点完任务与消息，确认并恢复派发；这一步不可撤销', ulidFallback: '已移除对象',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    targetKey: () => 'host:restore',
    readCurrent: (ctx) => ctx.ledger.getRestore(),
    readState: (_params, ctx) => {
      const mark = ctx.ledger.getRestore();
      return { ok: true, version: JSON.stringify(mark), before: { restore: mark } };
    },
    normalize(_raw, callerProjectId, ctx) {
      const mark = ctx.ledger.getRestore();
      return {
        params: {}, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { restore: mark },
        diff: [beforeAfter('恢复清点', mark, null, mark ? '等待确认' : '没有待确认的恢复', '已确认')],
        summary: '确认恢复清点完成并恢复派发', beforeText: mark ? '等待确认' : '没有待确认的恢复', afterText: '已确认',
      };
    },
    apply: (_params, ctx, actorCtx) => ctx.ledger.confirmRestore(actorCtx),
  };
}

function createBackupAction(): ConfigActionSpec<Record<string, never>> {
  return {
    actionId: 'host.backup.trigger', domain: 'security', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '立即备份', summary: '用已配置的备份目录立即做一次备份；不改动任何设置', ulidFallback: '已移除对象',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    targetKey: () => 'host:backup',
    readCurrent: (ctx) => ({ available: ctx.ops?.backup !== undefined }),
    readState: (_params, ctx) => {
      need(unwrap(opsOf(ctx).backup), '此服务没有启用备份');
      return { ok: true, version: 'backup', before: { backup: null } };
    },
    normalize(_raw, callerProjectId, ctx) {
      need(unwrap(opsOf(ctx).backup), '此服务没有启用备份');
      return {
        params: {}, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { backup: null },
        diff: [beforeAfter('立即备份', null, 'triggered', '未触发', '已批准并开始备份')],
        summary: '立即触发一次备份', beforeText: '未触发', afterText: '已批准并开始备份',
      };
    },
    apply: (_params, ctx) => {
      const ops = opsOf(ctx);
      fire(need(unwrap(ops.backup), '此服务没有启用备份').trigger(), ops, '触发备份');
    },
  };
}

function createRouterRestartAction(): ConfigActionSpec<Record<string, never>> {
  return {
    actionId: 'host.router.restart', domain: 'security', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '重启负责人', summary: '让各项目负责人进程按当前登录与档位重新拉起；不可撤销', ulidFallback: '已移除对象',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    targetKey: () => 'host:router',
    readCurrent: (ctx) => ({ available: ctx.ops?.routerRestart !== undefined }),
    readState: (_params, ctx) => {
      need(opsOf(ctx).routerRestart, '此服务不支持重启负责人');
      return { ok: true, version: 'router', before: { router: 'running' } };
    },
    normalize(_raw, callerProjectId, ctx) {
      need(opsOf(ctx).routerRestart, '此服务不支持重启负责人');
      return {
        params: {}, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { router: 'running' },
        diff: [beforeAfter('负责人进程', 'running', 'restarting', '运行中', '已批准并重启')],
        summary: '重启负责人进程', beforeText: '运行中', afterText: '已批准并重启',
      };
    },
    apply: (_params, ctx) => {
      const ops = opsOf(ctx);
      fire(need(ops.routerRestart, '此服务不支持重启负责人')(), ops, '重启负责人');
    },
  };
}

function createReleaseLaunchAction(): ConfigActionSpec<{ run_id: string } & ReleaseChoice> {
  return {
    actionId: 'host.release.launch', domain: 'security', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '上线发布包', summary: '把某一轮登记并验收过的发布包切到主机；批准等同控制台确认（confirm=1），不可撤销', ulidFallback: '已移除对象',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: '带回发布包的轮次编号' },
        name: { type: 'string', description: '产物文件名' },
        sha256: { type: 'string', description: '确认时的 SHA-256' },
        bytes: { type: 'integer', description: '确认时的字节数' },
      },
      required: ['run_id', 'name', 'sha256', 'bytes'], additionalProperties: false,
    },
    targetKey: (params) => `host:release:${params.run_id}`,
    readCurrent: () => null,
    readState: (params, ctx) => {
      need(opsOf(ctx).releaseLaunch, '此服务不支持从控制台启动上线');
      return { ok: true, version: params.run_id, before: { run_id: params.run_id } };
    },
    normalize(raw, callerProjectId, ctx) {
      need(opsOf(ctx).releaseLaunch, '此服务不支持从控制台启动上线');
      const runId = String(raw.run_id ?? '').trim();
      if (!runId) throw new InputError('上线需要说明是哪一轮的发布包 run_id');
      const chosen: ReleaseChoice = { name: String(raw.name ?? ''), sha256: String(raw.sha256 ?? ''), bytes: Number(raw.bytes) };
      if (!chosen.name || !chosen.sha256 || !Number.isInteger(chosen.bytes)) throw new InputError('上线需要说明 name、sha256 与 bytes');
      return {
        params: { run_id: runId, ...chosen }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { run_id: runId },
        diff: [beforeAfter('上线发布包', null, { run_id: runId, ...chosen }, '未上线', `上线 ${chosen.name}`)],
        summary: `上线发布包「${chosen.name}」`, beforeText: '未上线', afterText: `上线 ${chosen.name}`,
      };
    },
    apply: (params, ctx, actorCtx) => {
      const ops = opsOf(ctx);
      fire(need(ops.releaseLaunch, '此服务不支持从控制台启动上线')(params.run_id, { name: params.name, sha256: params.sha256, bytes: params.bytes }, actorCtx), ops, '上线发布包');
    },
  };
}

function createUpdateCheckAction(): ConfigActionSpec<Record<string, never>> {
  return {
    actionId: 'host.update.check', domain: 'security', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '检查主机更新', summary: '向 GitHub Releases 查询最新稳定服务端版本；只查询，不安装', ulidFallback: '已移除对象',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    targetKey: () => 'host:update:check',
    readCurrent: (ctx) => unwrap(ctx.ops?.hostUpdate)?.status?.() ?? null,
    readState: (_params, ctx) => {
      const status = need(unwrap(opsOf(ctx).hostUpdate)?.status, '此服务未启用主机更新检查')();
      return { ok: true, version: `${status.current_version}:${status.last_checked_at ?? ''}`, before: { last_checked_at: status.last_checked_at ?? null } };
    },
    normalize(_raw, callerProjectId, ctx) {
      const status = need(unwrap(opsOf(ctx).hostUpdate)?.status, '此服务未启用主机更新检查')();
      return {
        params: {}, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { last_checked_at: status.last_checked_at ?? null },
        diff: [beforeAfter('主机更新检查', status.last_checked_at ?? null, 'checking', status.last_checked_at ?? '从未检查', '已开始检查')],
        summary: '检查主机更新', beforeText: status.last_checked_at ?? '从未检查', afterText: '已开始检查',
      };
    },
    apply: (_params, ctx) => {
      const ops = opsOf(ctx);
      fire(need(unwrap(ops.hostUpdate)?.checkNow, '此服务未启用主机更新检查')(), ops, '检查主机更新');
    },
  };
}

function createUpdateApplyAction(): ConfigActionSpec<{ version?: string; allow_ledger_migration?: boolean }> {
  return {
    actionId: 'host.update.apply', domain: 'security', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '升级主机版本', summary: '切到最新稳定版；Diff 展示当前版本→目标版本与是否含账本迁移，批准等同控制台确认（confirm=1）', ulidFallback: '已移除对象',
    inputSchema: {
      type: 'object',
      properties: {
        version: { type: 'string', description: '可选：目标版本（与刚检查到的最新版一致才继续）' },
        allow_ledger_migration: { type: 'boolean', description: '目标包账本版本更高时，是否批准随之迁移' },
      },
      required: [], additionalProperties: false,
    },
    targetKey: (params) => `host:update:${params.version ?? 'latest'}`,
    readCurrent: (ctx) => unwrap(ctx.ops?.hostUpdate)?.status?.() ?? null,
    readState: (_params, ctx) => {
      const status = need(unwrap(opsOf(ctx).hostUpdate)?.status, '此服务未启用主机更新检查')();
      return { ok: true, version: status.current_version, before: { current_version: status.current_version } };
    },
    normalize(raw, callerProjectId, ctx) {
      const ops = opsOf(ctx);
      const update = need(unwrap(ops.hostUpdate), '此服务未启用主机一键升级');
      need(update.applyUpdate, '此服务未启用主机一键升级');
      const latest = update.status?.();
      const target = typeof raw.version === 'string' && raw.version.trim() !== '' ? raw.version.trim() : latest?.latest?.version;
      if (!target) throw new InputError('还没有检查到可用的稳定版本：先执行 host.update.check');
      const currentVersion = latest?.current_version ?? '';
      const currentLedger = latest?.current_ledger ?? null;
      const targetLedger = ops.updateTargetLedger?.() ?? null;
      const migrationText = targetLedger === null
        ? '目标包账本版本在升级时按包内声明核验'
        : targetLedger > (currentLedger ?? 0) ? `含账本迁移（${currentLedger} → ${targetLedger}）` : '不含账本迁移';
      return {
        params: { version: target, ...(raw.allow_ledger_migration === true ? { allow_ledger_migration: true } : {}) },
        scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { current_version: currentVersion, current_ledger: currentLedger },
        diff: [
          beforeAfter('主机版本', currentVersion, target, `v${currentVersion}`, `v${target}`),
          beforeAfter('账本迁移', currentLedger, targetLedger, currentLedger === null ? '未知' : `账本 ${currentLedger}`, migrationText),
        ],
        summary: `升级主机版本 v${currentVersion} → v${target}`, beforeText: `v${currentVersion}`, afterText: `v${target}`,
      };
    },
    apply: (params, ctx) => {
      const ops = opsOf(ctx);
      fire(need(unwrap(ops.hostUpdate)?.applyUpdate, '此服务未启用主机一键升级')({
        ...(params.version !== undefined ? { version: params.version } : {}),
        allowLedgerMigration: params.allow_ledger_migration === true,
        actor: 'agent',
      }), ops, '升级主机');
    },
  };
}

function createReplayAction(): ConfigActionSpec<{ case: unknown }> {
  return {
    actionId: 'host.replay.run', domain: 'security', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '运行隔离评测', summary: '用冻结案例在本机隔离规则模拟中跑一遍；仅当本服务装配了 replay 时可用', ulidFallback: '已移除对象',
    inputSchema: { type: 'object', properties: { case: openReplayCase() }, required: ['case'], additionalProperties: false },
    targetKey: () => 'host:replay',
    readCurrent: (ctx) => ({ available: ctx.ops?.replay !== undefined }),
    readState: (_params, ctx) => {
      need(unwrap(opsOf(ctx).replay), '此服务没有安装隔离评测');
      return { ok: true, version: 'replay', before: { replay: null } };
    },
    normalize(raw, callerProjectId, ctx) {
      need(unwrap(opsOf(ctx).replay), '此服务没有安装隔离评测');
      return {
        params: { case: raw.case }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? ctx.ledger.getProject(callerProjectId).name : null,
        before: { replay: null },
        diff: [beforeAfter('隔离评测', null, 'run', '未运行', '已批准并开始运行')],
        summary: '运行一次隔离规则评测', beforeText: '未运行', afterText: '已批准并开始运行',
      };
    },
    apply: (params, ctx) => {
      const ops = opsOf(ctx);
      fire(need(unwrap(ops.replay), '此服务没有安装隔离评测').run(params.case), ops, '运行隔离评测');
    },
  };
}

// The frozen case envelope is validated by the replay service itself (`parseReadyNoticeCase`).
function openReplayCase() {
  return { type: 'object' as const, openObject: true, additionalProperties: true, description: '冻结评测案例对象（由隔离评测服务校验）' };
}

export function createHostOpsActions(): readonly ConfigActionSpec<any>[] {
  return [
    createPauseAction(), createRestoreConfirmAction(), createBackupAction(), createRouterRestartAction(),
    createReleaseLaunchAction(), createUpdateCheckAction(), createUpdateApplyAction(), createReplayAction(),
  ];
}
