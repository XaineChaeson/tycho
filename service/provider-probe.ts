// The node authorizes one counter increment. Only this process can construct the wire request.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { request as http, type ServerResponse } from 'node:http';
import { request as https } from 'node:https';
import { isIPv4 } from 'node:net';
import { ADAPTERS } from '../adapters/all.ts';
import { resolveTier } from '../shared/tiers.ts';
import { quotaUsedUp } from '../shared/labels.ts';
import { InputError } from './errors.ts';
import type { HttpOptions } from './http.ts';
import type { MachineRecord } from './ledger.ts';
import { blockedBy, loginStandings } from './pick.ts';

type Body = Record<string, unknown>;
type Scope = { project: string; machine: string; login: string; purpose: string };
type Grant = Scope & {
  id: string; version: string; expires: number; words: string[]; proof?: string;
  next: number; busy: boolean; stop: AbortController; timer: NodeJS.Timeout;
};
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const denied = () => new InputError('验收未获准或已结束，请在受信任主机上重新核对');
function requireThat(ok: unknown): asserts ok {
  if (!ok) throw denied();
}
function exact(body: Body, ...fields: string[]) {
  requireThat(Object.keys(body).length === fields.length + 1 && fields.every(field => Object.hasOwn(body, field)));
}

// A canonical private literal removes DNS, redirects, proxy configuration and alternate URL parses.
export function probeEndpoint(base: unknown) {
  requireThat(typeof base === 'string');
  const url = new URL(base);
  const host = url.hostname;
  requireThat(isIPv4(host) && /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])\.)/.test(host));
  requireThat(['https:', 'http:'].includes(url.protocol) && base === url.origin + '/v1');
  return new URL(base + '/chat/completions');
}

type Selection = { model: string; effort?: string };
async function echo(url: URL, key: string, selection: Selection, word: string, repeat: boolean, signal: AbortSignal) {
  const messages = [{ role: 'user', content: 'Reply only with ' + word }];
  if (repeat) messages.push({ role: 'assistant', content: word }, { role: 'user', content: 'Repeat the word.' });
  const body = JSON.stringify({ model: selection.model, reasoning_effort: selection.effort,
    messages, stream: false, max_tokens: 128 });
  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport(url, { method: 'POST', agent: false, signal, headers: {
      authorization: 'Bearer ' + key, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    } }, res => {
      res.on('error', reject);
      if (res.statusCode !== 200 || !/^application\/json\b/i.test(res.headers['content-type'] ?? '')) {
        res.destroy();
        reject(denied());
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 65536) res.destroy(denied());
        else chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.end(body);
  });
  const data = JSON.parse(bytes.toString('utf8'));
  const choice = data.choices?.[0];
  requireThat(data.model === selection.model && data.choices.length === 1 && choice.finish_reason === 'stop'
    && choice.message.role === 'assistant' && !choice.message.tool_calls && !choice.message.function_call
    && choice.message.content.trim() === word);
}

