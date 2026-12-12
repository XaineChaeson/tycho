import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { TaskRow } from './ledger.ts';

// One drain owns placement across starts, event wakes and explicit ticks.
export function createDispatchLoop(options: {
  drain: (first: boolean, maintain: boolean, resumeOnly: boolean) => Promise<void>;
  delay: () => number;
  onError: (error: unknown) => void;
}) {
  let started = false;
  let stopped = false;
  let generation = 0;
  let maintenancePending = false;
  let fullScan = false;
  let inFlight: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  function request(maintain: boolean, resume = false): Promise<void> {
    if (stopped) return inFlight ?? Promise.resolve();
    generation += 1;
    fullScan ||= !resume;
    maintenancePending ||= maintain;
    clearTimeout(timer);
    timer = undefined;
    if (inFlight) return inFlight;
    inFlight = Promise.resolve().then(async () => {
      try {
        let first = true;
        let seen: number;
        do {
          seen = generation;
          const maintenance = maintenancePending;
          maintenancePending = false;
          const resumeOnly = !fullScan;
          fullScan = false;
          await options.drain(first, maintenance, resumeOnly);
          first = false;
        } while (!stopped && seen !== generation);
      } finally {
        inFlight = undefined;
        if (started && !stopped) timer = setTimeout(() => { void request(true); }, options.delay());
      }
    });
    void inFlight.catch(options.onError);
    return inFlight;
  }

  return {
    tick: () => request(true),
    resume() {
      if (started || inFlight) void request(false, true);
    },
    wake(_reason: string): void {
      if (started || inFlight) void request(false);
    },
    start(): void {
      if (started || stopped) return;
      started = true;
      void request(true);
    },
    async stop(): Promise<void> {
      stopped = true;
      clearTimeout(timer);
      await inFlight?.catch(() => {});
    },
  };
}

// A scan owns selection, but not the lifetime of the remote calls. A wake can therefore
// scan newly queued work even when every previously selected task is still awaiting I/O.
export function createDispatchQueue(options: {
  sending(): boolean;
  dispatchOne(task: TaskRow): Promise<string>;
  pinnedMachine(task: TaskRow): string | undefined;
  onError(error: unknown): void;
  wake(): void;
}) {
  const lastProject = new Map<number, string | null>();
  let launchesSinceOldest = 0;
  const pending = new Map<string, Promise<void>>();
  const waiters = new Map<string, Set<string>>();
  const ready = new Set<string>();

  function defer(holder: string, id: string) {
    const ids = waiters.get(holder) ?? new Set<string>();
    ids.add(id);
    waiters.set(holder, ids);
  }
  const machines = new Map<string, string>();
  let slot: PromiseWithResolvers<void> | undefined;

  function fairQueue(queue: TaskRow[]): TaskRow[] {
    const priorities = new Map<number, Map<string | null, TaskRow[]>>();
    for (const task of queue) {
      const projects = priorities.get(task.priority) ?? new Map<string | null, TaskRow[]>();
      priorities.set(task.priority, projects);
      const pending = projects.get(task.project_id) ?? [];
      projects.set(task.project_id, pending);
      pending.push(task);
    }
    const ordered: TaskRow[] = [];
    for (const [priority, projects] of priorities) {
      const groups = [...projects.entries()];
      const previous = groups.findIndex(([projectId]) => lastProject.get(priority) === projectId);
      let ring = [...groups.slice(previous + 1), ...groups.slice(0, previous + 1)].map(([, tasks]) => tasks);
      for (let index = 0; ring.length > 0; index += 1) {
        ring = ring.filter((tasks) => {
          const task = tasks[index];
          if (task) ordered.push(task);
          return index + 1 < tasks.length;
        });
      }
    }
    return ordered;
  }

  async function scan(tasks: TaskRow[], resumeOnly = false): Promise<void> {
    // A completion releases only its waiters. Retrying the blocked holder here
    // would starve its followers and turn a slow refusal into a busy loop.
    const queue = resumeOnly ? tasks.filter(task => ready.has(task.id)) : tasks;
    ready.clear();
    const fair = fairQueue(queue);
    const oldest = [...queue].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const scanned = new Set<string>();
    let nextFair = 0;
    let nextOldest = 0;
    while (scanned.size < queue.length && options.sending()) {
      if (pending.size >= 4) {
        slot = Promise.withResolvers<void>();
        await slot.promise;
        continue;
      }
      const reserve = launchesSinceOldest >= 7;
      let task: TaskRow;
      do {
        task = reserve ? oldest[nextOldest++]! : fair[nextFair++]!;
      } while (scanned.has(task.id));
      scanned.add(task.id);
      if (pending.has(task.id)) {
        defer(task.id, task.id);
        continue;
      }
      // A backlog pinned to one slow target must not occupy every preparation slot.
      const machine = options.pinnedMachine(task);
      const holder = machine && machines.get(machine);
      if (holder) {
        defer(holder, task.id);
        continue;
      }
      if (machine) machines.set(machine, task.id);
      const job = options.dispatchOne(task).then(() => {}, options.onError).finally(() => {
        pending.delete(task.id);
        if (machine) machines.delete(machine);
        slot?.resolve();
        slot = undefined;
        const ids = waiters.get(task.id);
        if (ids) {
          waiters.delete(task.id);
          for (const id of ids) ready.add(id);
          options.wake();
        }
      });
      pending.set(task.id, job);
      // Let a ready placement commit before selecting again. Remote I/O never owns
      // the next turn, and the ledger checks the actual capacity at commit.
      await yieldTurn();
    }
  }

  return {
    scan,
    idle: () => Promise.all(pending.values()),
    admitted(task: TaskRow) {
      lastProject.set(task.priority, task.project_id);
      launchesSinceOldest = launchesSinceOldest >= 7 ? 0 : launchesSinceOldest + 1;
    },
  };
}
