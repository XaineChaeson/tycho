// One drain owns placement across starts, event wakes and explicit ticks.
export function createDispatchLoop(options: {
  drain: (first: boolean) => Promise<void>;
  delay: () => number;
  onError: (error: unknown) => void;
}) {
  let started = false;
  let stopped = false;
  let generation = 0;
  let inFlight: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  function tick(): Promise<void> {
    if (stopped) return inFlight ?? Promise.resolve();
    generation += 1;
    clearTimeout(timer);
    timer = undefined;
    inFlight ??= Promise.resolve().then(async () => {
      let first = true;
      let seen: number;
      do {
        seen = generation;
        await options.drain(first);
        first = false;
      } while (!stopped && seen !== generation);
    }).finally(() => {
      inFlight = undefined;
      if (started && !stopped) timer = setTimeout(() => wake('deadline'), options.delay());
    });
    return inFlight;
  }

  function wake(_reason: string): void {
    if (stopped || (!started && !inFlight)) return;
    void tick().catch(options.onError);
  }

  return {
    tick,
    wake,
    start(): void {
      if (started || stopped) return;
      started = true;
      wake('startup');
    },
    async stop(): Promise<void> {
      stopped = true;
      clearTimeout(timer);
      await inFlight?.catch(options.onError);
    },
  };
}
