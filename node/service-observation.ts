// The poll loop never waits for the service manager. A fixed CLI child owns the
// synchronous OS queries, with one in flight and a bounded result; no host request
// can supply its executable, arguments, environment or service name.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { observationProblem, serviceManagerReport, type ServiceManagerReport } from '../shared/service-manager.ts';

type Role = 'host' | 'node';

function readServiceReport(appRoot: string, role: Role, signal?: AbortSignal): Promise<unknown> {
  const args = [join(appRoot, 'cli', 'main.ts'), ...(role === 'node' ? ['node'] : []), 'service', 'status', '--json'];
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, {
      timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024, windowsHide: true, encoding: 'utf8', signal,
    }, (error, stdout) => {
      if (error) reject(error);
      else { try { resolve(JSON.parse(stdout)); } catch (problem) { reject(problem); } }
    });
  });
}

export async function observeWorkerHost(appRoot: string, read = (role: Role) => readServiceReport(appRoot, role)) {
  async function observe(role: Role) {
    try {
      const value = await read(role);
      const service = serviceManagerReport(value)?.services.find(s => s.role === role);
      if (service?.problem?.kind === 'permission_error') return 'permission_limited';
      if (!service || service.problem) return 'unknown';
      if (service.installed === false) return 'not_installed';
      if (service.running === true) return 'running';
      if (service.installed === true && service.running === false) {
        const raw = (value as ServiceManagerReport & { services: { role: Role; failed?: true }[] }).services;
        return raw.some(s => s.role === role && 'failed' in s && s.failed === true) ? 'service_failed' : 'inactive';
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EACCES') return 'permission_limited';
    }
    return 'unknown';
  }
  const [host, node] = await Promise.all([observe('host'), observe('node')]);
  return { observed_at: new Date().toISOString(), host, node };
}

export function createServiceObserver(appRoot: string, options: {
  read?: () => Promise<unknown>;
  now?: () => number;
} = {}) {
  const now = options.now ?? Date.now;
  let held: ServiceManagerReport | undefined;
  let checking: Promise<void> | undefined;
  let next = 0;
  let closed = false;
  const controller = new AbortController();
  const read = options.read ?? (() => readServiceReport(appRoot, 'node', controller.signal));
  return {
    report(): ServiceManagerReport | undefined {
      if (!closed && !checking && now() >= next) {
        next = now() + 60_000;
        checking = Promise.resolve().then(read).then(value => { held = serviceManagerReport(value); })
          .catch(error => { held = { observed_at: new Date(now()).toISOString(), services: [
            { role: 'node', manager: 'unsupported', entry: null, installed: null, enabled: null, running: null, main_pid: null, problem: observationProblem(error) },
          ] }; }).finally(() => { checking = undefined; });
      }
      return held;
    },
    close() { closed = true; controller.abort(); },
  };
}
