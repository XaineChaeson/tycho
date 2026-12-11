import { tierOverrides } from '@shared/tiers.ts';
import type { accountBody } from '@/lib/accounts';
import { api } from '@/lib/api';
import type { Account } from '@/lib/types';

export type AccountSaveBody = ReturnType<typeof accountBody> & { config_version?: string | undefined };

const SAVE_TIMEOUT_MS = 15_000;

function checkAccount(account: Account | undefined, id: string): Account {
  if (account?.id !== id || typeof account.name !== 'string' || typeof account.executor !== 'string'
    || !account.tiers || typeof account.tiers !== 'object') {
    throw new Error('Missing account in response');
  }
  return account;
}

export async function saveAccount(id: string, body: AccountSaveBody): Promise<Account> {
  const reply = await api<{ account: Account }>(`/api/accounts/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
  });
  return checkAccount(reply?.account, id);
}

export async function readSavedAccount(id: string): Promise<Account> {
  const reply = await api<{ accounts: Account[] }>('/api/accounts', {
    cache: 'no-store',
    signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
  });
  return checkAccount(reply?.accounts?.find(account => account.id === id), id);
}

export function matchesSavedAccount(account: Account, body: AccountSaveBody): boolean {
  const tiers = tierOverrides(account.tiers, account.tier_sources);
  return body.name === account.name && body.executor === account.executor
    && body.permission_mode === account.permission_mode && body.timeout_ms === account.timeout_ms && body.max_runs === account.max_runs
    && (body.provider === undefined || JSON.stringify(body.provider) === JSON.stringify(account.provider))
    && Object.entries(body.tiers).every(([tier, value]) => tiers[tier]?.text === value.text);
}
