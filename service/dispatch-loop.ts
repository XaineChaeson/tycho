// One drain owns placement across starts, event wakes and explicit ticks.
export function createDispatchLoop(options: {
  drain: (first: boolean, maintain: boolean) => Promise<void>;
  delay: () => number;
  onError: (error: unknown) => void;
}) {
  let started = false;
  let stopped = false;
  let generation = 0;
  let maintenancePending = false;
  let inFlight: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  function request(maintain: boolean): Promise<void> {
    if (stopped) return inFlight ?? Promise.resolve();
    generation += 1;
    maintenancePending ||= maintain;
    clearTimeout(timer);
    timer = undefined;
    if (inFlight) return inFlight;
    inFlight = Promise.resolve().then(async () => {
      let first = true;
      let seen: number;
      do {
        seen = generation;
        const maintenance = maintenancePending;
        maintenancePending = false;
        await options.drain(first, maintenance);
        first = false;
      } while (!stopped && seen !== generation);
    }).finally(() => {
      inFlight = undefined;
      if (started && !stopped) timer = setTimeout(() => { void request(true); }, options.delay());
    });
    void inFlight.catch(options.onError);
    return inFlight;
  }

  return {
    tick: () => request(true),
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
