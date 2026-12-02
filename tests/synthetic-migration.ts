import type { DatabaseSync } from 'node:sqlite';
import { legacyTierForRole, type RoleConfig } from '../shared/roles.ts';

// Some historical tests construct their input by removing later features from the
// current fresh schema. Remove the v59 columns and observations before the test
// removes its own feature. The v58→v59 tests use the frozen v58 schema directly.
export function stripWorkflowSchema(db: DatabaseSync): void {
  const writeRole = db.prepare('UPDATE role SET default_tier = ? WHERE id = ?');
  for (const role of db.prepare('SELECT id, default_tier FROM role WHERE default_tier_contract = 2').all() as unknown as RoleConfig[]) {
    writeRole.run(legacyTierForRole(role.id, role.default_tier)!, role.id);
  }
  db.exec(`
    DROP TRIGGER perf_task_state_insert;
    DROP TRIGGER perf_task_state_update;
    DROP TABLE perf_task_state;
    DROP TABLE perf_lead_poll;
    DROP INDEX perf_run_by_task_created;
    DROP INDEX perf_run_by_ended_task;
    DROP INDEX perf_change_by_action_at;
    DROP INDEX perf_task_by_parent;
    ALTER TABLE project DROP COLUMN router_tier_v2;
    ALTER TABLE project DROP COLUMN dispatch_order_v2_json;
    ALTER TABLE project_lead DROP COLUMN router_tier_v2;
    ALTER TABLE account DROP COLUMN tiers_v2_json;
    ALTER TABLE machine_login DROP COLUMN tiers_v2_json;
    ALTER TABLE node_pool DROP COLUMN tier_defaults_v2_json;
    ALTER TABLE task DROP COLUMN review_policy;
    ALTER TABLE task DROP COLUMN legacy_tier_hint;
    ALTER TABLE task DROP COLUMN owner_accept_required;
    ALTER TABLE task DROP COLUMN tier_override_contract;
    ALTER TABLE role DROP COLUMN default_tier_contract;
    DELETE FROM setting WHERE key IN ('perf_state_since', 'perf_lead_poll_since');
  `);
}
