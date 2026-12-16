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
  const additions = [
    { method: 'POST', path: '/api/provider-probe', outside: false, auth: 'token' },
    // Desktop device identity, session binding, in-app execution opt-in, and private runtime download.
    { method: 'GET', path: '/api/desktop/device', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/desktop/devices', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/desktop/bind/challenge', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/desktop/bind/complete', outside: true, auth: 'anonymous' },
    { method: 'POST', path: '/api/desktop/device/action-ticket', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/desktop/device/link-existing', outside: true, auth: 'anonymous' },
    { method: 'POST', path: '/api/desktop/device/disable', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/desktop/devices/:id/revoke', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/desktop/runtime/info', outside: true, auth: 'anonymous' },
    { method: 'POST', path: '/api/desktop/runtime/package', outside: true, auth: 'anonymous' },
    { method: 'POST', path: '/api/inbox/review', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/inbox/undo-review', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/inbox/history', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/backup/space', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/executors/assist/trust', outside: true, auth: 'login' },
    { method: 'PUT', path: '/api/executors/assist/trust', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/machines/:id/follow-release', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/machines/replacement/preview', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/machines/replacement/apply', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/node/provider-probe', outside: true, auth: 'node' },
    { method: 'GET', path: '/api/wiki/vaults/:id/runs', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/projects/:id/wiki-runs/:fire', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/wiki/vaults/:id/run-diff', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/wiki/vaults/:id/tree', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/usage/tasks', outside: true, auth: 'login' },
    { method: 'PUT', path: '/api/projects/sidebar-groups', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/projects/:id/chat-search', outside: true, auth: 'login' },
    { method: 'PUT', path: '/api/tasks/:id/chat-model', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/tasks/:id/chat-model', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/projects/:id/chat-model', outside: true, auth: 'login' },
    { method: 'PUT', path: '/api/projects/:id/chat-model', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/projects/:id/chat-model', outside: true, auth: 'login' },
    // One project in the shape a save answers with, so a page reading a single project gets the
    // same effective identity the list would give it.
    { method: 'GET', path: '/api/projects/:id', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/action-cards', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/action-cards/:id/begin', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/action-cards/:id/submit', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/action-cards/:id/complete', outside: true, auth: 'login' },
    { method: 'POST', path: '/api/action-cards/:id/cancel', outside: true, auth: 'login' },
    { method: 'GET', path: '/api/messages/:id/process', outside: true, auth: 'login' },
  ];
  // Keyed by method and path: a new method on a path that already exists (a project read beside
  // its save and its delete) is its own addition, and must not drag the older rows into this list.
  const addedKeys = new Set(additions.map(route => `${route.method} ${route.path}`));
  assert.deepEqual(http.routes.filter(route => addedKeys.has(`${route.method} ${route.path}`)), additions);
  const previousRoutes = http.routes.filter(route => !addedKeys.has(`${route.method} ${route.path}`));
  // Fingerprint of createHttp().routes, including duplicate paths. This value moved once, for
  // v1.4.1's removal of the two routes nothing reads (GET /api/themes, GET /api/locales/template);
  // every other change to the table must be in `additions` above.
  assert.equal(createHash('sha256').update(JSON.stringify(previousRoutes)).digest('hex'), '548302636e4848c0c5204ec6a17cbd4c3b70f0f858eac1364b25b768584fac14');
});
