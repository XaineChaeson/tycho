// Run only as a separate candidate. No Host, login, node, proof or gateway configuration input.
import './guard.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { test } from 'node:test';
import { enableCandidate } from './dsh-candidate.ts';
import { setup } from './session-host-fixture.ts';
import { routerMaterial } from '../service/router-material.ts';
import { USER } from './helpers.ts';

test('lead-echo-v1', { timeout: 150_000 }, async t => {
  const entry = process.argv[2];
  assert(entry && isAbsolute(entry) && process.argv.length === 3);
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    assert(raw.length < 512);
  }
  const input = JSON.parse(raw);
  const { url, words } = input;
  assert(Object.keys(input).sort().join() === 'url,words' && typeof url === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(url));
  assert(Array.isArray(words) && words.length === 2 && words[0] !== words[1] &&
    words.every(word => typeof word === 'string' && /^[a-f0-9]{10}$/.test(word)));
  const models = [{ id: 'fixture-standard' }, { id: 'fixture-light' }];
  const restore = enableCandidate([{ line: 'custom', api: 'openai-completions', baseURL: url, models }]);
  t.after(() => { restore(); });
  const tools = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/tools/list') return res.writeHead(403).end();
    res.end(JSON.stringify({ tools: [{ name: 'get_project', description: 'Read the isolated project.',
      inputSchema: { type: 'object', properties: {} } }] }));
  });
  tools.listen(0, '127.0.0.1');
  await once(tools, 'listening');
  t.after(() => { tools.closeAllConnections(); tools.close(); });
  const address = tools.address();
  assert(address && typeof address !== 'string');
  const { f, host, settled, outbound } = setup(t, {}, {
    material: (project, leadId) => routerMaterial(f.ledger, project, 64 * 1024, { leadId }),
    toolNames: ['get_project'], hostLogin: () => null,
    launchWith: async (_project, lead) => ({
      executor: 'dsh', claude: [process.execPath, entry], token: 'tycho-loopback', baseUrl: url,
      tier: { kind: 'content', text: '- id: agent-default-model\n  config:\n    provider: tycho\n    model: ' + models[lead ? 1 : 0]!.id + '\n' },
    }),
  });
  const { ledger, projectId } = f;
  const domain = ledger.createLead(projectId, { name: '验证', charter: '复述短词' }, USER);
  const sessions = new Set<string>();
  try {
    await host.start(address.port);
    for (const [scope, leadId] of [null, domain.id].entries()) {
      let session: string | undefined;
      for (const [step, text] of [words[scope], '复述刚才的短词'].entries()) {
        const id: string = ledger.receiveMessage({ channel: 'console', externalId: scope + '-' + step, actor: 'user', text, projectId, leadId }).id;
        assert.equal(await settled(id), 'processed', `scope=${scope} step=${step}`);
        assert(outbound().at(-1)?.text.trim() === words[scope]);
        const ref = ledger.currentContext(projectId, leadId)?.session_ref;
        assert(ref && (!session || ref === session));
        session = ref;
        sessions.add(ref);
        assert.equal(ledger.routerReceipts([id]).get(id)?.confirmed.model, models[scope]!.id);
      }
    }
    assert.equal(sessions.size, 2);
    assert.equal(outbound().length, 4);
  } finally { await host.stop(); }
});
