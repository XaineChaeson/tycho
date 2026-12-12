// Count the same tracked source families at each revision. Never walk build or dependency trees.
import { execFileSync } from 'node:child_process';

function measure(ref) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 << 20 });
  const commit = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  const sizes = {};
  const files = git('ls-tree', '-rlz', commit).split('\0').filter(Boolean);
  const sources = [];
  for (const entry of files) {
    const [info, file] = entry.split('\t');
    const [, type, oid, length] = info.split(/ +/);
    if (type !== 'blob') continue;
    if (file.startsWith('tests/fixtures/')) {
      sizes.fixtureBytes = (sizes.fixtureBytes ?? 0) + Number(length);
      continue;
    }
    if (!/\.(?:[cm]?[jt]sx?|css)$/.test(file)) continue;
    const group = /^(?:tests|console\/(?:e2e|src\/test))\/|\/__tests__\/|\.(?:test|spec)\./.test(file) ? 'tests'
      : /^console\/src\//.test(file) ? 'console'
      : /^(?:service|runner|adapters|node|channels|cli|shared)\//.test(file) ? 'hostAndShared'
      : 'other';
    sources.push({ oid, group });
  }
  const data = execFileSync('git', ['cat-file', '--batch'], {
    input: sources.map(({ oid }) => oid + '\n').join(''), maxBuffer: 128 << 20,
  });
  let cursor = 0;
  for (const { oid, group } of sources) {
    const end = data.indexOf(10, cursor);
    const [id, kind, size] = data.toString('ascii', cursor, end).split(' ');
    if (id !== oid || kind !== 'blob') throw Error('Unexpected Git object ' + oid);
    cursor = end + 1;
    const text = data.toString('utf8', cursor, cursor + Number(size));
    cursor += Number(size) + 1;
    const bucket = sizes[group] ??= { files: 0, bytes: 0, nonblank: 0 };
    bucket.files++;
    bucket.bytes += Number(size);
    bucket.nonblank += text.split('\n').filter(line => line.trim()).length;
  }
  return { commit, ...sizes };
}

console.log(JSON.stringify(process.argv.slice(2).map(measure), null, 2));
