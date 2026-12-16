// Synthetic evidence for the installed CLI. No filesystem or Host access.
const G = 2 ** 30;
const copy = { device: '1', size: G, allocated: G, sha256: 'a'.repeat(64) };
console.log(JSON.stringify({
  plan: { package: G, backup: 2 * G, daily: 0, unpack: G, migration: 0, writes: G, verify: G, restore: 3 * G },
  sample: {
    at: Date.now(),
    volumes: [{ device: '1', roles: ['data', 'upgrade', 'versions'], total: 40 * G, available: 6 * G, reserved: G }],
    files: [
      { ...copy, ino: '1', kind: 'upgrade', point: '2026-12-12', version: '1.6.5', reasons: ['rollback'] },
      { ...copy, ino: '1', kind: 'migration' },
      { ...copy, ino: '2', kind: 'retry', point: '2026-12-13', version: '1.7.0', reasons: ['handoff'] },
      { ...copy, ino: '3', kind: 'retry', point: '2026-12-14', version: '1.7.0', sha256: 'b'.repeat(64), reasons: ['unique'] },
      { device: '1', ino: '4', kind: 'archive', size: G, allocated: G, members: [copy, copy] },
      { device: '1', ino: '5', kind: 'output', size: G, allocated: G, reasons: ['active', 'unuploaded'] },
    ],
  },
}));
