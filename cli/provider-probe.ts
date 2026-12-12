// Run from a trusted installation only. Neither service nor registration tokens are arguments.
import { isAbsolute } from 'node:path';
import { existingIdentity, leaveRequested, readToken } from '../node/client-identity.ts';
import { readOrigin } from '../node/cli.ts';
import { openProbeRelay } from '../node/provider-probe.ts';
import { serviceState } from './service-client.ts';

async function post(url: string, token: string, body: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30_000);
  const result = await fetch(url, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!result.ok) throw Error();
  return await result.json() as Record<string, unknown>;
}

async function run([action, dir, project, login, machine, version, ...extra]: string[]) {
  if (!dir || !isAbsolute(dir) || extra.length || process.env.NODE_DEBUG) throw Error();
  if (action === 'relay') {
    const id = login;
    if (!project || !id || machine) throw Error();
    const identity = existingIdentity(dir);
    if (!identity || leaveRequested(identity)) throw Error();
    const origin = readOrigin(identity);
    const token = readToken(identity);
    if (!origin || !token) throw Error();
    const target = new URL(origin);
    if (origin !== target.origin || !(target.protocol === 'https:' ||
      (target.protocol === 'http:' && target.hostname === '127.0.0.1'))) throw Error();
    const url = origin + '/api/node/provider-probe';
    const { proof, words, expires } = await post(url, token, { action: 'claim', project, id });
    if (typeof proof !== 'string' || !Array.isArray(words) || typeof expires !== 'number') throw Error();
    const base = { project, id, proof };
    const relay = await openProbeRelay(words, async (step, signal) => {
      if (leaveRequested(identity) || readToken(identity) !== token || readOrigin(identity) !== origin) throw Error();
      const { word } = await post(url, token, { ...base, action: 'step', step }, signal);
      if (typeof word !== 'string') throw Error();
      return { word };
    });
    process.once('SIGINT', relay.close);
    process.once('SIGTERM', relay.close);
    const timer = setTimeout(relay.close, Math.max(1, Math.min(expires - Date.now(), 180_000)));
    console.log(JSON.stringify({ url: relay.url, words }));
    const ok = await relay.done;
    clearTimeout(timer);
    if (!ok) {
      await post(url, token, { ...base, action: 'stop' }).catch(() => {});
      throw Error();
    }
    return;
  }
  const state = await serviceState(dir);
  if (state.state !== 'running') throw Error();
  const url = 'http://127.0.0.1:' + state.port + '/api/provider-probe';
  if (action === 'cancel' && project && !login) {
    await post(url, state.token, { action, id: project });
    return;
  }
  if (!project || !login || !machine || !(action === 'inspect' && !version || action === 'approve' && version)) throw Error();
  const result = await post(url, state.token, { action, purpose: 'lead-echo-v1', project, login, machine, version });
  console.log(JSON.stringify(result));
}

if (import.meta.main) run(process.argv.slice(2)).catch(() => {
  console.error('验收已停止。请核对受信任安装、项目授权、节点和线路版本，结果不明时不要重试。');
  process.exitCode = 1;
});
