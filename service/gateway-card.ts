// Bind the tool's public login name to one project and account revision. Only the
// authenticated browser may choose a different authorized route and confirm it.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dshProvider } from '../adapters/dsh-provider.ts';
import type { GatewayCardDraft } from '../shared/provider-form.ts';
import { assertNoSecretMaterial } from './config-registry.ts';
import { InputError } from './errors.ts';
import type { AccountRecord, Ledger } from './ledger.ts';

type SourceLedger = Pick<Ledger, 'loginPool' | 'listAccounts' | 'getProject' | 'defaultAccountName'>;
type Route = GatewayCardDraft['routes'][number];
const unavailable = () => new InputError('请核对项目的网关授权和线路。配置有变更时，请取消后重新发卡。');

const modelField = dshProvider.form.lines.find(line => line.id === 'custom')?.fields.find(field => field.kind === 'models');
function visibleModels(models: unknown): boolean {
  return !!modelField && Array.isArray(models) && models.every(model =>
    typeof model?.id === 'string' && !/[\p{C}]/u.test(model.id) &&
    (model.efforts === undefined || (Array.isArray(model.efforts)
      && model.efforts.every((effort: unknown) => typeof effort === 'string' && modelField.efforts.includes(effort)))));
}

function publicRoute(account: AccountRecord, projectId: string): Route | undefined {
  const { provider, name } = account;
  if (account.executor !== 'dsh' || provider?.line !== 'custom' || typeof provider.baseURL !== 'string') return;
  // The adapter accepts advanced YAML and normalizes unknown fields. A card accepts
  // only a complete, already canonical public definition with no such extensions.
  if (!visibleModels(provider.models) || Object.keys(provider).some(key => !['line', 'api', 'baseURL', 'models'].includes(key))) return;
  if (!/^https?:\/\/[^/]/.test(provider.baseURL) || /[?#%@\\\p{C}]/u.test(provider.baseURL)) return;
  const checked = dshProvider.check(provider);
  if ('problem' in checked || !isDeepStrictEqual(checked.provider, provider)) return;
  const url = new URL(provider.baseURL);
  if (url.href !== provider.baseURL && url.href !== provider.baseURL + '/') return;
  try { assertNoSecretMaterial({ name, provider }); }
  catch (err) { if (err instanceof InputError) return; throw err; }
  const version = createHash('sha256').update(JSON.stringify([
    projectId, account.id, account.created_at, account.updated_at, name, provider,
  ])).digest('hex');
  return { source: name, version, provider: checked.provider as Route['provider'] };
}

function routesOf(ledger: SourceLedger, projectId: string | null, source: unknown, alternatives: boolean): Route[] {
  if (!projectId || typeof source !== 'string' || !source.trim()) throw unavailable();
  ledger.getProject(projectId);
  const allowed = new Set(ledger.loginPool({ project_id: projectId }).ids);
  const routes: Route[] = [];
  let first: Route | undefined;
  for (const account of ledger.listAccounts()) {
    if (!allowed.has(account.id) || (!alternatives && account.name !== source)) continue;
    const route = publicRoute(account, projectId);
    if (!route) continue;
    if (account.name === source) first = route;
    else routes.push(route);
  }
  if (!first) throw unavailable();
  return [first, ...routes];
}

export function accountCardTarget(ledger: SourceLedger, projectId: string | null, params: Record<string, unknown>) {
  if (Object.keys(params).some(key => key !== 'executor' && key !== 'source_account')
    || ('executor' in params && (typeof params.executor !== 'string' || !/^[\w.-]+$/.test(params.executor)))) {
    throw new InputError('新建账号卡只接受执行器和已有的网关账号名称');
  }
  if (!Object.hasOwn(params, 'source_account')) return params;
  if (params.executor !== 'dsh') throw unavailable();
  const [route] = routesOf(ledger, projectId, params.source_account, false);
  return { ...params, source_version: route!.version };
}

export function gatewayDraft(ledger: SourceLedger, projectId: string | null, params: Record<string, unknown>): GatewayCardDraft | undefined {
  if (!Object.hasOwn(params, 'source_version') && !Object.hasOwn(params, 'source_account')) return;
  const routes = routesOf(ledger, projectId, params.source_account, true);
  if (params.executor !== 'dsh' || routes[0]!.version !== params.source_version) throw unavailable();
  return { name: ledger.defaultAccountName('dsh'), routes };
}

export function confirmedGatewayPayload(draft: GatewayCardDraft, payload: Record<string, unknown>): Record<string, unknown> {
  const { confirmed_gateway: confirmation, ...fields } = payload;
  if (Object.keys(fields).some(key => !['name', 'executor', 'provider', 'credential'].includes(key))
    || fields.executor !== 'dsh' || !confirmation || typeof confirmation !== 'object' || Array.isArray(confirmation)
    || Object.keys(confirmation).some(key => !['version', 'baseURL', 'api'].includes(key))) throw unavailable();
  const { version, baseURL, api } = confirmation as Record<string, unknown>;
  const route = draft.routes.find(row => row.version === version);
  const provider = fields.provider as Record<string, unknown> | undefined;
  if (!route || route.provider.baseURL !== baseURL || provider?.line !== 'custom'
    || provider.baseURL !== baseURL || provider.api !== api || !visibleModels(provider.models)) throw unavailable();
  return fields;
}
