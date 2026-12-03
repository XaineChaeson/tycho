import { homedir } from 'node:os';

export const envHome = (env?: NodeJS.ProcessEnv): string =>
  (process.platform === 'win32' ? env?.USERPROFILE : env?.HOME) || homedir();
