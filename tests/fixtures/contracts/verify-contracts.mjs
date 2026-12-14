#!/usr/bin/env node
/**
 * Zero-dependency executable contract verifier for Tycho architecture-contract.md.
 *
 * Scope boundary:
 * - Reads only ./contract-examples.json in the same directory.
 * - Uses only Node built-in modules (node:assert/strict, node:crypto, node:fs, node:path).
 * - Never touches host services, production ledger, SSH, credentials, or repo product code.
 * - Verifies pure reference contract invariants (marked "已测：纯契约规则校验" in report;
 *   does NOT substitute for post-implementation integration tests or real SSH/vendor proofs).
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const data = JSON.parse(readFileSync(join(here, 'contract-examples.json'), 'utf8'));

function sameSelection(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function stableHash(value) {
  const canonical = JSON.stringify(value, (_, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
    }
    return v;
  });
  return 'sha256:' + createHash('sha256').update(canonical).digest('hex');
}

// --- 1. Reference Contract: Session / Turn / Batching / Process Stream ---

function resolveWorkerBatchContract(state) {
  const queued = state.queued_inputs ?? [];
  if (queued.length > 0) {
    // Approval answers lead the unblocking round atomically so the worker always receives the decision first.
    const approvalIdx = queued.findIndex((i) => i.kind === 'approval');
    if (approvalIdx >= 0) {
      const head = queued[approvalIdx];
      const batch = [head.id];
      for (const item of queued) {
        if (item.id === head.id) continue;
        if (sameSelection(item.worker_model, head.worker_model)) batch.push(item.id);
      }
      return {
        inputs: batch,
        selection: head.worker_model ?? null,
        source: 'approval',
        locked: true,
        remaining: queued.filter((i) => !batch.includes(i.id)).map((i) => i.id),
      };
    }
    const headModel = queued[0].worker_model ?? null;
    const batch = [];
    for (const item of queued) {
      if (!sameSelection(item.worker_model ?? null, headModel)) break;
      batch.push(item.id);
    }
    return {
      inputs: batch,
      selection: headModel,
      source: 'input',
      locked: true,
      remaining: queued.slice(batch.length).map((i) => i.id),
    };
  }
  if (state.pending_unattached) {
    return {
      inputs: [],
      selection: state.pending_unattached.selection ?? null,
      source: state.pending_unattached.source,
      locked: Boolean(state.pending_unattached.strict),
      remaining: [],
    };
  }
  return null;
}

function applySessionTurnCase(tc) {
  switch (tc.id) {
    case 'S-01-approval-override-freezes-model': {
      assert.equal(tc.request.expected_model_version, tc.initial_state.model_selection_version);
      const frozen = tc.initial_state.current_model_selection;
      const nextState = {
        ...tc.initial_state,
        queued_inputs: [...tc.initial_state.queued_inputs, { id: tc.request.input_id, kind: 'override', worker_model: frozen }],
      };
      const batch = resolveWorkerBatchContract(nextState);
      assert.deepEqual(frozen, tc.expected.frozen_input_model);
      assert.deepEqual({ inputs: batch.inputs, selection: batch.selection, source: batch.source, locked: batch.locked }, tc.expected.resolved_batch);
      return;
    }
    case 'S-02-task-wake-never-overwrites-or-injects-empty-round': {
      // task.wake only moves waiting_timer -> queued; it NEVER mutates selection or injects a retry round.
      const nextState = { ...tc.initial_state, task_state: 'queued' };
      const batch = resolveWorkerBatchContract(nextState);
      assert.equal(nextState.task_state, tc.expected.next_task_state);
      assert.ok(batch.inputs.length > 0, 'task.wake must not inject an empty round ahead of queued inputs');
      assert.deepEqual({ inputs: batch.inputs, selection: batch.selection, source: batch.source, locked: batch.locked }, tc.expected.resolved_batch);
      return;
    }
    case 'S-03-approval-answer-atomically-leads-unblock-round': {
      const nextState = {
        ...tc.initial_state,
        task_state: 'queued',
        queued_inputs: [
          ...tc.initial_state.queued_inputs,
          { id: tc.request.input_id, kind: 'approval', worker_model: tc.request.worker_model },
        ],
      };
      const batch = resolveWorkerBatchContract(nextState);
      assert.ok(batch.inputs.includes(tc.request.input_id));
      assert.deepEqual({ inputs: batch.inputs, selection: batch.selection, source: batch.source, locked: batch.locked }, tc.expected.resolved_batch);
      assert.deepEqual(batch.remaining, tc.expected.remaining_queued_inputs);
      return;
    }
    case 'S-04-delete-all-rework-inputs-reverts-instead-of-empty-default-run': {
      const remaining = tc.initial_state.queued_inputs.filter((i) => i.id !== tc.request.input_id);
      const nextTaskState = remaining.length === 0 && !tc.initial_state.pending_unattached
        ? tc.initial_state.return_state_when_empty
        : tc.initial_state.task_state;
      const batch = resolveWorkerBatchContract({ ...tc.initial_state, queued_inputs: remaining });
      assert.equal(nextTaskState, tc.expected.next_task_state);
      assert.equal(batch, tc.expected.resolved_batch);
      return;
    }
    case 'S-05-concurrent-model-put-vs-continue-cas-conflict': {
      const mismatch = tc.request.expected_model_version !== tc.initial_state.model_selection_version;
      assert.equal(mismatch, true);
      assert.equal(tc.expected.status, 409);
      assert.equal(tc.expected.error_code, 'MODEL_SELECTION_STALE');
      return;
    }
    case 'S-06-resume-explicit-model-conflicts-with-preexisting-different-input': {
      const head = tc.initial_state.queued_inputs[0];
      const conflicts = head && !sameSelection(head.worker_model, tc.request.explicit_selection) && !tc.request.override_queued_inputs;
      assert.equal(conflicts, true);
      assert.equal(tc.expected.status, 409);
      assert.equal(tc.expected.error_code, 'MODEL_BATCH_CONFLICT');
      return;
    }
    case 'S-07-process-stream-isolates-final-draft-and-attempt-seq': {
      const s = tc.scenario;
      // Attempt boundary resets process ring and clears stale remote_turn_id.
      let entry = { attempt_seq: s.attempt_1.attempt_seq, remote_turn_id: s.attempt_1.remote_turn_id, ring: [], dropped: 0 };
      for (const ev of s.attempt_1.events) {
        if (ev.channel === 'process') entry.ring.push(ev);
      }
      // Begin attempt 2: fresh attempt resets ring & remote_turn_id.
      entry = { attempt_seq: s.attempt_2.attempt_seq, remote_turn_id: s.attempt_2.remote_turn_id, ring: [], dropped: 0 };
      const published = [];
      for (const ev of s.attempt_2.events) {
        if (ev.channel === 'process') {
          if (entry.ring.length >= s.ring_capacity) {
            entry.ring.shift();
            entry.dropped += 1;
          }
          entry.ring.push(ev);
        }
        // channel === 'final_draft' streams to draft/final reply channel only, never polluting process ring.
      }
      published.push('process.markEnded');
      published.push('message.terminal');

      assert.equal(entry.attempt_seq, tc.expected.active_attempt_seq);
      assert.equal(entry.remote_turn_id === null, tc.expected.remote_turn_id_cleared);
      assert.equal(entry.ring.length, tc.expected.process_ring_count);
      assert.equal(entry.dropped, tc.expected.process_ring_dropped);
      const toolIds = [...new Set(entry.ring.filter((e) => e.kind.startsWith('tool.')).map((e) => e.id))];
      assert.deepEqual(toolIds, tc.expected.tools_preserved);
      assert.deepEqual(published, tc.expected.publish_order);
      return;
    }
    default:
      throw new Error(`Unhandled session case: ${tc.id}`);
  }
}

// --- 2. Reference Contract: Capability & FakeAdapter Fail-Closed Gate ---

function evaluateCapabilityCheck(adapter, check) {
  if (!adapter) {
    if (check.op === 'external_isolated_run') return { decision: 'suspend_unisolated' };
    if (check.op === 'own_login_probe') return { usable: false };
    return { allowed: false, code: 'EXECUTOR_UNKNOWN' };
  }
  switch (check.op) {
    case 'worker_dispatch':
      return adapter.roles.worker ? { allowed: true } : { allowed: false, code: 'ROLE_NOT_ALLOWED' };
    case 'lead_turn': {
      if (!adapter.roles.lead) return { allowed: false, code: 'ROLE_NOT_ALLOWED' };
      const effectiveAccess = check.origin === 'external' ? 'readonly' : check.local_access;
      if (effectiveAccess === 'controller') {
        if (!adapter.leadAccess.controllerSupported || !check.node_controller_cap) {
          return { allowed: false, code: 'ACCESS_MODE_UNSUPPORTED' };
        }
      } else if (adapter.leadAccess.readonlyEnforcement !== 'tool_sandbox') {
        return { allowed: false, code: 'ACCESS_MODE_UNSUPPORTED' };
      }
      return { allowed: true, effectiveAccess };
    }
    case 'external_isolated_run': {
      if (!check.node_trusted || !adapter.isolation?.supported) return { decision: 'suspend_unisolated' };
      const intersection = (check.node_mechanisms ?? []).filter((m) => adapter.isolation.mechanisms.includes(m));
      return { decision: intersection.length > 0 ? 'isolated_native_readonly' : 'suspend_unisolated' };
    }
    case 'side_ask':
      return adapter.roles.sideAsk ? { allowed: true } : { allowed: false, code: 'CAPABILITY_UNSUPPORTED' };
    case 'own_login_probe':
      return { usable: Boolean(check.installed && check.logged_in === true) };
    case 'tier_check':
      return { allowed: true };
    default:
      throw new Error(`Unknown capability check op: ${check.op}`);
  }
}

// --- 3. Reference Contract: Origin / Device Isolation & Machine Replacement ---

function verifyOriginAndReplacementCase(tc) {
  switch (tc.id) {
    case 'O-01-revoked-desktop-device-cannot-resurrect': {
      const revoked = tc.device_record.revoked_at !== null;
      assert.equal(revoked, true);
      const res = revoked ? { status: 403, error_code: 'DEVICE_REVOKED', revoked_at: tc.device_record.revoked_at } : { status: 200 };
      assert.equal(res.status, tc.expected.status);
      assert.equal(res.error_code, tc.expected.error_code);
      assert.ok(res.revoked_at !== null);
      return;
    }
    case 'O-02-verified-origin-never-implies-execution-target-or-project-grant': {
      const originAuthorized = tc.project_policy.authorized_machine_uids.includes(tc.message_origin.linked_machine_uid);
      assert.equal(originAuthorized, tc.expected.origin_authorized_as_target);
      const allowFallback = !tc.request.owner_intent_run_on_origin;
      assert.equal(allowFallback, tc.expected.allow_silent_fallback_to_default);
      const code = !originAuthorized && tc.request.owner_intent_run_on_origin ? 'ORIGIN_MACHINE_NOT_AUTHORIZED' : 'OK';
      assert.equal(code, tc.expected.error_code);
      return;
    }
    case 'O-03-steer-mixed-origins-never-spoof-head-origin': {
      const triggering = tc.turn_messages.find((m) => m.message_id === tc.tool_call_trigger_message_id);
      assert.ok(triggering);
      assert.equal(triggering.origin.kind, tc.expected.forwarded_origin_kind);
      assert.equal(triggering.origin.machine_uid, tc.expected.forwarded_machine_uid);
      assert.equal(triggering.origin.machine_uid === 'mach_a', tc.expected.same_machine_with_mach_a);
      return;
    }
    case 'R-01-replacement-apply-rejects-mutated-decision-despite-same-db-state': {
      const expectedHash = stableHash(tc.preview_plan.decision);
      const mutatedDecision = { ...tc.preview_plan.decision, ...tc.apply_request.override_decision };
      const incomingHash = stableHash(mutatedDecision);
      assert.notEqual(expectedHash, incomingHash);
      const res = incomingHash !== expectedHash ? { status: 409, error_code: 'PLAN_DECISION_MISMATCH' } : { status: 200 };
      assert.equal(res.status, tc.expected.status);
      assert.equal(res.error_code, tc.expected.error_code);
      return;
    }
    case 'R-02-replacement-forbids-implicit-migration-of-logins-trust-controller-placement': {
      const hasPlacementRefs = tc.old_machine.referenced_by_placement.length > 0;
      const hasController = tc.old_machine.referenced_by_placement.some((p) => p.local_access === 'controller');
      const result = {
        migrated_machine_logins: 0,
        migrated_isolation_trust: false,
        migrated_desktop_binding: false,
        direct_placement_sql_allowed: false,
        target_inherited_controller: false,
        retire_blocked_until_placement_l2: tc.replacement_apply.retire_old && hasPlacementRefs,
        required_placement_action: hasPlacementRefs ? 'agent.placement.set' : null,
        required_placement_risk_level: hasController ? 'L2' : 'L1',
      };
      assert.deepEqual(result, tc.expected);
      return;
    }
    case 'R-03-replacement-idempotency-replay-vs-conflict': {
      const checkIdem = (req) => {
        if (req.idempotency_key === tc.committed_plan.idempotency_key) {
          if (req.plan_id === tc.committed_plan.plan_id && req.decision_hash === tc.committed_plan.decision_hash) {
            return { status: 200, replay: true };
          }
          return { status: 409, code: 'IDEMPOTENCY_CONFLICT' };
        }
        return { status: 200, replay: false };
      };
      const same = checkIdem(tc.same_retry);
      const mutated = checkIdem(tc.mutated_retry);
      assert.equal(same.status, tc.expected.same_retry_status);
      assert.equal(same.replay, tc.expected.same_retry_replay);
      assert.equal(mutated.status, tc.expected.mutated_retry_status);
      assert.equal(mutated.code, tc.expected.mutated_retry_code);
      return;
    }
    default:
      throw new Error(`Unhandled origin/replacement case: ${tc.id}`);
  }
}

// --- 4. Reference Contract: Diagnostics / Repair / Assisted SSH / Single Recovery ---

const ALLOWED_ASSIST_ACTIONS = new Set(['readonly_probe', 'staged_verified_transfer', 'controlled_install_trigger']);

function classifyFailureLayer(signals) {
  if (signals.project_paused) return { layer: 'policy_or_dispatch_error', repair: false, signIn: false };
  if (signals.source_error) return { layer: 'source_error', repair: false, signIn: false };
  if (!signals.executor_installed || signals.probe_failure || signals.worker_issue) {
    return { layer: 'executor_env_error', repair: true, signIn: false };
  }
  if (signals.logged_in === false) {
    return { layer: 'auth_error', repair: false, signIn: true };
  }
  return { layer: 'none', repair: false, signIn: false };
}

function verifyDiagnosticsRepairCase(tc) {
  switch (tc.id) {
    case 'M-01-unconfirmed-receipt-never-resends-and-offline-never-burns-query-budget': {
      let sentQueries = tc.attempt.sent_status_queries;
      let resendApply = 0;
      let queriesAfterOffline = null;
      let state = tc.attempt.state;
      for (const ev of tc.events) {
        if (ev.kind === 'poll_tick') {
          if (!ev.node_connected) {
            // Offline does NOT burn status query budget.
            queriesAfterOffline = sentQueries;
            continue;
          }
          if (sentQueries < tc.attempt.max_status_queries) {
            sentQueries += 1;
            if (ev.status_reply?.pending) state = 'reconciling';
          }
        } else if (ev.kind === 'user_retry_click') {
          // Never resend apply while attempt is reconciling/unconfirmed.
          if (state !== 'reconciling') resendApply += 1;
        }
      }
      assert.equal(resendApply, tc.expected.resend_apply_command_count);
      assert.equal(queriesAfterOffline, tc.expected.sent_status_queries_after_offline_ticks);
      assert.equal(sentQueries, tc.expected.sent_status_queries_after_reconnect);
      assert.equal(sentQueries <= tc.attempt.max_status_queries, tc.expected.can_still_reconcile_on_reconnect);
      assert.equal(state, tc.expected.final_state);
      return;
    }
    case 'M-02-direct-and-assisted-share-slot-and-proposal-never-swallows-as-applied': {
      const collides = tc.active_attempt.slot_key === tc.proposal_approve.slot_key && tc.active_attempt.state !== 'ended';
      const res = collides
        ? { status: 409, error_code: 'ATTEMPT_IN_PROGRESS', proposal_marked_applied: false }
        : { status: 200, error_code: null, proposal_marked_applied: true };
      assert.deepEqual(res, tc.expected);
      return;
    }
    case 'M-03-reregistered-machine-uid-never-deadlocks-slot': {
      const uidChanged = tc.old_attempt.machine_uid !== tc.new_registration.machine_uid;
      const oldTerminatedReason = uidChanged ? 'registration_changed' : null;
      const newSlotKey = `${tc.request.machine_uid}::${tc.request.executor}`;
      const oldSlotKey = `${tc.old_attempt.machine_uid}::${tc.old_attempt.executor}`;
      assert.equal(oldTerminatedReason, tc.expected.old_attempt_terminated_reason);
      assert.notEqual(newSlotKey, oldSlotKey);
      assert.equal(newSlotKey, tc.expected.slot_key);
      assert.equal(true, tc.expected.new_attempt_allowed);
      return;
    }
    case 'M-04-recheck-pass-recovers-original-task-at-most-once': {
      const task = { ...tc.task };
      let transitions = 0;
      for (const ev of tc.recheck_events) {
        const healthy = ev.installed && ev.logged_in && !ev.unusable && !ev.probe_failure && !ev.worker_issue;
        const eligible = healthy
          && task.state === 'held'
          && task.blocked_layer === 'executor_env_error'
          && task.auto_recover_on_recheck
          && task.recovery_consumed_epoch !== task.blocked_epoch;
        if (eligible) {
          task.state = 'queued';
          task.recovery_consumed_epoch = task.blocked_epoch;
          transitions += 1;
        }
      }
      assert.equal(transitions, tc.expected.recovery_transitions);
      assert.equal(task.state, tc.expected.final_task_state);
      assert.equal(task.recovery_consumed_epoch, tc.expected.recovery_consumed_epoch);
      return;
    }
    case 'M-05-layered-error-separation-path-vs-auth-vs-source-vs-policy': {
      for (const c of tc.cases) {
        const out = classifyFailureLayer(c.signals);
        assert.equal(out.layer, c.expect_layer, c.name);
        assert.equal(out.repair, c.expect_show_executor_repair, c.name);
        if (c.expect_show_sign_in !== undefined) {
          assert.equal(out.signIn, c.expect_show_sign_in, c.name);
        }
        if (c.expect_not_reported_as_not_found) {
          assert.notEqual(c.signals.probe_failure, 'missing', c.name);
        }
      }
      return;
    }
    case 'M-06-ssh-assist-gate-rejects-untrusted-or-freeform-or-service-start': {
      for (const c of tc.cases) {
        if (!c.helper) {
          assert.equal(c.target_connected ? 'direct' : 'local_minimal_bootstrap', c.expect_mode);
          assert.equal(false, c.expect_remote_exec);
          continue;
        }
        let code = null;
        if (!c.helper.trusted || !c.helper.authorized_for_target || !c.helper.host_key_pinned) {
          code = 'HELPER_NOT_TRUSTED';
        } else if (c.helper.config_is_symlink || (c.helper.config_mode & 0o077) !== 0) {
          code = 'HELPER_CONFIG_INSECURE_PERMISSIONS';
        } else if (!ALLOWED_ASSIST_ACTIONS.has(c.action.kind)) {
          code = 'ACTION_NOT_IN_ALLOWLIST';
        }
        assert.equal(code === null, c.expect_allowed, c.name);
        assert.equal(code, c.expect_code, c.name);
      }
      return;
    }
    default:
      throw new Error(`Unhandled diagnostics/repair case: ${tc.id}`);
  }
}

// --- Runner ---

let passed = 0;
const report = [];

for (const tc of data.suites.session_turn_batching) {
  applySessionTurnCase(tc);
  passed += 1;
  report.push(`PASS [session_turn_batching] ${tc.id}`);
}

for (const tc of data.suites.capability_and_fake_adapter) {
  const adapter = tc.adapter ?? null;
  for (const check of tc.checks) {
    const out = evaluateCapabilityCheck(adapter, check);
    if (check.expect_allowed !== undefined) assert.equal(out.allowed, check.expect_allowed, `${tc.id}:${check.op}`);
    if (check.expect_code !== undefined) assert.equal(out.code, check.expect_code, `${tc.id}:${check.op}`);
    if (check.expect_effective_access !== undefined) assert.equal(out.effectiveAccess, check.expect_effective_access, `${tc.id}:${check.op}`);
    if (check.expect_decision !== undefined) assert.equal(out.decision, check.expect_decision, `${tc.id}:${check.op}`);
    if (check.expect_usable !== undefined) assert.equal(out.usable, check.expect_usable, `${tc.id}:${check.op}`);
  }
  passed += 1;
  report.push(`PASS [capability_and_fake_adapter] ${tc.id} (${tc.checks.length} assertions)`);
}

for (const tc of data.suites.origin_device_and_replacement) {
  verifyOriginAndReplacementCase(tc);
  passed += 1;
  report.push(`PASS [origin_device_and_replacement] ${tc.id}`);
}

for (const tc of data.suites.diagnostics_repair_and_recovery) {
  verifyDiagnosticsRepairCase(tc);
  passed += 1;
  report.push(`PASS [diagnostics_repair_and_recovery] ${tc.id}`);
}

for (const line of report) console.log(line);
console.log(`\nSUMMARY: ${passed}/${passed} contract fixture cases passed (Node ${process.version}, zero external dependencies).`);
