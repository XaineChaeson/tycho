// Guards the public module bindings and first-match route/auth order across backend refactors.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import * as client from '../node/client.ts';
import * as http from '../service/http.ts';
import * as ledger from '../service/ledger.ts';
import { consoleApp } from './console-helpers.ts';

test('the three backend entry points retain their named runtime exports', () => {
  for (const [entry, names] of [
    [client, 'HANDOVER_FILE_ENV NodeHttpError busyRuns clearClientStop clearLeave clearPendingJoin clearToken clientStopRequestedFor createClient existingIdentity factsOf identityOf joinHost leaveRequested readPendingJoin readToken recoverManagedWorkspaces requestClientStop requestLeave writePendingJoin writeToken'],
    [http, 'createHttp createStream hydrateMessageEvent loginLinkPath'],
    [ledger, 'NotFoundError TRANSIENT_REST_REASON WARM_THREAD_TTL_MS compressReceiptForWakeup compressUpstreamText credentialRejected isTransientRestReason loginMissing loginRefused machineEnds materialEnd neverStarted openLedger parseScopeKey restingUntil scopeKey threadLifecycleOf unconfirmedSince unknownFrom unreachableSince unverifiableReason usageNow workerNeverRan'],
  ] as const) assert.deepEqual(Object.keys(entry).sort(), names.split(' '));
});

test('every route retains its position, method, path, audience and authentication', async t => {
  const { http } = await consoleApp(t);
  const added = http.routes.filter(route => route.path === '/api/wiki/vaults/:id/tree');
  assert.deepEqual(added, [{ method: 'GET', path: '/api/wiki/vaults/:id/tree', outside: true, auth: 'login' }]);
  const previousRoutes = http.routes.filter(route => route.path !== '/api/wiki/vaults/:id/tree');
  // Fingerprint of createHttp().routes on d1580055, including duplicate paths.
  assert.equal(createHash('sha256').update(JSON.stringify(previousRoutes)).digest('hex'), '9098b062c13aeb78bf2641d62231bd7cc035e36f7a1604192c850d12d1cefa77');
});
