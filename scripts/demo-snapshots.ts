import { USAGE_TASK_PAGE_SIZE, type UsageTaskPage } from '../shared/usage.ts';
import assert from 'node:assert/strict';
import { localizeDemoLabels } from './demo-labels.ts';
import { DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { cost } from '../node/output-files.ts';
import { spaceProblems } from '../service/node-space.ts';
import type { OutputCapacity } from '../shared/node-output.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import type { ProjectKnowledgeAccess } from '../shared/collaboration.ts';

function demoOutput(id: string, at: number) {
  const mib = 1024 ** 2;
  const { raw_bytes, result_bytes, store_bytes } = DEFAULT_OUTPUT_POLICY;
  const per_run = cost(raw_bytes, result_bytes);
  const free_bytes = (id === 'macbook-pro' ? 28 : 752) * mib;
  const external_bytes = 16 * mib;
  const capacity: OutputCapacity = {
    limit_bytes: store_bytes, free_bytes, external_bytes, used_bytes: 178 * mib,
    reserved_bytes: store_bytes - external_bytes - free_bytes, available_runs: Math.floor(free_bytes / per_run),
    space: { at, per_run, volumes: [{ roles: ['data', 'output', 'tasks'], reserved: 16 * mib,
      available: id === 'linux-gpu-01' ? 68 * mib : 28 * 1024 * mib, inodes: 38697 }] },
  };
  return { capacity, problems: spaceProblems(true, capacity, at), unknown_sources: 0 };
}

export async function completeDemoSnapshots(seedMap: Record<string, unknown>, apiGet: (path: string, required: boolean) => Promise<unknown>,
  projects: string[], requestId: string, vaultId: string, version: string, lang: 'en' | 'zh') {
  async function snapshot(path: string) {
    if (!(path in seedMap)) seedMap[path] = await apiGet(path, true);
    return seedMap[path];
  }

  // Keep the offline list and its compact projection on the same set of threads.
  const summary = await snapshot('/api/tasks?top=1&view=summary');
  for (const key of ['tasks', 'children'] as const) {
    const ids = (page: unknown) => (page as Record<typeof key, { id: string }[]>)[key].map(row => row.id);
    assert.deepEqual(ids(summary), ids(seedMap['/api/tasks?top=1']), 'Demo thread mismatch: ' + key);
  }
  await snapshot('/api/tasks/ended?limit=50');
  for (const project of projects) {
    await snapshot(`/api/config-proposals?project_id=${project}`);
    await snapshot(`/api/action-cards?project_id=${project}`);
    const prefix = `/api/projects/${project}`;
    const schedule = seedMap[prefix + '/triggers'] as { recent?: { id: string }[] } | undefined;
    for (const fire of schedule?.recent ?? []) await snapshot(prefix + '/wiki-runs/' + fire.id);
    await snapshot(`${prefix}/leads?include_retired=1`);
    const { leads } = seedMap[`${prefix}/leads`] as { leads: { id: string }[] };
    for (const lead of [null, 'root', ...leads.map(({ id }) => id)]) {
      const scope = lead ? `&lead=${encodeURIComponent(lead)}` : '';
      await snapshot(`/api/tasks/ended?limit=50&project=${project}${scope}`);
    }
    for (const lead of [null, ...leads.map(({ id }) => id)]) {
      const scope = lead ? `&lead=${encodeURIComponent(lead)}` : '';
      const metaPath = `${prefix}/conversation?meta_only=1`;
      const meta = await snapshot(metaPath + scope) as { segments: { id: string }[] };
      await snapshot(`/api/messages?project=${project}${scope}&limit=50`);
      for (const segment of meta.segments) {
        const id = encodeURIComponent(segment.id);
        await snapshot(`${metaPath}&segment=${id}${scope}`);
        await snapshot(`/api/action-cards?project_id=${project}&segment_id=${id}`);
        await snapshot(`/api/messages?segment=${id}&limit=50`);
      }
    }
    for (const kind of [null, 'report', 'ephemeral']) {
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams();
        if (kind) params.set('kind', kind);
        if (cursor) params.set('cursor', cursor);
        params.set('limit', '50');
        const page = await snapshot(`${prefix}/file-catalog?${params}`) as { next_cursor: string | null };
        cursor = page.next_cursor;
      } while (cursor);
    }
  }
  await snapshot(`/api/messages/${requestId}/changes`);
  await snapshot(`/api/messages/${requestId}/trajectory`);
  await snapshot(`/api/messages/${requestId}/process`);

  // Any page the console can open — resident or on demand — is opened at the commit granted to
  // that project, which can differ from today's page.
  for (const projectId of projects) {
    const access = seedMap[`/api/projects/${projectId}/collaboration`] as ProjectKnowledgeAccess;
    for (const vault of access.wiki_vaults) {
      for (const page of [...vault.resident, ...vault.on_demand_pages, ...(vault.deprecated_pages ?? [])]) {
        const prefix = `/api/wiki/vaults/${encodeURIComponent(vault.id)}/page?page_id=`;
        const commit = vault.effective_commit ? '&commit=' + encodeURIComponent(vault.effective_commit) : '';
        const suffix = commit + '&project_id=' + encodeURIComponent(projectId);
        const path = prefix + encodeURIComponent(page.page_id);
        if (!(path + commit in seedMap)) seedMap[path + commit] = await apiGet(path + commit, true);
        const scoped = await apiGet(path + suffix, true);
        seedMap[path + suffix] = seedMap[prefix + encodeURIComponent(page.path) + suffix] = scoped;
      }
    }
    const preview = `/api/projects/${projectId}/context-preview?`;
    const record = async (query: string) => (seedMap[preview + query] = await apiGet(preview + query, true));
    await record('role=router');
    for (const lead of access.lead_wiki_prefixes.filter(lead => lead.state === 'active')) {
      await record('role=lead&lead_id=' + encodeURIComponent(lead.id));
    }
    for (const machine of [undefined, ...access.machines]) {
      const basis = 'role=worker' + (machine ? '&machine_id=' + encodeURIComponent(machine.id) : '');
      const worker = await record(basis) as { perspective: { available_executors: { id: string }[] } };
      for (const { id } of worker.perspective.available_executors) await record(basis + '&executor=' + id);
    }
  }

  // Every vault offered by the switcher needs a readable offline index and page bodies.
  const wikiIndex = seedMap['/api/wiki'] as { vaults?: Record<string, unknown>[] } | undefined;
  if (wikiIndex?.vaults) {
    for (const v of wikiIndex.vaults) {
      const base = '/api/wiki/vaults/' + encodeURIComponent(String(v.id));
      await snapshot(base + '/tree');
      await snapshot(base + '/runs');
      const index = await snapshot(base + '/pages') as { pages: { page_id: string }[] };
      for (const page of index.pages) await snapshot(base + '/page?page_id=' + encodeURIComponent(page.page_id));
      if (v.id === vaultId) {
        v.remote_url = 'https://github.com/acme/eng-wiki.git';
        v.repo_path = '~/.tycho/host/wikis/acme-domain-wiki';
      }
    }
  }

  // Minimal environment-only polish: fakeRemote does not hold real node WebSockets or public VPS reverse-proxy,
  // so we mark the 3 seeded machines online and inbound reach ready while keeping 100% of real ledger rows intact.
  const now = new Date().toISOString();
  const machPage = seedMap['/api/machines'] as { machines?: Record<string, unknown>[] } | undefined;
  if (machPage?.machines) {
    machPage.machines = machPage.machines.map((m) => {
      const id = String(m.id);
      const node = (m.node as Record<string, unknown> | null) ?? {};
      return {
        ...m,
        online: true,
        node: {
          ...node,
          connected: true,
          last_seen_at: now,
          protocol: NODE_PROTOCOL,
          bounded_output: 1,
          output: demoOutput(id, Date.parse(now)),
          release: { version: version, at: now, upgrade: null },
          auto_update: true,
          capabilities: { lead_turns: true, independent_review: true, github_https_fetch: true },
          service: { manager: id === 'linux-gpu-01' ? 'systemd' : id === 'macbook-pro' ? 'launchd' : 'windows-task', state: 'running' },
        },
      };
    });
  }

  const inbPage = seedMap['/api/inbound'] as Record<string, unknown> | undefined;
  if (inbPage) {
    inbPage.reach = { reach: 'ready', reach_text: lang === 'en' ? 'Ready · public HTTPS available' : '已就绪 · 公网 HTTPS 入口可用', public_url: 'https://tycho.example.com' };
  }

  if (lang === 'en') localizeDemoLabels(seedMap);
  const statePage = seedMap['/api/state'] as Record<string, unknown> | undefined;
  if (statePage) {
    statePage.version = version;
    statePage.demo = true;
    const router = (statePage.router as Record<string, unknown> | undefined) ?? {};
    statePage.router = { ...router, alive: true };
  }

}

