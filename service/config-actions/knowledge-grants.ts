// Wave B2 "Knowledge — Wiki grants": which project may read which Wiki, where it may write, and
// whether it is pinned to a commit. Both actions forward to `ctx.ledger.wiki`, the same service the
// console's `/api/wiki/vaults/:id/grants...` routes call.
import type { WikiGrant } from '../../shared/wiki.ts';
import { InputError } from '../errors.ts';
import { described, object, optional, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';
import { changeItem, fire, globalScope, joined, shortSha, stringListOf, textOf } from './util.ts';

const PREFIXES_SCHEMA = (description: string): Schema => ({ type: 'array', items: STRING, description });

function grantText(grant: WikiGrant | null | undefined, ctx: ConfigActionContext, projectId: string): string {
  const project = ctx.resolver.projectLabel(projectId, null) ?? '已删除项目';
  if (!grant) return `${project}：无授权`;
  const pinned = grant.pinned_commit ? `钉在提交 ${shortSha(grant.pinned_commit)}` : '跟随最新提交';
  return `${project}：读 ${joined(grant.path_prefixes, '全部共享目录')}；写 ${joined(grant.write_path_prefixes, '只能写自己的项目目录')}；${pinned}`;
}

export function createWikiGrantActions(): readonly ConfigActionSpec<any>[] {
  const upsert: ConfigActionSpec<any> = {
    actionId: 'wiki.grant.upsert', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false,
    title: '设置 Wiki 项目授权', summary: '设置一个项目对某个 Wiki 知识库的读取范围、可写前缀与钉住的提交；一键撤销恢复原授权', ulidFallback: '已删除项目',
    inputSchema: object({
      vault_id: described('Wiki 知识库编号'),
      project_id: described('项目编号'),
      pinned_commit: optional('钉在某个提交；null 跟随最新提交'),
      path_prefixes: PREFIXES_SCHEMA('这个项目的默认读取范围；不填表示全部共享目录'),
      write_path_prefixes: PREFIXES_SCHEMA('项目可写的共享目录；不填只能写自己的项目目录'),
    }, ['vault_id', 'project_id']),
    targetKey: (params) => `wiki:grant:${params.vault_id}:${params.project_id}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => vault.name),
    // `grantProject` is queued like `updateVault`; a live-grant token would block every later
    // revert, so the token names the grant and `before.grant` carries the exact fields to restore.
    readState(params, ctx) {
      const vault = ctx.ledger.wiki.listVaults().find((each) => each.id === String(params.vault_id ?? ''));
      if (!vault) return { ok: false };
      const grant = vault.grants.find((each) => each.project_id === String(params.project_id ?? '')) ?? null;
      return { ok: true, version: JSON.stringify({ vault_id: vault.id, project_id: String(params.project_id ?? '') }), before: { grant } };
    },
    normalize(raw, callerProjectId, ctx) {
      const vault = ctx.ledger.wiki.listVaults().find((each) => each.id === String(raw.vault_id ?? ''));
      if (!vault) throw new InputError('找不到这个 Wiki 知识库（可能已被删除）');
      const projectId = textOf(raw.project_id, '项目编号');
      try { ctx.ledger.getProject(projectId); } catch { throw new InputError('找不到这个项目（可能已被删除）'); }
      const current = vault.grants.find((grant) => grant.project_id === projectId) ?? null;
      const pinned = raw.pinned_commit === undefined ? null : (raw.pinned_commit === null || raw.pinned_commit === '' ? null : textOf(raw.pinned_commit, '钉住的提交'));
      const prefixes = raw.path_prefixes === undefined || raw.path_prefixes === null ? [] : stringListOf(raw.path_prefixes, '读取前缀');
      const writePrefixes = raw.write_path_prefixes === undefined || raw.write_path_prefixes === null ? [] : stringListOf(raw.write_path_prefixes, '写入前缀');
      // grantProject replaces the whole grant: omitted prefixes are cleared, not preserved.
      const after: WikiGrant = {
        vault_id: vault.id, project_id: projectId, created_at: current?.created_at ?? '', pinned_commit: pinned,
        path_prefixes: prefixes, write_path_prefixes: writePrefixes, granted_by: current?.granted_by ?? '',
      };
      const params = {
        vault_id: vault.id, project_id: projectId,
        ...(raw.pinned_commit === undefined ? {} : { pinned_commit: pinned }),
        ...(raw.path_prefixes === undefined ? {} : { path_prefixes: prefixes }),
        ...(raw.write_path_prefixes === undefined ? {} : { write_path_prefixes: writePrefixes }),
      };
      return {
        params, ...globalScope(callerProjectId, ctx), before: { grant: current },
        diff: [changeItem('Wiki 项目授权', current, after, grantText(current, ctx, projectId), grantText(after, ctx, projectId))],
        summary: `设置项目对 Wiki 知识库「${vault.name}」的授权`, beforeText: grantText(current, ctx, projectId), afterText: grantText(after, ctx, projectId),
      };
    },
    apply(params, ctx, actorCtx) {
      fire(ctx.ledger.wiki.grantProject(params.vault_id, {
        project_id: params.project_id, pinned_commit: params.pinned_commit ?? null,
        path_prefixes: params.path_prefixes ?? [], write_path_prefixes: params.write_path_prefixes ?? [],
      }, actorCtx), ctx, '设置 Wiki 项目授权');
    },
    revert(params, before, ctx, actorCtx) {
      const grant = (before as { grant?: WikiGrant | null } | undefined)?.grant ?? null;
      if (grant) {
        fire(ctx.ledger.wiki.grantProject(params.vault_id, {
          project_id: grant.project_id, pinned_commit: grant.pinned_commit,
          path_prefixes: grant.path_prefixes, write_path_prefixes: grant.write_path_prefixes,
        }, actorCtx), ctx, '回滚 Wiki 项目授权');
      } else {
        fire(ctx.ledger.wiki.revokeProject(params.vault_id, params.project_id, actorCtx), ctx, '撤销新增的 Wiki 项目授权');
      }
    },
  };

  const revoke: ConfigActionSpec<any> = {
    actionId: 'wiki.grant.revoke', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false,
    title: '撤销 Wiki 项目授权', summary: '收走一个项目对某个 Wiki 知识库的授权；一键撤销把原来的授权原样加回', ulidFallback: '已删除项目',
    inputSchema: object({ vault_id: described('Wiki 知识库编号'), project_id: described('项目编号') }, ['vault_id', 'project_id']),
    targetKey: (params) => `wiki:grant:${params.vault_id}:${params.project_id}`,
    readCurrent: (ctx) => ctx.ledger.wiki.listVaults().map((vault) => vault.name),
    readState(params, ctx) {
      const vault = ctx.ledger.wiki.listVaults().find((each) => each.id === String(params.vault_id ?? ''));
      if (!vault) return { ok: false };
      const grant = vault.grants.find((each) => each.project_id === String(params.project_id ?? '')) ?? null;
      // `revokeProject` is queued, so the grant is still there when `applied_version` is read and
      // gone a moment later; a live-grant token would make the undo look stale either way. The
      // token names the target and `before.grant` carries the exact grant to put back.
      return { ok: true, version: JSON.stringify({ vault: vault.id, project: String(params.project_id ?? '') }), before: { grant } };
    },
    normalize(raw, callerProjectId, ctx) {
      const vault = ctx.ledger.wiki.listVaults().find((each) => each.id === String(raw.vault_id ?? ''));
      if (!vault) throw new InputError('找不到这个 Wiki 知识库（可能已被删除）');
      const projectId = textOf(raw.project_id, '项目编号');
      const grant = vault.grants.find((each) => each.project_id === projectId);
      if (!grant) throw new InputError('这个项目对知识库没有授权');
      return {
        params: { vault_id: vault.id, project_id: projectId }, ...globalScope(callerProjectId, ctx), before: { grant },
        diff: [changeItem('Wiki 项目授权', grant, null, grantText(grant, ctx, projectId), '已撤销')],
        summary: `撤销项目对 Wiki 知识库「${vault.name}」的授权`, beforeText: grantText(grant, ctx, projectId), afterText: '已撤销',
      };
    },
    apply: (params, ctx, actorCtx) => { fire(ctx.ledger.wiki.revokeProject(params.vault_id, params.project_id, actorCtx), ctx, '撤销 Wiki 项目授权'); },
    revert(params, before, ctx, actorCtx) {
      const grant = (before as { grant?: WikiGrant } | undefined)?.grant;
      if (grant) {
        fire(ctx.ledger.wiki.grantProject(params.vault_id, {
          project_id: grant.project_id, pinned_commit: grant.pinned_commit,
          path_prefixes: grant.path_prefixes, write_path_prefixes: grant.write_path_prefixes,
        }, actorCtx), ctx, '恢复 Wiki 项目授权');
      }
    },
  };

  return [upsert, revoke];
}
