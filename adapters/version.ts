import type { MinVersion } from './types.ts';
import { compareVersions, versionOf } from '../shared/version.ts';

export { compareVersions, versionOf };

// Why the version a machine's command printed cannot run this program's commands, or nothing
// when it can — or when no version can be read out of the line: that decides nothing, and the
// read-only probe still asks the command itself.
export function tooOld(min: MinVersion, line: string): string | undefined {
  const version = versionOf(line);
  if (version === undefined || compareVersions(version, min.version) >= 0) return undefined;
  return `这一版用不了：${min.lacks}，升到 ${min.version} 以上`;
}
