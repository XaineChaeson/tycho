// A shell (and the tools that live beside it) for the tests that run a generated shell script or a
// script git would run: the one on PATH, or the one git ships — Git for Windows keeps `sh` and the
// usual coreutils off PATH, in its own `usr/bin`.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

let shell: string | null | undefined;

export function posixShell(): string | null {
  if (shell !== undefined) return shell;
  for (const candidate of ['sh', 'bash']) {
    const said = spawnSync(candidate, ['-c', 'true'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    if (said.status === 0) return (shell = candidate);
  }
  const found = gitTool('sh');
  return (shell = found);
}

let bash: string | null | undefined;

// A bash for the scripts this program writes: the bridged Worker's runner is a bash script (its
// launch script starts it with `bash`, and it uses bash's own expansions), so running it with a
// `sh` that is not bash — dash on Linux — is a different program asking a different question.
export function posixBash(): string | null {
  if (bash !== undefined) return bash;
  for (const candidate of ['bash', 'sh']) {
    const said = spawnSync(candidate, ['-c', '[[ -n "${BASH_VERSION}" ]]'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    if (said.status === 0) return (bash = candidate);
  }
  return (bash = gitTool('bash'));
}

// A tool of git's own installation (sh, openssl, base64 and the rest of its coreutils), found from
// where git keeps its programs: null when this machine's git does not ship one.
export function gitTool(name: string): string | null {
  const execPath = spawnSync('git', ['--exec-path'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  const base = (execPath.stdout ?? '').trim();
  if (base === '') return null;
  for (const rel of [
    ['..', '..', 'usr', 'bin', `${name}.exe`],
    ['..', '..', '..', 'usr', 'bin', `${name}.exe`],
    ['..', '..', 'usr', 'bin', name],
    ['..', '..', '..', 'usr', 'bin', name],
    ['..', '..', 'bin', `${name}.exe`],
    ['..', '..', 'bin', name],
  ]) {
    const candidate = join(base, ...rel);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