export function createProviderProbe({ ledger, accounts, nodes }: Pick<HttpOptions, 'ledger' | 'accounts' | 'nodes'>, now = Date.now) {
  const grants = new Map<string, Grant>();
  let closed = false;

  function resolve(scope: Scope) {
    const { project, machine, login, purpose } = scope;
    requireThat(!closed && purpose === 'lead-echo-v1' && !process.env.NODE_DEBUG);
    const target = ledger.listMachines().find(m => m.uid === machine);
    requireThat(target && !target.leftAt && !target.drainAt && !target.destroyedAt && !target.poolId && !target.ephemeral && nodes.connected(target.id));
    requireThat(ledger.getProject(project) && ledger.mayWriteProject(project) && !ledger.getRestore()
      && ledger.dispatchConditions().canDispatch && !ledger.projectStopped(project)
      && !ledger.scopePaused(project) && ledger.machineAllowedFor(project, target)
      && ledger.loginPool({ project_id: project }, true).ids.includes(login));
    const account = ledger.getAccount(login);
    requireThat(account?.provider && !account.machine && !account.poolId && ledger.accountCredentialRef(login));
    const adapter = ADAPTERS[account.executor];
    const declaration = adapter?.provider;
    const checked = declaration?.check(account.provider);
    requireThat(declaration?.identityKey && checked && 'provider' in checked);
    const provider = checked.provider;
    requireThat(provider.line === 'custom' && provider.api === 'openai-completions' && !provider.more);
    const url = probeEndpoint(provider.baseURL);
    const tiers = (['standard', 'light'] as const).map(tier => {
      const value = resolveTier(tier, account)?.value;
      const fields = value && adapter?.tierForm?.parse(value.text);
      requireThat(value && !declaration.tierProblem(provider, value) && fields?.model && fields.provider === declaration.route(provider)
        && /^[\w./:-]{1,128}$/.test(fields.model) && (!fields.effort || /^[\w-]{1,32}$/.test(fields.effort)));
      const model = ledger.routeCatalog(account, tier)?.find(m => m.id === fields.model);
      requireThat(model && (!fields.effort || model.efforts?.includes(fields.effort)));
      const store = { get: ledger.getAccount, list: () => [...ledger.listAccounts(), ...ledger.listMachineLogins(), ...ledger.listPoolLocalLogins()] };
      const [standing] = loginStandings(ledger, store, [account], project, now(), tier, ledger.taskDispatchPolicy(tier, project).slots);
      requireThat(standing && !blockedBy(standing, now()) && standing.match.slot !== 'off' && !quotaUsedUp(standing.quota.windows));
      return { model: fields.model, effort: fields.effort };
    });
    const identity = ledger.loginState(login).identity.quotaOwner;
    requireThat(identity?.startsWith('gateway-v2:'));
    const view = { project, machine, login, purpose, endpoint: url.href, protocol: provider.api, tiers };
    const version = digest(JSON.stringify([view, ledger.loginConfigVersion(login), ledger.dispatchConfigVersion(project),
      ledger.policy.pauseEpochTokenFor(project), ledger.quotaGeneration(login), identity]));
    return { view: { ...view, version }, url, key() {
      const secret = accounts.credentialOf?.(login);
      requireThat(secret && secret.ref === ledger.accountCredentialRef(login)
        && declaration.identityKey!(provider, secret.value) === identity);
      return secret.value;
    } };
  }

  function record(g: Grant, event: string, step?: number) {
    ledger.noteAction('provider.probe', { actor: event === 'approve' || event === 'cancel' ? 'cli' : 'service' }, {},
      { project_id: g.project, login_id: g.login, machine_uid: g.machine, purpose: g.purpose, id: g.id,
        version: g.version, expires: g.expires, event, step });
  }
  function end(g: Grant) {
    grants.delete(g.id);
    clearTimeout(g.timer);
    g.stop.abort();
  }
  function lookup(body: Body) {
    const g = typeof body.id === 'string' && grants.get(body.id);
    requireThat(g && now() < g.expires);
    return g;
  }
  function verify(g: Grant) {
    requireThat(grants.get(g.id) === g && now() < g.expires);
    const route = resolve(g);
    requireThat(route.view.version === g.version);
    return route;
  }

  function owner(body: Body) {
    try {
      if (body.action === 'cancel') {
        exact(body, 'id');
        const g = lookup(body);
        end(g);
        record(g, 'cancel');
        return { stopped: true };
      }
      const { project, machine, login, purpose } = body;
      requireThat(typeof project === 'string' && typeof machine === 'string' && typeof login === 'string' && typeof purpose === 'string');
      const scope = { project, machine, login, purpose };
      exact(body, ...Object.keys(scope), ...(body.action === 'approve' ? ['version'] : []));
      const { view } = resolve(scope);
      if (body.action === 'inspect') return view;
      requireThat(body.action === 'approve' && body.version === view.version);
      requireThat(![...grants.values()].some(g => g.machine === machine || g.login === login));
      const id = randomUUID();
      const lifetime = 180_000;
      const g: Grant = { ...scope, id, version: view.version, expires: now() + lifetime, next: 0, busy: false,
        words: [randomBytes(5).toString('hex'), randomBytes(5).toString('hex')], stop: new AbortController(),
        timer: setTimeout(() => end(g), lifetime).unref() };
      try { record(g, 'approve'); } catch { end(g); throw denied(); }
      grants.set(id, g);
      return { id, expires: g.expires };
    } catch { throw denied(); }
  }

  async function node(body: Body, machine: MachineRecord, response: ServerResponse) {
    const g = lookup(body);
    requireThat(machine.uid === g.machine && body.project === g.project);
    if (g.proof) requireThat(typeof body.proof === 'string' && digest(body.proof) === g.proof);
    try {
      const route = verify(g);
      requireThat(!response.destroyed);
      if (!g.proof) {
        exact(body, 'project', 'id');
        requireThat(body.action === 'claim');
        const proof = randomBytes(32).toString('hex');
        g.proof = digest(proof);
        record(g, 'claim');
        return { proof, words: g.words, expires: g.expires };
      }
      if (body.action === 'stop') {
        exact(body, 'id', 'project', 'proof');
        end(g);
        record(g, 'stop');
        return { stopped: true };
      }
      exact(body, 'id', 'project', 'proof', 'step');
      requireThat(!g.busy && body.action === 'step' && body.step === g.next && g.next < 6);
      const step = g.next++;
      g.busy = true;
      const index = Math.floor(step / 3);
      const word = step % 3 === 0 ? 'ping' : g.words[index]!;
      response.once('close', () => { if (!response.writableFinished) end(g); });
      record(g, 'reserved', step);
      const signal = AbortSignal.any([g.stop.signal, AbortSignal.timeout(25_000)]);
      await echo(route.url, route.key(), route.view.tiers[index]!, word, step % 3 === 2, signal);
      verify(g);
      record(g, 'confirmed', step);
      g.busy = false;
      if (g.next === 6) end(g);
      return { word };
    } catch {
      if (grants.has(g.id)) {
        end(g);
        try { record(g, 'stopped'); } catch { /* The outstanding reservation remains unresolved. */ }
      }
      throw denied();
    }
  }
  // Re-check between requests too. A revoked and then restored grant must stay dead.
  const unsubscribe = ledger.onChange(({ actions }) => {
    if (!grants.size || !actions.some(action => /^(account|project|machine|setting|pause|dispatch|login)\./.test(action))) return;
    for (const g of grants.values()) {
      try { verify(g); } catch { end(g); }
    }
  });
  return { owner, node, close() {
    closed = true;
    unsubscribe();
    for (const g of grants.values()) end(g);
  } };
}
