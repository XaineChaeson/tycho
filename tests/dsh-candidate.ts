// Only the disposable Host and its separate test node may qualify a loopback candidate.
import './guard.ts';
import { dshAdapter } from '../adapters/dsh.ts';
import { dshLeadDrivers } from '../adapters/dsh-lead.ts';
import type { Provider } from '../adapters/types.ts';

export function enableCandidate(lines: Provider[]) {
  const drivers = dshLeadDrivers(lines);
  const { roles, lead, sideAsk, providerBaseUrl, checkRouterTier } = dshAdapter;
  Object.assign(dshAdapter, drivers, { roles: { ...roles, lead: true, sideAsk: true } });
  return () => Object.assign(dshAdapter, { roles, lead, sideAsk, providerBaseUrl, checkRouterTier });
}