export async function captureConsoleIndexes(seedMap: Record<string, unknown>, apiGet: (path: string, required: boolean) => Promise<unknown>,
  [p1, p2, p3]: [string, string, string], vaultId: string, from30d: string, toNow: string, logins: string[]) {
  const paths: [string, boolean][] = [
    ['/api/state', true],
    ['/api/summary', true],
    ['/api/locales', true],
    ['/api/overview', true],
    ['/api/doctor', true],
    ['/api/tasks?top=1', true],
    ['/api/tasks/ended?limit=20&offset=0', false],
    [`/api/tasks/ended?limit=20&offset=0&project=${p1}`, false],
    [`/api/tasks/ended?limit=20&offset=0&project=${p2}`, false],
    ['/api/approvals', true],
    ['/api/inbox/history', true],
    ['/api/projects', true],
    ['/api/projects?view=sidebar', true],
    ['/api/messages?limit=1', true],
    ['/api/project-directory', false],
    ['/api/accounts', true],
    ['/api/machines', true],
    ['/api/pools', true],
    ['/api/pools/gpu-elastic/compute?include_park_eligibility=1', true],
    ['/api/node/joins', false],
    ['/api/config-proposals', false],
    ['/api/action-cards', true],
    ['/api/executors/updates', true],
    ['/api/wiki', true],
    [`/api/wiki/vaults/${encodeURIComponent(vaultId)}/lint`, true],
    [`/api/wiki/vaults/${encodeURIComponent(vaultId)}/commits?limit=50`, true],
    ['/api/skills', true],
    ['/api/skill-sources', false],
    ['/api/inbound', true],
    ['/api/im/groups', false],
    ['/api/settings', true],
    ['/api/quota', false],
    [`/api/usage/competence?from=${encodeURIComponent(from30d)}&to=${encodeURIComponent(toNow)}`, false],
    ['/api/console-sessions', false],
    ['/api/auth/passphrase', false],
    ['/api/github', false],
    ['/api/weixin', false],
    ['/api/replay/cases', false],
    ['/api/messages/unassigned', false],
    [`/api/projects/${p1}/leads`, true],
    [`/api/projects/${p2}/leads`, true],
    [`/api/projects/${p3}/leads`, true],
    [`/api/projects/${p1}/file-catalog`, false],
    [`/api/projects/${p2}/file-catalog`, false],
    [`/api/projects/${p3}/file-catalog`, false],
    [`/api/projects/${p1}/composer-references`, true],
    [`/api/projects/${p2}/composer-references`, true],
    [`/api/projects/${p3}/composer-references`, true],
    [`/api/projects/${p1}/conversation`, true],
    [`/api/projects/${p2}/conversation`, false],
    [`/api/projects/${p3}/conversation`, true],
    [`/api/projects/${p1}/collaboration`, true],
    [`/api/projects/${p2}/collaboration`, true],
    [`/api/projects/${p3}/collaboration`, true],
    [`/api/projects/${p1}/triggers`, false],
    [`/api/projects/${p2}/triggers`, false],
    [`/api/projects/${p3}/triggers`, false],
    [`/api/projects/${p1}/files`, false],
    [`/api/projects/${p2}/files`, false],
    [`/api/projects/${p3}/files`, false],
    [`/api/projects/${p1}/groups`, false],
    [`/api/projects/${p2}/groups`, false],
    [`/api/projects/${p3}/groups`, false],
    [`/api/projects/${p1}/history-evidence?limit=20`, false],
    [`/api/projects/${p2}/history-evidence?limit=20`, false],
    [`/api/messages?project=${p1}&limit=50`, true],
    [`/api/messages?project=${p2}&limit=50`, false],
    [`/api/messages?project=${p3}&limit=50`, true],
    [`/api/messages?limit=50`, true],
  ];
  for (const [p, req] of paths) {
    const val = await apiGet(p, req);
    if (val !== null) seedMap[p] = val;
  }

  const fleet = seedMap['/api/executors/updates'] as { active_by_key: Record<string, unknown>; jobs: unknown[] };
  const waiting = { machine_id: 'linux-gpu-01', executor: 'codex', state: 'waiting_idle', wait_reason: 'occupied', blocker: 'claude' };
  fleet.active_by_key['linux-gpu-01/codex'] = waiting;
  fleet.jobs.unshift(waiting);

  // Freeze complete pages from the same ledger as the overview. No query fallback across scopes.
  for (const days of [7, 30, 90]) {
    for (const project of ['', p1, p2, p3]) for (const login of ['', ...logins]) {
      const from = new Date(Date.parse(toNow) - days * 86400_000).toISOString();
      const params = new URLSearchParams({ from, to: toNow, tz: '0' });
      if (project) params.set('project', project);
      if (login) params.set('login', login);
      const report = await apiGet('/api/usage?' + params, true);
      const pages: UsageTaskPage[] = [];
      const path = '/api/usage/tasks?' + params;
      const first = await apiGet(path + '&page=1', true) as UsageTaskPage;
      pages.push(first);
      for (let page = 2; page <= Math.ceil(first.total / USAGE_TASK_PAGE_SIZE); page++) {
        const next = await apiGet(path + '&page=' + page + '&version=' + first.version, true) as UsageTaskPage;
        assert.equal(next.page, page);
        assert.equal(next.version, first.version);
        pages.push(next);
      }
      seedMap['usage:' + JSON.stringify([days, project, login])] = { report, pages };
    }
  }
  const compKey = `/api/usage/competence?from=${encodeURIComponent(from30d)}&to=${encodeURIComponent(toNow)}`;
  if (seedMap[compKey]) seedMap['/api/usage/competence'] = seedMap[compKey];
  if (seedMap['/api/tasks/ended?limit=20&offset=0']) {
    seedMap['/api/tasks/ended'] = seedMap['/api/tasks/ended?limit=20&offset=0'];
  }

}
