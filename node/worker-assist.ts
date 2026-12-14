// A matching local challenge is the only effect of the SSH command. The live node
// still owns the probe and installer. No environment or account crosses the link.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { WorkerAssistance } from '../shared/node-protocol.ts';
import { existingIdentity } from './client-identity.ts';

interface Local {
  dir: string;
  node: string;
  principal?: () => string;
  run?: (args: string[]) => Promise<void>;
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const deny = () => new Error('SSH 协助未核实，请检查两端授权、身份、主机公钥和连接');
const ttl = 600_000;

export function assistIdentity(dataDir: string, node?: string): Local {
  const identity = existingIdentity(dataDir);
  if (!identity || (node && identity.id !== node)) throw deny();
  return { dir: identity.dir, node: identity.id };
}

function principal() {
  if (process.platform !== 'win32') return String(process.getuid!());
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:\\/i.test(root)) throw deny();
  const sid = execFileSync(join(root, 'System32', 'whoami.exe'), ['/user','/fo','csv','/nh'],
    { windowsHide: true, encoding:'utf8', timeout:3000, maxBuffer:4096, stdio:['ignore','pipe','ignore'] })
    .match(/,"(S-1-[0-9-]+)"\s*$/)?.[1];
  if (!sid) throw deny();
  return sid;
}

const owner = (local: Local) => hash([local.node, (local.principal ?? principal)()]);
const folder = (local: Local) => join(local.dir,'worker-requests');

function advance(local: Local, token: string, from: 'pending' | 'ready') {
  if (!/^[a-f0-9]{64}$/.test(token)) throw deny();
  const file = join(folder(local), token);
  const proof = JSON.parse(readFileSync(file + '.' + from,'utf8'));
  if (proof.owner !== owner(local) || !(proof.expires > Date.now()) || proof.token !== token) throw deny();
  renameSync(file + '.' + from, file + (from === 'pending' ? '.ready' : '.used'));
}

export function acceptRequest(local: Local, token: string) {
  try { advance(local, token, 'pending'); } catch { throw deny(); }
}

async function trigger(local: Local, request: WorkerAssistance, token: string) {
  if (local.node !== request.helper || (!local.run && !['darwin','linux'].includes(process.platform))) throw deny();
  const policy = JSON.parse(readFileSync(join(local.dir,'worker-assist.json'),'utf8'));
  for (const key of ['helper','target','project','executor','action'] as const) {
    if (!request[key] || request[key] !== policy[key]) throw deny();
  }
  if (!Number.isSafeInteger(policy.expires) || policy.expires < request.expires ||
    typeof policy.address !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(policy.address) ||
    typeof policy.user !== 'string' || !/^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(policy.user) ||
    !Number.isInteger(policy.port) || policy.port < 1 || policy.port > 65535) throw deny();
  const key = Buffer.from(policy.hostKey,'base64');
  if (key.toString('base64') !== policy.hostKey || key.length !== 51 ||
    key.subarray(0,19).toString('hex') !== '0000000b7373682d6564323535313900000020' ||
    'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=$/,'') !== request.fingerprint) throw deny();
  const temp = mkdtempSync(join(local.dir,'worker-key-'));
  try {
    const hosts = join(temp,'known_hosts');
    if (!local.run && /[\s%"'$\\]/.test(hosts)) throw deny();
    writeFileSync(hosts,'tycho-worker ssh-ed25519 ' + policy.hostKey + '\n',{mode:0o600,flag:'wx'});
    const args = ['-F','none','-T','-n', ...[
      'StrictHostKeyChecking=yes','BatchMode=yes','HostKeyAlias=tycho-worker','UserKnownHostsFile='+hosts,
      'GlobalKnownHostsFile=none','HostKeyAlgorithms=ssh-ed25519','UpdateHostKeys=no','VerifyHostKeyDNS=no',
      'ForwardAgent=no','ClearAllForwardings=yes','ConnectTimeout=8','ConnectionAttempts=1','PreferredAuthentications=publickey',
    ].flatMap(value=>['-o',value]),'-p',String(policy.port),'-l',policy.user,policy.address,'tycho node worker-request '+token];
    if (local.run) await local.run(args);
    else await promisify(execFile)('/usr/bin/ssh',args,{timeout:Math.min(15000,Math.max(1,request.expires-Date.now())),maxBuffer:4096,killSignal:'SIGKILL'});
  } finally { rmSync(temp,{recursive:true,force:true}); }
}

export async function workerAssist(local: Local, step: 'prepare'|'trigger'|'consume', request: WorkerAssistance) {
  try {
    if (!Number.isSafeInteger(request.expires) || request.expires <= Date.now() || request.expires > Date.now()+ttl ||
      !['check','install','repair'].includes(request.action) || !['codex','gemini'].includes(request.executor) ||
      request.helper === request.target || !/^[a-f0-9]{64}$/.test(request.plan)) throw deny();
    const token = hash([request.project,request.helper,request.target,request.action,request.executor,
      request.fingerprint,request.expires,request.attempt,request.plan]);
    if (step === 'trigger') await trigger(local, request, token);
    else {
      if (local.node !== request.target) throw deny();
      if (step === 'consume') advance(local,token,'ready');
      else if (step === 'prepare') {
        const dir = folder(local);
        mkdirSync(dir,{recursive:true,mode:0o700});
        for (const name of readdirSync(dir)) {
          if (/^[a-f0-9]{64}\.(pending|ready|used)$/.test(name) && statSync(join(dir,name)).mtimeMs < Date.now()-ttl)
            rmSync(join(dir,name));
          if (name.startsWith(token+'.')) throw deny();
        }
        writeFileSync(join(dir,token+'.pending'),JSON.stringify({owner:owner(local),token,expires:request.expires}),{flag:'wx',mode:0o600});
      } else throw deny();
    }
    return {confirmed:token};
  } catch { throw deny(); }
}
