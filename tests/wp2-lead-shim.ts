// Keep the command lookup tests inside their fixture on both Windows and POSIX.
import { nodeTestPath } from './guard.ts';
import { chmodSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, relative } from 'node:path';

export function leadTestEnv(dir: string) {
  const path = [dir, dirname(process.execPath), nodeTestPath()].join(delimiter);
  return { ...process.env, PATH: path, ...(process.platform === 'win32' ? { Path: path, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) };
}

// The npm cmd-shim signature node/launch.ts recognizes, so a lead turn finds this `claude` on PATH.
// The stand-in beside it is named as it is written, so the shim never carries a second copy.
export function writeShim(dir: string, name: string, script: string): void {
  if (process.platform === 'win32') {
    writeFileSync(join(dir, `${name}.cmd`), [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      ')',
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relative(dir, script)}" %*`,
      '',
    ].join('\r\n'));
  } else {
    const sh = join(dir, name);
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    chmodSync(sh, 0o755);
  }
}
