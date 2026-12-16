// 防止计时数据陈旧时漏掉新测试，或汇总把缺失的组当成通过。
import assert from 'node:assert/strict';
import { globSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

export const jobs = ['server1', 'server2', 'server3', 'browser1', 'browser2', 'browser3', 'console', 'static'];
// Median seconds of slow named cases in runs 49721957844, 49716218388 and 49701988692.
// These are scheduling hints only. File size breaks ties and distributes new files.
const slow = new Map<string, number>([
  ['restart', 40], ['ephemeral', 28], ['node-http', 26],
  ['router-config', 24], ['e2e-wecom', 23], ['node-judgment-network', 23],
  ['service', 20], ['node-watch-source', 20], ['router-account', 20],
  ['router-steer-conformance', 18], ['project-routers', 18], ['cli-install', 16],
  ['cli-install-e2e', 16], ['node-release-fleet', 16], ['migrate-knowledge-to-wiki', 15],
  ['node-judgment-continuation', 15], ['cli-install-e2e-node', 14], ['node-judgment', 13],
  ['cli-release-live', 13], ['project-message', 13], ['artifact-import', 12],
  ['gateway-link', 12], ['host-isolation', 12], ['node-evidence', 12],
  ['wiki-consolidation', 12], ['wiki-foundation', 12], ['cli-commands', 12],
  ['node-service', 12], ['test-gate', 11], ['tuned-getters', 11],
  ['migration-v66', 10], ['node-clients', 10],
]);

// Keep imported case suites with their entry point. The last group owns compute-views.
const browsers = {
  browser1: [
    'wave3a-draft-sizing', 'execution-views', 'wide-workspaces',
    'quota-recovery', 'chat-image-activity', 'inbox-triage',
    'wave3b-settings', 'chat-topic-drafts', 'system-personal-assistant',
    'chat-mobile-quote', 'live-sync', 'wave3a-files-gallery',
    'wave2-contrast',
  ].map(name => name + '.spec.ts'),
  browser2: [
    'router-target', 'wave3a-mobile-memory-inbox', 'chat-history-return',
    'virtual-flow', 'schedule', 'chat-mobile-scroll',
    'wave3a-chat', 'pdf-preview-keys', 'cold-dispatch',
    'decision-reading', 'smoke', 'browser-policy',
  ].map(name => name + '.spec.ts'),
  browser3: [
    'chat-cas-conflict', 'desktop-device-origin', 'executor-repair',
    'wave-c1', 'wave2a-dispatch-geometry', 'wave2b-compute-inspector',
    'wave2c-inbox-wiki-system', 'wave2d-agent-identity-groups', 'wave2e-approval-cards',
    'wave2f-thread-cockpit', 'wave2g-lightbox-multiround-stream', 'config-parity',
  ].map(name => name + '.spec.ts'),
};
const floors = { browser1: 55, browser2: 61, browser3: 87 };

export function plan() {
  // The first file on server2 gets a private PID namespace and the original release history.
  const rotation = 'tests/backup-rotation.test.ts';
  const files = globSync('tests/*.test.ts').map(file => file.replaceAll('\\', '/')).sort();
  const groups = Array.from({ length: 3 }, () => ({ weight: 0, files: [] as string[] }));
  const weighted = files.map(file => {
    assert.match(file, /^tests\/[\w.-]+\.test\.ts$/);
    return { file, weight: 1 + statSync(file).size / 20000 + (slow.get(basename(file, '.test.ts')) ?? 0) };
  });
  for (const item of weighted.sort((a, b) => b.weight - a.weight)) {
    const dedicated = item.file === rotation;
    const target = dedicated ? groups[1] : groups.reduce((a, b) => a.weight <= b.weight ? a : b);
    if (dedicated) target.files.unshift(item.file);
    else target.files.push(item.file);
    target.weight += item.weight;
  }
  assert.deepEqual(groups.flatMap(group => group.files).sort(), files);
  const specs = Object.values(browsers).flat();
  assert.equal(new Set(specs).size, specs.length);
  for (const spec of specs) assert.ok(statSync('console/e2e/' + spec).isFile());
  const [server1, server2, server3] = groups.map(group => group.files);
  return { server1, server2, server3, ...browsers };
}

type Report = {
  suites: { file: string }[];
  stats: { expected: number; skipped: number; unexpected: number; flaky: number };
};

export function checkBrowser(report: Report, files: string[], minimum: number) {
  assert.deepEqual(report.suites.map(suite => basename(suite.file)).sort(), [...files].sort());
  const { expected, skipped, unexpected, flaky } = report.stats;
  assert.ok(expected >= minimum && skipped === 0 && unexpected === 0 && flaky === 0, JSON.stringify(report.stats));
}

export function verify(needs: Record<string, { result: string; outputs: { proof?: string } }>, checkout: string) {
  assert.deepEqual(Object.keys(needs).sort(), [...jobs].sort());
  for (const job of jobs) {
    assert.equal(needs[job].result, 'success', job + ' 未通过');
    assert.equal(needs[job].outputs.proof, job + ':' + checkout, job + ' 缺少本次检出的通过记录');
  }
}

if (import.meta.main) {
  const [action, arg] = process.argv.slice(2);
  const job = process.env.GITHUB_JOB;
  if (action === 'verify') {
    verify(JSON.parse(process.env.RESULTS!), arg);
  } else if (action === 'report') {
    assert.ok(job && Object.hasOwn(browsers, job));
    const key = job as keyof typeof browsers;
    checkBrowser(JSON.parse(readFileSync(arg, 'utf8')), browsers[key], floors[key]);
  } else if (action === 'files') {
    const groups = plan();
    assert.ok(job && Object.hasOwn(groups, job));
    const files = groups[job as keyof typeof groups];
    assert.ok(files.length);
    for (const file of files) console.log(file.startsWith('tests/') ? file : 'e2e/' + file.replaceAll('.', '\\.') + '$');
  } else {
    assert.equal(action, undefined);
    console.log(JSON.stringify(plan(), null, 2));
  }
}
