// How a version of tycho is said to the owner. A release is a program loaded from where an
// installer put it (<prefix>/versions/<version>) or a console page the packer built; any
// other copy runs from a checkout or from files put somewhere by hand, and says so. The
// number alone does not tell: a checkout may carry any version.
import { t } from './i18n.ts';

export const versionText = (version: string, released: boolean): string => (released ? version : t('sh.version.dev', { version }));

// How scripts/pack.ts hands the release's version to the console build.
export const RELEASE_VERSION_ENV = 'TYCHO_RELEASE_VERSION';

// The first `x.y.z`, with its pre-release part, in a CLI's version line: `0.2.2-rc.1`,
// `codex-cli 0.163.0`, `2.1.312 (Claude Code)`.
const VERSION = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

export function versionOf(line: string): string | undefined {
  return VERSION.exec(line)?.[0];
}

// Semantic-version order: the numbers, then a pre-release below its release, its parts
// compared as numbers where both are numbers.
export function compareVersions(a: string, b: string): number {
  const [, ...left] = VERSION.exec(a) ?? [];
  const [, ...right] = VERSION.exec(b) ?? [];
  for (let at = 0; at < 3; at += 1) {
    const diff = Number(left[at] ?? 0) - Number(right[at] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  const [preA, preB] = [left[3], right[3]];
  if (preA === undefined || preB === undefined) return preA === preB ? 0 : preA === undefined ? 1 : -1;
  const partsA = preA.split('.');
  const partsB = preB.split('.');
  for (let at = 0; at < Math.max(partsA.length, partsB.length); at += 1) {
    const [x, y] = [partsA[at], partsB[at]];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y);
    const diff = numeric ? Number(x) - Number(y) : x < y ? -1 : x > y ? 1 : 0;
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}
