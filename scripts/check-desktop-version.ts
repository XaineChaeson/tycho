// Keep the release gate in step with parse_semver and is_newer_version in updater.rs.
function versionParts(raw: string): bigint[] | undefined {
  const version = raw.trim().replace(/^(?:app-v|v)/, '');
  if (version.length > 64 || version.includes('..') || /[^0-9A-Za-z.+-]/.test(version)) return;
  const [core] = version.split(/[-+]/, 1);
  if (!/^\d+\.\d+\.\d+$/.test(core)) return;
  const parts = core.split('.').map(BigInt);
  if (parts.some(part => part > 0xffff_ffff_ffff_ffffn)) return;
  return parts;
}

export function isNewerDesktopVersion(candidate: string, published: string): boolean {
  const next = versionParts(candidate);
  const previous = versionParts(published);
  if (!next || !previous) return false;
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== previous[i]) return next[i] > previous[i];
  }
  return false;
}

if (import.meta.main) {
  const [candidate, published] = process.argv.slice(2);
  if (!isNewerDesktopVersion(candidate, published)) {
    console.error(`::error::desktop/ changed. Shell version ${candidate} must be strictly newer than published version ${published}.`);
    process.exitCode = 1;
  }
}
