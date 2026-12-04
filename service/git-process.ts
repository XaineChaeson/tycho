import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { selectProcesses } from '../node/hostprocess.ts';

const exec = promisify(execFile);

export async function runGitProcess(args: readonly string[], options: {
  cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal; maxBuffer?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const { timeout, signal, ...rest } = options;
  const deadline = timeout ? AbortSignal.timeout(timeout) : undefined;
  const stop = signal && deadline ? AbortSignal.any([signal, deadline]) : signal ?? deadline;
  stop?.throwIfAborted();
  const result = exec('git', args, { ...rest, encoding: 'utf8', windowsHide: true });
  const child = result.child;
  // Match the noninteractive stdin of the synchronous Git commands.
  child.stdin?.end();
  let ending: Promise<void> | undefined;
  function endCommand(): void {
    // A transport can hold the pipes beyond Git's exit. Preserve execFile's timeout behavior.
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.kill();
  }
  function end(): void {
    // Git for Windows starts a wrapper. Killing only that PID leaves its clone and transport running.
    if (process.platform === 'win32' && child.pid && child.exitCode === null && child.signalCode === null) {
      ending = selectProcesses().endTree(child.pid, 'KILL').finally(endCommand);
    } else {
      endCommand();
    }
  }
  stop?.addEventListener('abort', end, { once: true });
  try {
    return await result;
  } finally {
    stop?.removeEventListener('abort', end);
    await ending;
    stop?.throwIfAborted();
  }
}
