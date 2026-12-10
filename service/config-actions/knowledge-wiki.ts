// Wave B2 "Knowledge — Git Wiki" configuration actions: vaults, their sync / push / revert and the
// patrol run. Every action forwards to `ctx.ledger.wiki` (the same service the console's
// `/api/wiki/...` routes call); this module only normalizes arguments and writes the diff.
// The per-project grants live in `knowledge-grants.ts`.
import type { WikiVault } from '../../shared/wiki.ts';
import { InputError } from '../errors.ts';
import { described, object, optional, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';
import { changeItem, fire, globalScope, joined, shortSha, stringListOf, textOf } from './util.ts';

const PREFIXES_SCHEMA = (description: string): Schema => ({ type: 'array', items: STRING, description });

// The POST /api/wiki/vaults and PATCH /api/wiki/vaults/:id bodies share these fields.
const VAULT_FIELDS = {
  branch: optional('分支名；null 表示 main（新建）或保持当前分支（修改）'),
  description: optional('说明；修改时传空字符串清除'),
  remote_url: optional('远端仓库地址；修改时 null 表示改为仅本地'),
  default_access: { type: 'string', enum: ['granted_only', 'all_projects'], description: '默认访问：仅授权项目（granted_only）或全部项目可读（all_projects）' },
  default_path_prefixes: PREFIXES_SCHEMA('默认共享的目录或文件前缀'),
  is_default: { type: 'boolean', description: '是否设为默认知识库' },
} satisfies Record<string, Schema>;

interface VaultState {
  branch: string;
  description: string;
  remote_url: string | null;
  default_access: WikiVault['default_access'];
  default_path_prefixes: string[];
  is_default: boolean;
}
interface VaultCreateParams {
  name: string;
  repo_path: string;
  remote_url?: string;
  branch?: string;
  description?: string;
  default_access: WikiVault['default_access'];
  default_path_prefixes?: string[];
  is_default?: boolean;
  auto_sync: boolean;
}
interface VaultUpdateParams {
  vault_id: string;
  branch?: string;
  description?: string;
  remote_url?: string | null;
  default_access?: WikiVault['default_access'];
  default_path_prefixes?: string[];
  is_default?: boolean;
}

const vaultOf = (ctx: ConfigActionContext, id: string) => ctx.ledger.wiki.listVaults().find((vault) => vault.id === id);
const accessText = (access: WikiVault['default_access']): string => (access === 'all_projects' ? '全部项目可读' : '仅授权项目');
const vaultStateOf = (vault: WikiVault): VaultState => ({
  branch: vault.branch, description: vault.description, remote_url: vault.remote_url,
  default_access: vault.default_access, default_path_prefixes: [...vault.default_path_prefixes], is_default: vault.is_default,
});
function vaultStateText(state: VaultState): string {
  return `分支 ${state.branch} · 远端 ${state.remote_url ?? '仅本地'} · 说明 ${state.description || '（无）'} · ${accessText(state.default_access)} · 默认前缀 ${joined(state.default_path_prefixes, '全部共享目录')} · ${state.is_default ? '默认库' : '非默认库'}`;
}

function createWikiPatrolAction(): ConfigActionSpec<any> {
  return {
    actionId: 'wiki.patrol.run', domain: 'knowledge', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '巡检 Wiki', summary: '按当前规则巡检 Wiki 页面，可顺便同步远端；只读检查，不改页面', ulidFallback: '已删除知识库',
    inputSchema: object({
      vault_id: described('只巡检这个 Wiki 知识库；不填则巡检全部'),
      sync_remote: { type: 'boolean', description: '巡检时是否先同步远端；不填按设置项 wiki.patrolSyncRemote' },
    }),
    targetKey: (params) => `wiki:patrol:${params.vault_id ?? 'all'}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => vault.name),
    readState(params, ctx) {
      const id = typeof params.vault_id === 'string' && params.vault_id.trim() !== '' ? params.vault_id.trim() : null;
      if (id === null) return { ok: true, version: JSON.stringify({ target: 'all' }), before: { vaults: ctx.ledger.wiki.listVaults().map((vault) => vault.name) } };
      const vault = vaultOf(ctx, id);
      return vault
        ? { ok: true, version: JSON.stringify({ vault: vault.id }), before: { vault: { id: vault.id, name: vault.name, last_patrol_at: vault.last_patrol_at } } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const id = typeof raw.vault_id === 'string' && raw.vault_id.trim() !== '' ? raw.vault_id.trim() : null;
      const syncRemote = typeof raw.sync_remote === 'boolean' ? raw.sync_remote : ctx.settings.get('wiki.patrolSyncRemote');
      const scopeText = syncRemote ? '先同步远端再巡检' : '只巡检本地';
      if (id === null) {
        const count = ctx.ledger.wiki.listVaults().length;
        return {
          params: { sync_remote: syncRemote }, ...globalScope(callerProjectId, ctx), before: { vaults: [] },
          diff: [changeItem('Wiki 巡检', count, scopeText, `共 ${count} 个知识库`, scopeText)],
          summary: '巡检全部 Wiki 知识库', beforeText: `共 ${count} 个知识库`, afterText: scopeText,
        };
      }
      const vault = vaultOf(ctx, id);
      if (!vault) throw new InputError('找不到这个 Wiki 知识库（可能已被删除）');
      const beforeText = vault.last_patrol_at ? `上次巡检 ${vault.last_patrol_at}` : '从未巡检';
      return {
        params: { vault_id: vault.id, sync_remote: syncRemote }, ...globalScope(callerProjectId, ctx),
        before: { vault: { id: vault.id, name: vault.name, last_patrol_at: vault.last_patrol_at } },
        diff: [changeItem('Wiki 巡检', beforeText, scopeText, beforeText, scopeText)],
        summary: `巡检 Wiki 知识库「${vault.name}」`, beforeText, afterText: scopeText,
      };
    },
    apply(params, ctx, actorCtx) {
      const syncRemote = params.sync_remote === true;
      if (params.vault_id === undefined) fire(ctx.ledger.wiki.patrolAll(actorCtx, { syncRemote }), ctx, '巡检全部 Wiki 知识库');
      else fire(ctx.ledger.wiki.patrolVault(params.vault_id, actorCtx, { syncRemote }), ctx, '巡检 Wiki 知识库');
    },
  };
}

function createVaultCreateAction(): ConfigActionSpec<VaultCreateParams> {
  return {
    actionId: 'wiki.vault.create', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '新建 Wiki 知识库', summary: '登记一个 Git 仓库为 Wiki 知识库并可立即同步；知识库带磁盘仓库，不可撤销', ulidFallback: '已删除知识库',
    inputSchema: object({
      name: described('Wiki 知识库名称'),
      repo_path: described('主机上 Git 仓库的绝对路径'),
      ...VAULT_FIELDS,
      auto_sync: { type: 'boolean', description: '登记后是否立即同步，默认是' },
    }, ['name', 'repo_path']),
    targetKey: (params) => `wiki:vault:name:${params.name}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => vault.name),
    readState(params, ctx) {
      const name = String(params.name ?? '');
      const existing = ctx.ledger.wiki.listVaults().find((vault) => vault.name === name);
      return { ok: true, version: JSON.stringify({ name }), before: { name, vault: existing ? vaultStateOf(existing) : null } };
    },
    normalize(raw, callerProjectId, ctx) {
      const name = textOf(raw.name, 'Wiki 知识库名称');
      const vaults = ctx.ledger.wiki.listVaults();
      if (vaults.some((vault) => vault.name === name)) throw new InputError(`已存在同名 Wiki 知识库：${name}`);
      const repoPath = textOf(raw.repo_path, 'Wiki 仓库路径');
      const remoteUrl = typeof raw.remote_url === 'string' && raw.remote_url.trim() !== '' ? raw.remote_url.trim() : undefined;
      const branch = typeof raw.branch === 'string' && raw.branch.trim() !== '' ? raw.branch.trim() : undefined;
      const description = typeof raw.description === 'string' ? raw.description.trim() : undefined;
      const defaults = raw.default_access === 'all_projects' ? 'all_projects' as const : 'granted_only' as const;
      const prefixes = raw.default_path_prefixes === undefined || raw.default_path_prefixes === null
        ? undefined : stringListOf(raw.default_path_prefixes, '默认前缀');
      const params: VaultCreateParams = {
        name, repo_path: repoPath, default_access: defaults, auto_sync: raw.auto_sync !== false,
        ...(remoteUrl === undefined ? {} : { remote_url: remoteUrl }), ...(branch === undefined ? {} : { branch }),
        ...(description === undefined ? {} : { description }), ...(prefixes === undefined ? {} : { default_path_prefixes: prefixes }),
        ...(raw.is_default === undefined ? {} : { is_default: raw.is_default === true }),
      };
      const afterText = `Wiki 知识库「${name}」：${vaultStateText({
        branch: branch ?? 'main', description: description ?? '', remote_url: remoteUrl ?? null,
        default_access: defaults, default_path_prefixes: prefixes ?? [], is_default: raw.is_default === true || vaults.length === 0,
      })}；仓库 ${repoPath}`;
      return {
        params, ...globalScope(callerProjectId, ctx), before: { name, vault: null },
        diff: [changeItem('Wiki 知识库', null, params, '（不存在）', afterText)],
        summary: `新建 Wiki 知识库「${name}」`, beforeText: '（不存在）', afterText,
      };
    },
    apply(params, ctx, actorCtx) {
      const { auto_sync: autoSync, ...fields } = params;
      fire(ctx.ledger.wiki.createVault({ ...fields, autoSync }, actorCtx), ctx, '新建 Wiki 知识库');
    },
  };
}

