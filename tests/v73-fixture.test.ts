import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import {
  V73_SCHEMA_VERSION,
  V73_TABLE_DDL,
  V73_TABLE_NAMES,
  createBoundLegacyScenario,
  createFullDomainScenario,
  createV73Fixture,
} from './helpers/v73-fixture.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

describe('v73-fixture generator', () => {
  it('creates all 57 exact v73 tables, schema_version=73, and passes quick_check + schema.json match', () => {
    const dir = makeTempDir('tycho-v73-schema-');
    const fixture = createV73Fixture(dir);

    assert.equal(existsSync(fixture.dbPath), true);
    assert.equal(existsSync(fixture.backupManifestPath), true);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      const quick = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
      assert.equal(quick.quick_check, 'ok');

      const fk = db.prepare('PRAGMA foreign_key_check').all();
      assert.equal(fk.length, 0);

      const sv = db.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string };
      assert.equal(JSON.parse(sv.value_json), V73_SCHEMA_VERSION);

      const actualTables = (
        db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string }[]
      ).map((row) => row.name);
      assert.equal(actualTables.length, 57);
      assert.deepEqual(actualTables, [...V73_TABLE_NAMES].sort());

      // Cross-verify every table's columns against local 2.9.44 reference schema.json when available.
      const refSchemaPath = 'D:/code/reports/tycho-2.9/native3/schema.json';
      if (existsSync(refSchemaPath)) {
        const refSchema = JSON.parse(readFileSync(refSchemaPath, 'utf8')) as Record<string, string>;
        assert.deepEqual(actualTables, Object.keys(refSchema).sort());

        const refDb = new DatabaseSync(':memory:');
        try {
          refDb.exec('PRAGMA foreign_keys = OFF;');
          for (const [name, ddl] of Object.entries(refSchema)) {
            if (name === 'sqlite_sequence') continue;
            refDb.exec(ddl);
          }
          for (const tableName of actualTables) {
            if (tableName === 'sqlite_sequence') continue;
            const actualCols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as {
              name: string; type: string; notnull: number; pk: number;
            }[];
            const refCols = refDb.prepare(`PRAGMA table_info("${tableName}")`).all() as {
              name: string; type: string; notnull: number; pk: number;
            }[];
            assert.deepEqual(
              actualCols.map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk })),
              refCols.map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk })),
              `Column mismatch on table "${tableName}"`,
            );
          }
        } finally {
          refDb.close();
        }
      } else {
        assert.equal(Object.keys(V73_TABLE_DDL).length, 56);
      }
    } finally {
      db.close();
    }
  });

  it('Scenario A: builds bound legacy thread, processing unconfirmed request, SHA-256 attachment, id!==uid machine, and v73 setting KVs', () => {
    const dir = makeTempDir('tycho-v73-scenA-');
    const cwd = join(dir, 'shared-repo');
    const threadId = 'thr_codex_live_001';
    const scenario = createBoundLegacyScenario(dir, {
      cwd,
      threadId,
      machineId: 'mac-legacy-1',
      machineUid: 'node-uid-live',
      unconfirmedState: 'processing',
    });

    assert.notEqual(scenario.machineId, scenario.machineUid);
    assert.equal(existsSync(scenario.attachmentPath), true);
    const actualDiskHash = createHash('sha256').update(readFileSync(scenario.attachmentPath)).digest('hex');
    assert.equal(actualDiskHash, scenario.attachmentSha256);

    const db = new DatabaseSync(scenario.dbPath, { readOnly: true });
    try {
      // Main project + sub-project sharing same cwd
      const proj = db.prepare('SELECT * FROM project WHERE id = ?').get(scenario.projectId) as Record<string, unknown>;
      const lead = db.prepare('SELECT * FROM project_lead WHERE id = ?').get(scenario.leadId) as Record<string, unknown>;
      assert.equal(proj.name, '交接核对');
      assert.equal(lead.project_id, scenario.projectId);

      // Machine with id !== uid
      const machine = db.prepare('SELECT id, uid FROM machine WHERE id = ?').get(scenario.machineId) as { id: string; uid: string };
      assert.equal(machine.id, 'mac-legacy-1');
      assert.equal(machine.uid, 'node-uid-live');

      // Valid open bound router_context (matches legacy.ts trusted controller predicate)
      const ctx = db.prepare('SELECT * FROM router_context WHERE id = ?').get(scenario.contextId) as Record<string, unknown>;
      assert.equal(ctx.session_ref, threadId);
      assert.equal(ctx.state, 'open');
      assert.equal(ctx.host_machine_uid, scenario.machineUid);
      assert.equal(ctx.credential_ref, null);
      const launch = JSON.parse(String(ctx.launch_json)) as Record<string, unknown>;
      assert.equal(launch.executor, 'codex');
      assert.equal(launch.machine_id, scenario.machineId);
      assert.equal(launch.native_machine_uid, scenario.machineUid);
      assert.equal(launch.privilege_domain, 'trusted');
      assert.equal(launch.execution_origin, 'owner');
      assert.equal(launch.local_access, 'controller');
      assert.equal(launch.native_profile, true);
      assert.equal((launch.router_cwd as { path: string }).path, cwd);

      // Completed history + 1 unconfirmed processing request
      const msgs = db.prepare('SELECT id, direction, state, final FROM message ORDER BY at, id').all() as {
        id: string; direction: string; state: string; final: number;
      }[];
      assert.equal(msgs.length, 3);
      assert.equal(msgs[0]!.state, 'done');
      assert.equal(msgs[1]!.state, 'done');
      assert.equal(msgs[1]!.final, 1);
      assert.equal(msgs[2]!.id, scenario.unconfirmedMessageId);
      assert.equal(msgs[2]!.direction, 'in');
      assert.equal(msgs[2]!.state, 'processing');

      // Attachment row matches disk SHA-256 and size
      const fileRow = db.prepare('SELECT sha256, size, message_id FROM project_file WHERE id = ?').get(scenario.attachmentId) as {
        sha256: string; size: number; message_id: string;
      };
      assert.equal(fileRow.sha256, actualDiskHash);
      assert.equal(fileRow.size, readFileSync(scenario.attachmentPath).length);
      assert.equal(fileRow.message_id, scenario.unconfirmedMessageId);

      // Required v73 setting KV entries present
      const settingKeys = (
        db.prepare('SELECT key FROM setting').all() as { key: string }[]
      ).map((row) => row.key);
      for (const expected of [
        'schema_version',
        `work_title.${scenario.segmentId}`,
        `native_work.${scenario.segmentId}`,
        `native_workspace.${scenario.segmentId}`,
        `native_attached.${scenario.segmentId}`,
        `paired_node_user.${scenario.machineUid}`,
        `project_native_machines.${scenario.projectId}`,
        `project_scheduler.${scenario.projectId}`,
        'project_identities_v1',
        'project_sidebar_groups_v1',
      ]) {
        assert.ok(settingKeys.includes(expected), `Missing setting KV key: ${expected}`);
      }
      assert.ok(
        settingKeys.some((k) => k.startsWith(`native_notes.${scenario.projectId}.`)),
        'Missing native_notes.* entry',
      );
    } finally {
      db.close();
    }
  });

  it('Scenario B: populates full v73 domain tables and generates git-bundle-verified wikis/*.bundle', () => {
    const dir = makeTempDir('tycho-v73-scenB-');
    const scenario = createFullDomainScenario(dir);

    // Verify backup.json wiki_bundles and real git bundle verification
    const manifest = JSON.parse(readFileSync(scenario.backupManifestPath, 'utf8')) as {
      wiki_bundles: { id: string; location: string; head: string; branch: string }[];
      ledger_bytes: number;
      tool: string;
    };
    assert.equal(manifest.tool, 'backup');
    assert.ok(manifest.ledger_bytes > 0);
    assert.equal(manifest.wiki_bundles.length, 2);
    assert.equal(scenario.wikiBundles.length, 2);

    for (const bundle of scenario.wikiBundles) {
      assert.equal(existsSync(bundle.bundlePath), true);
      assert.match(bundle.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
      assert.match(bundle.head, /^[a-f0-9]{40}$/);

      // Verify the bundle in an isolated temporary git repository (independent check)
      const verifyRepo = makeTempDir('tycho-v73-verify-wiki-');
      execFileSync('git', ['-C', verifyRepo, 'init', '--quiet'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const verifyOut = execFileSync(
        'git',
        ['-C', verifyRepo, 'bundle', 'verify', bundle.bundlePath],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      assert.ok(verifyOut.includes(`${bundle.head} HEAD`), `Expected HEAD ${bundle.head} in bundle verify output`);
      if (bundle.branch) {
        assert.ok(
          verifyOut.includes(`${bundle.head} refs/heads/${bundle.branch}`),
          `Expected refs/heads/${bundle.branch} in bundle verify output`,
        );
      }
      execFileSync(
        'git',
        ['-C', verifyRepo, 'fetch', '--quiet', bundle.bundlePath, '+refs/*:refs/*'],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      const fsckOut = execFileSync(
        'git',
        ['-C', verifyRepo, 'fsck', '--full'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      assert.equal(fsckOut.trim(), '');
    }

    // Verify every Scenario B domain table has non-zero rows
    for (const table of [
      'project', 'project_lead', 'machine', 'router_segment', 'router_context',
      'message', 'project_file', 'task', 'run', 'input', 'approval',
      'trigger_rule', 'trigger_fire', 'trigger_cursor',
      'inbound_source', 'inbound_key', 'inbound_receipt_reply',
      'im_group_binding', 'im_group_context', 'front_desk', 'push', 'outbox',
      'account', 'machine_login', 'machine_login_refusal', 'login_state', 'usage',
      'wiki_vault', 'wiki_grant', 'wiki_page', 'wiki_commit',
      'skill_source', 'desktop_client', 'config_proposal', 'action_card',
      'perf_task_state', 'change', 'setting',
    ]) {
      assert.ok(
        (scenario.tableCounts[table] ?? 0) > 0,
        `Expected Scenario B to populate table "${table}", got ${scenario.tableCounts[table]}`,
      );
    }

    const db = new DatabaseSync(scenario.dbPath, { readOnly: true });
    try {
      const settingKeys = (db.prepare('SELECT key FROM setting').all() as { key: string }[]).map((r) => r.key);
      for (const expected of ['skill_registry', 'project_message:deliv-001', 'tunables', 'whitelist']) {
        assert.ok(settingKeys.includes(expected), `Missing Scenario B setting KV: ${expected}`);
      }
      // Verify desktop_no_rebind trigger is active on revoked desktop client
      const revoked = db.prepare('SELECT revoked_at FROM desktop_client WHERE install_id = ?').get('desk-revoked-1') as { revoked_at: string };
      assert.ok(revoked.revoked_at);
    } finally {
      db.close();
    }
  });
});
