import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { prepareOwnerOnlyDirectory, writeOwnerOnly } from '../service/secrets.ts';
import type { NodeFacts } from '../shared/node-protocol.ts';
import { machineScope } from './runbox.ts';

const TOKEN_FILE = 'token';
const JOIN_FILE = 'join.json';
const ID_FILE = 'id';
const PENDING_JOIN_TTL_MS = 24 * 60 * 60 * 1000;

// What this machine's client keeps under its data directory. The identity is made once and
// kept: it is not the hostname and not the operating system's machine id, which cloned
// images share (nodes.md §7). It lives under the directory this machine is known by, so that
// two machines sharing one data directory never read each other's identity or evidence.
export interface NodeIdentity {
  id: string;
  dir: string;
  dataDir: string;
}

// The identity this machine already keeps under a data directory, read and not made: for
// whoever asks about the client (an upgrade, an uninstall) without being one.
export function existingIdentity(dataDir: string): NodeIdentity | undefined {
  const nodes = machineScope(dataDir);
  let names: string[];
  try {
    names = readdirSync(nodes);
  } catch {
    return undefined;
  }
  // The identity is the directory: one directory per machine identity, and a name in it.
  const id = names.find((name) => /^[0-9a-f]{32}$/.test(name) && existsSync(join(nodes, name, ID_FILE)));
  return id === undefined ? undefined : { id, dir: join(nodes, id), dataDir };
}

export function identityOf(dataDir: string): NodeIdentity {
  const held = existingIdentity(dataDir);
  if (held !== undefined) return held;
  const nodes = machineScope(dataDir);
  const id = randomBytes(16).toString('hex');
  const dir = join(nodes, id);
  prepareOwnerOnlyDirectory(dir);
  writeOwnerOnly(join(dir, ID_FILE), `${id}\n`);
  return { id, dir, dataDir };
}

export const readToken = (identity: NodeIdentity): string | undefined => {
  try {
    const token = readFileSync(join(identity.dir, TOKEN_FILE), 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
};

export function writeToken(identity: NodeIdentity, token: string): void {
  writeOwnerOnly(join(identity.dir, TOKEN_FILE), `${token}\n`);
}

export const clearToken = (identity: NodeIdentity): void => rmSync(join(identity.dir, TOKEN_FILE), { force: true });

// A join the owner has not answered yet, with the secret only this machine holds. Kept so
// that a client restarted while waiting claims the same registration instead of asking for
// a second one (nodes.md §9, "兑换要能重试认领"). The address is part of it: a secret the
// host of one address gave out means nothing at another.
export function readPendingJoin(identity: NodeIdentity): { secret: string; code: string; origin: string } | undefined {
  try {
    const held = JSON.parse(readFileSync(join(identity.dir, JOIN_FILE), 'utf8')) as { secret?: unknown; code?: unknown; origin?: unknown; at?: unknown };
    if (typeof held.secret !== 'string' || typeof held.at !== 'number') return undefined;
    if (Date.now() - held.at > PENDING_JOIN_TTL_MS) return undefined;
    return {
      secret: held.secret,
      code: typeof held.code === 'string' ? held.code : '',
      origin: typeof held.origin === 'string' ? held.origin : '',
    };
  } catch {
    return undefined;
  }
}

export function writePendingJoin(identity: NodeIdentity, pending: { secret: string; code: string; origin: string }): void {
  writeOwnerOnly(join(identity.dir, JOIN_FILE), `${JSON.stringify({ ...pending, at: Date.now() })}\n`);
}

export const clearPendingJoin = (identity: NodeIdentity): void => rmSync(join(identity.dir, JOIN_FILE), { force: true });

// `tycho node leave`: this machine stops taking work. The mark is local because the running
// client is another process in another terminal — the host cannot reach it — and because
// leaving is this machine's own act: the machine on the host stays until the owner deletes it
// (nodes.md §9). A later join clears it.
const LEFT_FILE = 'left';
export const leaveRequested = (identity: NodeIdentity): boolean => existsSync(join(identity.dir, LEFT_FILE));
export const requestLeave = (identity: NodeIdentity): void => writeFileSync(join(identity.dir, LEFT_FILE), `${new Date().toISOString()}\n`);
export const clearLeave = (identity: NodeIdentity): void => rmSync(join(identity.dir, LEFT_FILE), { force: true });

// `tycho node service stop`: the client running under this identity is asked to leave its
// loop, by the pid it holds the lock with. Asked of the client itself and never of its
// service manager, because a manager's stop ends everything the client started — systemd's
// cgroup, a scheduled task's job — and the rounds running under their own watch processes
// are exactly what must go on (nodes.md §4.2). The mark names the pid so that one left
// behind by a client that died before reading it is not an order for the next client.
// Unlike a leave, the machine stays joined: the next start takes work again.
const STOP_FILE = 'stop';
export const requestClientStop = (identity: NodeIdentity, pid: number): void => writeFileSync(join(identity.dir, STOP_FILE), `${pid}\n`);
export function clientStopRequestedFor(identity: NodeIdentity, pid: number): boolean {
  try {
    return Number(readFileSync(join(identity.dir, STOP_FILE), 'utf8').trim()) === pid;
  } catch {
    return false;
  }
}
export const clearClientStop = (identity: NodeIdentity): void => rmSync(join(identity.dir, STOP_FILE), { force: true });

export function factsOf(identity: NodeIdentity, name?: string): NodeFacts {
  const release = `${process.platform} ${process.version}`;
  return {
    node_id: identity.id,
    name: name ?? hostname() ?? 'machine',
    platform: release,
    hostname: hostname() ?? '',
  };
}
