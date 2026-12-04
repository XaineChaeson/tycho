// Both Host Git scans check eligibility each minute. A missed tick needs no
// queue: the next scan reads the current settings and ledger again.
export function startGitSyncTimer(
  name: string, due: () => boolean, run: () => Promise<void>, log: (line: string) => void,
): () => Promise<void> {
  let active: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!due()) return;
    if (active) {
      log(`${name}上一轮仍在运行，跳过本轮`);
      return;
    }
    active = run()
      .catch(err => log(`${name}失败：${String(err)}`))
      .finally(() => { active = undefined; });
  }, 60_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