function createVaultUpdateAction(): ConfigActionSpec<VaultUpdateParams> {
  return {
    actionId: 'wiki.vault.update', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false,
    title: '修改 Wiki 知识库', summary: '改分支、说明、远端、默认访问、默认前缀或默认库标记；一键撤销恢复原来的设置', ulidFallback: '已删除知识库',
    inputSchema: object({ vault_id: described('Wiki 知识库编号'), ...VAULT_FIELDS }, ['vault_id']),
    targetKey: (params) => `wiki:vault:${params.vault_id}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => ({ id: vault.id, name: vault.name, branch: vault.branch })),
    // `updateVault` is queued and starts after the registry records `applied_version`; a
    // live-values token would make every one-click revert look stale, so the token names the vault.
    readState(params, ctx) {
      const vault = vaultOf(ctx, String(params.vault_id ?? ''));
      return vault
        ? { ok: true, version: JSON.stringify({ vault: vault.id }), before: { vault: vaultStateOf(vault) } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const vault = vaultOf(ctx, textOf(raw.vault_id, 'Wiki 知识库编号'));
      if (!vault) throw new InputError('找不到这个 Wiki 知识库（可能已被删除）');
      const branch = typeof raw.branch === 'string' && raw.branch.trim() !== '' ? raw.branch.trim() : undefined;
      const description = raw.description === undefined || raw.description === null ? undefined : String(raw.description).trim();
      const remoteUrl = raw.remote_url === undefined ? undefined : (raw.remote_url === null || raw.remote_url === '' ? null : textOf(raw.remote_url, '远端地址'));
      const access = raw.default_access === undefined || raw.default_access === null || raw.default_access === ''
        ? undefined : raw.default_access as WikiVault['default_access'];
      const prefixes = raw.default_path_prefixes === undefined
        ? undefined : (raw.default_path_prefixes === null ? [] : stringListOf(raw.default_path_prefixes, '默认前缀'));
      const isDefault = raw.is_default === undefined ? undefined : raw.is_default === true;
      if ([branch, description, remoteUrl, access, prefixes, isDefault].every((value) => value === undefined)) {
        throw new InputError('要说明要改的知识库字段');
      }
      const before = vaultStateOf(vault);
      const after: VaultState = {
        branch: branch ?? before.branch, description: description ?? before.description,
        remote_url: remoteUrl === undefined ? before.remote_url : remoteUrl,
        default_access: access ?? before.default_access, default_path_prefixes: prefixes ?? before.default_path_prefixes,
        is_default: isDefault ?? before.is_default,
      };
      const params: VaultUpdateParams = {
        vault_id: vault.id, ...(branch === undefined ? {} : { branch }), ...(description === undefined ? {} : { description }),
        ...(remoteUrl === undefined ? {} : { remote_url: remoteUrl }), ...(access === undefined ? {} : { default_access: access }),
        ...(prefixes === undefined ? {} : { default_path_prefixes: prefixes }), ...(isDefault === undefined ? {} : { is_default: isDefault }),
      };
      return {
        params, ...globalScope(callerProjectId, ctx), before: { vault: before },
        diff: [changeItem('Wiki 知识库', before, after, vaultStateText(before), vaultStateText(after))],
        summary: `修改 Wiki 知识库「${vault.name}」`, beforeText: vaultStateText(before), afterText: vaultStateText(after),
      };
    },
    apply(params, ctx, actorCtx) {
      const { vault_id, ...fields } = params;
      fire(ctx.ledger.wiki.updateVault(vault_id, fields, actorCtx), ctx, '更新 Wiki 知识库');
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = (before as { vault?: VaultState } | undefined)?.vault;
      if (snapshot) fire(ctx.ledger.wiki.updateVault(params.vault_id, snapshot, actorCtx), ctx, '回滚 Wiki 知识库');
    },
  };
}

function createVaultDeleteAction(): ConfigActionSpec<{ vault_id: string }> {
  return {
    actionId: 'wiki.vault.delete', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '删除 Wiki 知识库', summary: '从账本移除一个 Wiki 知识库；磁盘上的 Git 仓库保留，不可撤销', ulidFallback: '已删除知识库',
    inputSchema: object({ vault_id: described('Wiki 知识库编号') }, ['vault_id']),
    targetKey: (params) => `wiki:vault:${params.vault_id}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => vault.name),
    readState(params, ctx) {
      const vault = vaultOf(ctx, String(params.vault_id ?? ''));
      return vault
        ? { ok: true, version: JSON.stringify({ name: vault.name, ...vaultStateOf(vault) }), before: { vault: vaultStateOf(vault) } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const vault = vaultOf(ctx, textOf(raw.vault_id, 'Wiki 知识库编号'));
      if (!vault) throw new InputError('找不到这个 Wiki 知识库（可能已被删除）');
      return {
        params: { vault_id: vault.id }, ...globalScope(callerProjectId, ctx), before: { vault: vaultStateOf(vault) },
        diff: [changeItem('Wiki 知识库', vault.name, null, `「${vault.name}」（${vault.repo_path}）`, '已从账本移除，磁盘仓库保留')],
        summary: `删除 Wiki 知识库「${vault.name}」`, beforeText: `「${vault.name}」（${vault.repo_path}）`, afterText: '已从账本移除，磁盘仓库保留',
      };
    },
    apply: (params, ctx, actorCtx) => { fire(ctx.ledger.wiki.deleteVault(params.vault_id, actorCtx), ctx, '删除 Wiki 知识库'); },
  };
}

