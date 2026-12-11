// The route name is chosen separately on every machine. The endpoint path and credential
// together identify the actual gateway account, even when a host serves several tenants.
import { createHash } from 'node:crypto';

export function gatewayIdentityKey(executor: string, base: unknown, credential: string | undefined): string | undefined {
  if (typeof base !== 'string' || !credential) return undefined;
  let url: URL;
  try { url = new URL(base); } catch { return undefined; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return undefined;
  const endpoint = url.origin + url.pathname.replace(/\/+$/, '') + url.search;
  return 'gateway-v2:' + createHash('sha256').update(JSON.stringify([executor, endpoint, credential])).digest('hex');
}
