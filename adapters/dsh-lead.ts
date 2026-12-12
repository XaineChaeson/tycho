import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATCH_LIST } from '../shared/tier-form.ts';
import { dshCredential, dshProvider } from './dsh-provider.ts';
import type { NativeRouterBridge } from './types.ts';

export const dshNativeRouterBridge: NativeRouterBridge = {
  command: 'dsh-lead-preview',
  script: fileURLToPath(new URL('../service/router-dsh.ts', import.meta.url)),
  prepare({ home, provider, tierText, credential }) {
    if (!provider || !credential) throw new Error('dsh 负责人候选需要配置托管线路');
    const validated = dshProvider.check(provider);
    if ('problem' in validated) throw new Error('dsh 负责人线路无效');
    if (validated.provider.more) throw new Error('dsh 负责人候选不能加载自定义线路补丁');
    const selected = PATCH_LIST.parse(tierText ?? '');
    const route = dshProvider.route(validated.provider);
    const models = dshProvider.models(validated.provider);
    if (!selected?.model || (selected.provider && selected.provider !== route)
      || (models && !models.some(({ id }) => id === selected.model))) {
      throw new Error('请为 dsh 负责人在该线路上明确选择模型');
    }
    return {
      credentialEnv: {
        [dshCredential({ provider: validated.provider }).variable]: credential,
        HOME: home, USERPROFILE: home, DSH_HOME: join(home, 'dsh'), DSH_AGENTS_HOME: join(home, 'agents'),
      },
      profile: {
        provider: route,
        model: selected.model,
        ...(selected.effort ? { effort: selected.effort } : {}),
        patches: [dshProvider.config(validated.provider).text],
      },
    };
  },
};

export function dshRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function extension(value: unknown) {
  return dshRecord(dshRecord(dshRecord(value)._meta).tychoLead);
}

export function dshLeadHandshake(init: unknown): boolean {
  const meta = extension(init);
  return meta.version === 1 && meta.receipts === true;
}

export function dshSideAskReady(init: unknown, session: unknown): boolean {
  const tools = extension(session).tools;
  return dshLeadHandshake(init) && Array.isArray(tools) && tools.length === 0;
}

export function dshLeadReady(init: unknown, session: unknown, requested: readonly string[]): boolean {
  const tools = extension(session).tools;
  return dshLeadHandshake(init)
    && Array.isArray(tools)
    && requested.length > 0
    && new Set(requested).size === requested.length
    && new Set(tools).size === requested.length
    && tools.length === requested.length
    && requested.every(name => tools.includes('mcp__tycho__' + name));
}

interface LeadFailure {
  is_error: true;
  result: string;
  api_error_status?: number;
  error_kind?: 'quota';
  tool_activity?: boolean;
}

export function dshLeadFailure(error: unknown): LeadFailure {
  const data = dshRecord(dshRecord(error).data);
  const code = data.tychoLeadCode;
  const status = data.status;
  const activity = typeof data.toolActivity === 'boolean' ? { tool_activity: data.toolActivity } : {};
  if (code === 'AUTH' || code === 'MISSING_CREDENTIAL' || code === 'INVALID_CREDENTIAL'
    || code === 'ACCOUNT_SIGN_IN_REQUIRED' || code === 'ACCOUNT_TOKEN_INVALID' || code === 'ACCOUNT_SIGNED_OUT'
    || status === 401 || status === 403) {
    return { is_error: true, result: 'dsh authentication required', api_error_status: status === 403 ? 403 : 401, ...activity };
  }
  if ((code === 'QUOTA' || code === 'ACCOUNT_QUOTA') && typeof data.toolActivity === 'boolean') {
    return { is_error: true, result: 'dsh 额度已用完', error_kind: 'quota', ...activity };
  }
  if (code === 'RATE_LIMIT') return { is_error: true, result: 'dsh 暂时限流', ...activity };
  if (code === 'TOOLS_UNAVAILABLE') return { is_error: true, result: 'dsh 所需工具不可用', ...activity };
  return { is_error: true, result: 'dsh 回合未确认完成', ...activity };
}