function createVaultRevertAction(): ConfigActionSpec<{ vault_id: string; commit: string }> {
  return {
    actionId: 'wiki.vault.revert', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '回退 Wiki 提交', summary: '对指定提交做一次反向提交，不改写历史；恢复的内容仍要过写入护栏，不可撤销', ulidFallback: '已删除知识库',
    inputSchema: object({ vault_id: described('Wiki 知识库编号'), commit: described('要回退的提交号') }, ['vault_id', 'commit']),
    targetKey: (params) => `wiki:vault:${params.vault_id}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => ({ id: vault.id, name: vault.name, published_commit: vault.published_commit })),
    readState(params, ctx) {
      const vault = vaultOf(ctx, String(params.vault_id ?? ''));
      return vault
        ? { ok: true, version: JSON.stringify({ published_commit: vault.published_commit }), before: { vault: { id: vault.id, name: vault.name, published_commit: vault.published_commit } } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const vault = vaultOf(ctx, textOf(raw.vault_id, 'Wiki 知识库编号'));
      if (!vault) throw new InputError('找不到这个 Wiki 知识库（可能已被删除）');
      const commit = textOf(raw.commit, '要回退的提交号');
      const beforeText = `当前提交 ${shortSha(vault.published_commit)}`;
      const afterText = `回退提交 ${shortSha(commit)}`;
      return {
        params: { vault_id: vault.id, commit }, ...globalScope(callerProjectId, ctx),
        before: { vault: { id: vault.id, name: vault.name, published_commit: vault.published_commit } },
        diff: [changeItem('Wiki 提交', vault.published_commit, commit, beforeText, afterText)],
        summary: `回退 Wiki 知识库「${vault.name}」的提交 ${shortSha(commit)}`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { fire(ctx.ledger.wiki.revertCommit(params.vault_id, params.commit, actorCtx), ctx, '回退 Wiki 提交'); },
  };
}

function createVaultSyncAction(): ConfigActionSpec<{ vault_id: string; commit?: string }> {
  return {
    actionId: 'wiki.vault.sync', domain: 'knowledge', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '同步 Wiki 知识库', summary: '从仓库远端拉取并重建页面索引；只读同步，不改提交', ulidFallback: '已删除知识库',
    inputSchema: object({ vault_id: described('Wiki 知识库编号'), commit: described('可选：同步到指定提交；不填跟随远端分支') }, ['vault_id']),
    targetKey: (params) => `wiki:vault:${params.vault_id}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => ({ id: vault.id, name: vault.name, published_commit: vault.published_commit })),
    readState(params, ctx) {
      const vault = vaultOf(ctx, String(params.vault_id ?? ''));
      return vault
        ? { ok: true, version: JSON.stringify({ published_commit: vault.published_commit }), before: { vault: { id: vault.id, name: vault.name, published_commit: vault.published_commit } } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const vault = vaultOf(ctx, textOf(raw.vault_id, 'Wiki 知识库编号'));
      if (!vault) throw new InputError('找不到这个 Wiki 知识库（可能已被删除）');
      const commit = typeof raw.commit === 'string' && raw.commit.trim() !== '' ? raw.commit.trim() : undefined;
      const beforeText = `当前提交 ${shortSha(vault.published_commit)}`;
      const afterText = commit ? `同步到提交 ${shortSha(commit)}` : `同步到远端分支 ${vault.branch}`;
      return {
        params: { vault_id: vault.id, ...(commit === undefined ? {} : { commit }) }, ...globalScope(callerProjectId, ctx),
        before: { vault: { id: vault.id, name: vault.name, published_commit: vault.published_commit } },
        diff: [changeItem('Wiki 同步', beforeText, afterText, beforeText, afterText)],
        summary: `同步 Wiki 知识库「${vault.name}」`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { fire(ctx.ledger.wiki.syncVault(params.vault_id, actorCtx, params.commit), ctx, '同步 Wiki 知识库'); },
  };
}

function createVaultPushAction(): ConfigActionSpec<{ vault_id: string }> {
  return {
    actionId: 'wiki.vault.push', domain: 'knowledge', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '推送 Wiki 知识库', summary: '把本地提交非强制推送到已配置的远端并核验远端 ref；没有远端时只报告仅本地', ulidFallback: '已删除知识库',
    inputSchema: object({ vault_id: described('Wiki 知识库编号') }, ['vault_id']),
    targetKey: (params) => `wiki:vault:${params.vault_id}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => ({ id: vault.id, name: vault.name, last_pushed_commit: vault.last_pushed_commit })),
    readState(params, ctx) {
      const vault = vaultOf(ctx, String(params.vault_id ?? ''));
      return vault
        ? { ok: true, version: JSON.stringify({ published_commit: vault.published_commit, last_pushed_commit: vault.last_pushed_commit, remote_url: vault.remote_url, branch: vault.branch }), before: { vault: { id: vault.id, name: vault.name, published_commit: vault.published_commit, last_pushed_commit: vault.last_pushed_commit } } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const vault = vaultOf(ctx, textOf(raw.vault_id, 'Wiki 知识库编号'));
      if (!vault) throw new InputError('找不到这个 Wiki 知识库（可能已被删除）');
      const beforeText = vault.last_pushed_commit ? `上次推送 ${shortSha(vault.last_pushed_commit)}` : '尚未推送';
      const afterText = vault.remote_url ? `推送 ${vault.branch} 到 ${vault.remote_url}` : '没有配置远端，只报告仅本地';
      return {
        params: { vault_id: vault.id }, ...globalScope(callerProjectId, ctx),
        before: { vault: { id: vault.id, name: vault.name, published_commit: vault.published_commit, last_pushed_commit: vault.last_pushed_commit } },
        diff: [changeItem('Wiki 推送', beforeText, afterText, beforeText, afterText)],
        summary: `推送 Wiki 知识库「${vault.name}」`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { fire(ctx.ledger.wiki.pushVault(params.vault_id, actorCtx), ctx, '推送 Wiki 知识库'); },
  };
}

export function createWikiActions(): readonly ConfigActionSpec<any>[] {
  return [
    createWikiPatrolAction(), createVaultCreateAction(), createVaultUpdateAction(), createVaultDeleteAction(),
    createVaultRevertAction(), createVaultSyncAction(), createVaultPushAction(),
  ];
}
