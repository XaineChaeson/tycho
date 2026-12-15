// Exhaustive manifest of every browser write route (`auth === 'login'`, `method !== 'GET'`)
// in `service/http.ts` and the statically mounted HTTP_ROUTE_MODULES. Mechanically audited by `scripts/check-architecture.ts`
// (`require-config-route-registration`, maxAllowed = 0) to prevent silent drift between
// the Owner Console HTTP surface and the Agent MCP / Action Card configuration surface.
//
// Categories:
//   - `registered`:    migrated into `service/config-registry.ts` (verified against `service/config-actions/*`)
//   - `action_card`:   governed by zero-secret `action_card` protocol (verified against `ACTION_CARD_KINDS`)
//   - `pending_wave_b`: retired as of Wave B3 (`pending_wave_b` is empty; the test suite locks it shut)
//   - `dedicated_mcp`: exposed via a first-class MCP tool (verified against `TOOL_DECLARATIONS`)
//   - `exempt`:        owner-console-only runtime, chat, triage, approval, or card-execution gate
import type { ActionCardKind } from '../shared/config-parity.ts';

export type ConfigRouteManifestEntry =
  | { readonly kind: 'registered'; readonly actionIds: readonly string[]; readonly actionCardKind?: ActionCardKind; readonly note?: string }
  | { readonly kind: 'action_card'; readonly cardKind: ActionCardKind; readonly note?: string }
  // Retired by Wave B3 (every browser write route is `registered` now): the gate refuses a new
  // one, and `tests/check-architecture.test.ts` holds that shut.
  | { readonly kind: 'pending_wave_b'; readonly wave: 'B1' | 'B2' | 'B3'; readonly plannedActionId: string; readonly actionCardKind?: ActionCardKind; readonly note?: string }
  | { readonly kind: 'dedicated_mcp'; readonly tools: readonly string[]; readonly note?: string }
  | { readonly kind: 'exempt'; readonly reason: string };

export const CONFIG_ROUTE_MANIFEST: Readonly<Record<string, ConfigRouteManifestEntry>> = {
  // ---- Migrated into `service/config-registry.ts` (Wave A legacy6 + Wave B1 settings/appearance/host ops) ----
  'PUT /api/settings/:key([\\w.]+)': { kind: 'registered', actionIds: ['setting.update'], actionCardKind: 'security_setting_change', note: 'All 168 settings through one policy-routed action; 17 security keys redirect to security_setting_change' },
  'DELETE /api/settings/:key([\\w.]+)': { kind: 'registered', actionIds: ['setting.update'], actionCardKind: 'security_setting_change', note: 'reset: true restores the default; the same 17 security keys redirect to the card' },
  // ---- Wave B1: appearance directory packs (L0 direct, snapshot rollback) ----
  'POST /api/themes': { kind: 'registered', actionIds: ['ui.theme.save'] },
  'DELETE /api/themes/:id': { kind: 'registered', actionIds: ['ui.theme.delete'] },
  'POST /api/locales': { kind: 'registered', actionIds: ['ui.locale_pack.save'] },
  'DELETE /api/locales/:id': { kind: 'registered', actionIds: ['ui.locale_pack.delete'] },
  // ---- Wave B1: host operations (forward to the existing console executors) ----
  'POST /api/pause': { kind: 'registered', actionIds: ['host.pause.set'] },
  'POST /api/restore/confirm': { kind: 'registered', actionIds: ['host.restore.confirm'] },
  'POST /api/backup': { kind: 'registered', actionIds: ['host.backup.trigger'] },
  'POST /api/router/restart': { kind: 'registered', actionIds: ['host.router.restart'] },
  'POST /api/releases/:run/launch': { kind: 'registered', actionIds: ['host.release.launch'] },
  'POST /api/host/update/check': { kind: 'registered', actionIds: ['host.update.check'] },
  'POST /api/host/update/apply': { kind: 'registered', actionIds: ['host.update.apply'] },
  'POST /api/replay/run': { kind: 'registered', actionIds: ['host.replay.run'] },
  'PUT /api/dispatch/slots': { kind: 'registered', actionIds: ['dispatch.slots.global'], note: 'Wave B3 renamed the Wave A id (`dispatch.set_global_slots`); the alias still resolves a stored row' },
  'PUT /api/logins/:id/max-runs': { kind: 'registered', actionIds: ['login.max_runs.set'], note: 'Wave B3 renamed the Wave A id (`account.set_login_max_runs`); the alias still resolves a stored row' },

  // ---- Wave B2: the whole Project & Lead surface (`service/config-actions/project*.ts`) ----
  'POST /api/projects': { kind: 'registered', actionIds: ['project.create'] },
  'POST /api/projects/reorder': { kind: 'registered', actionIds: ['project.reorder'] },
  'POST /api/projects/categories/rename': { kind: 'registered', actionIds: ['project.category.rename'] },
  'PUT /api/projects/sidebar-groups': { kind: 'registered', actionIds: ['project.sidebar_groups.set'], note: 'Added in PR #124' },
  'PUT /api/projects/:id': {
    kind: 'registered',
    actionIds: [
      'project.meta.update', 'project.dispatch_slots.set', 'project.router.set', 'project.machines.update',
      'project.logins.set', 'project.sources.set', 'project.grants.set', 'project.spawn_machines.set',
      'agent.placement.set',
    ],
    note: 'One route, one action per field group; the action refuses a target other than the calling project. `placement_mode` / `placement_machines` / `offline_policy` / `local_access` go through `agent.placement.set`, which is always L2 `approve_diff`',
  },
  'POST /api/projects/:id/pause': { kind: 'registered', actionIds: ['project.pause.set'] },
  'POST /api/projects/:id/archive': { kind: 'registered', actionIds: ['project.archive.set'] },
  'POST /api/projects/:id/files/:fileId/pin': { kind: 'registered', actionIds: ['project.file.pin'] },
  'DELETE /api/projects/:id/files/:fileId': { kind: 'registered', actionIds: ['project.file.delete'] },
  'PUT /api/projects/:id/leads/:leadId': { kind: 'registered', actionIds: ['lead.governance.update', 'agent.placement.set'], note: 'The governance action covers grants_override / router_account / router_tier; name, charter and placement are the console form, and all `local_access` / placement changes go through `agent.placement.set` (always L2 `approve_diff`)' },
  'POST /api/projects/:id/leads/:leadId/activate': { kind: 'registered', actionIds: ['lead.activate'] },
  'POST /api/projects/:id/leads/:leadId/retire': { kind: 'registered', actionIds: ['lead.retire'] },
  'POST /api/projects/:id/leads/:leadId/revoke-merge': { kind: 'registered', actionIds: ['lead.revoke_merge'] },

  // ---- Wave B2: Knowledge — skills, skill sources and the Git Wiki (`knowledge.ts`) ----
  'PUT /api/skills/registry/:slug': { kind: 'registered', actionIds: ['skill.binding.update'] },
  'POST /api/skill-sources': { kind: 'registered', actionIds: ['skill_source.create'] },
  'POST /api/skill-sources/sync-all': { kind: 'registered', actionIds: ['skill_source.sync'] },
  'PUT /api/skill-sources/:id': { kind: 'registered', actionIds: ['skill_source.update'] },
  'POST /api/skill-sources/:id/sync': { kind: 'registered', actionIds: ['skill_source.sync'] },
  'DELETE /api/skill-sources/:id': { kind: 'registered', actionIds: ['skill_source.delete'] },
  'POST /api/wiki/patrol': { kind: 'registered', actionIds: ['wiki.patrol.run'] },
  'POST /api/wiki/vaults': { kind: 'registered', actionIds: ['wiki.vault.create'] },
  'PATCH /api/wiki/vaults/:id': { kind: 'registered', actionIds: ['wiki.vault.update'] },
  'POST /api/wiki/vaults/:id/revert': { kind: 'registered', actionIds: ['wiki.vault.revert'] },
  'POST /api/wiki/vaults/:id/push': { kind: 'registered', actionIds: ['wiki.vault.push'] },
  'POST /api/wiki/vaults/:id/sync': { kind: 'registered', actionIds: ['wiki.vault.sync'] },
  'DELETE /api/wiki/vaults/:id': { kind: 'registered', actionIds: ['wiki.vault.delete'] },
  'POST /api/wiki/vaults/:id/grants': { kind: 'registered', actionIds: ['wiki.grant.upsert'] },
  'DELETE /api/wiki/vaults/:id/grants/:projectId': { kind: 'registered', actionIds: ['wiki.grant.revoke'] },

  // ---- Wave B2: Channels & Triggers (`channels.ts`) ----
  'DELETE /api/triggers/:id': { kind: 'registered', actionIds: ['trigger.delete'], note: 'Soft delete with a one-click restore of deleted_at' },
  'POST /api/im/groups': { kind: 'registered', actionIds: ['im.group.create'] },
  'PUT /api/im/groups/:id': { kind: 'registered', actionIds: ['im.group.update'] },
  'DELETE /api/im/groups/:id': { kind: 'registered', actionIds: ['im.group.delete'] },
  'POST /api/inbound': { kind: 'registered', actionIds: ['inbound.source.create'], note: 'Non-secret metadata only; keys stay with inbound_key_rotate' },
  'PUT /api/inbound/:id': { kind: 'registered', actionIds: ['inbound.source.update'] },
  'POST /api/inbound/:id/enabled': { kind: 'registered', actionIds: ['inbound.source.set_enabled'] },
  'DELETE /api/inbound/:id': { kind: 'registered', actionIds: ['inbound.source.delete'] },
  'POST /api/wecom/reconnect': { kind: 'registered', actionIds: ['im.wecom.reconnect'] },
  'POST /api/github/check': { kind: 'registered', actionIds: ['github.check'] },

  // ---- Wave B3: the compute / accounts / machines / executors domains ----
  // Every entry here is `registered` as of Wave B3: `pending_wave_b` is empty and
  // `tests/check-architecture.test.ts` locks that shut.
  'PUT /api/tasks/:id/dispatch': { kind: 'registered', actionIds: ['dispatch.update_task_target'] },
  'PUT /api/pools/:id': { kind: 'registered', actionIds: ['pool.update'], note: 'L2: a cloud credential never enters a proposal, only a redacted secretRef' },
  'POST /api/pools/:id/compute/park': { kind: 'registered', actionIds: ['pool.compute.park'] },
  'POST /api/pools/:id/compute/wake': { kind: 'registered', actionIds: ['pool.compute.wake'] },
  'POST /api/pools/:id/compute/reconcile': { kind: 'registered', actionIds: ['pool.compute.reconcile'] },
  'POST /api/executors/updates/check': { kind: 'registered', actionIds: ['executor.updates.check'] },
  'POST /api/executors/updates/run': { kind: 'registered', actionIds: ['executor.updates.run'] },
  'PUT /api/executors/updates/policy': { kind: 'registered', actionIds: ['executor.updates.policy'] },
  'PUT /api/executors/assist/trust': { kind: 'registered', actionIds: ['executor.assist.trust'], note: 'L2: explicit owner-approved pinned Ed25519 helper trust grant or revoke; zero secrets' },
  'DELETE /api/invites/:id': { kind: 'registered', actionIds: ['machine.invite.revoke'] },
  'POST /api/machines/:id/check': { kind: 'registered', actionIds: ['machine.check'] },
  'POST /api/machines/:id/follow-release': { kind: 'exempt', reason: 'Owner-only confirmation to run the already enabled node follower now, without changing configuration' },
  'POST /api/machines/:id/handover-service': { kind: 'registered', actionIds: ['machine.handover_service'] },
  'PUT /api/machines/:id': { kind: 'registered', actionIds: ['machine.note.set'], actionCardKind: 'machine_isolation_trust', note: 'The note is L0; `external_isolation_trust` is refused and redirected to the card' },
  'POST /api/machines/:uid/dirs': { kind: 'registered', actionIds: ['machine.create_dir'] },
  'PUT /api/machines/:uid/dirs': { kind: 'registered', actionIds: ['machine.rename_dir'] },
  'PUT /api/machines/:uid/logins/:executor': { kind: 'registered', actionIds: ['machine_login.update'] },
  'PUT /api/logins/batch': { kind: 'registered', actionIds: ['machine_login.batch_update'] },
  'PUT /api/logins/:id': { kind: 'registered', actionIds: ['machine_login.update'] },
  'POST /api/logins/:id/retry': { kind: 'registered', actionIds: ['login.retry'] },
  'PUT /api/logins/alias': { kind: 'registered', actionIds: ['login.alias.set'] },
  'PUT /api/accounts/:id': { kind: 'registered', actionIds: ['account.update'], actionCardKind: 'account_credential_rotate', note: 'A `permission_mode` change escalates to L2; a raw credential is refused and sent to the card' },
  'POST /api/accounts/:id/retry': { kind: 'registered', actionIds: ['login.retry'], note: 'The same action covers the account and the machine-login retry route' },
  'POST /api/accounts/:id/check': { kind: 'registered', actionIds: ['account.check'] },
  'POST /api/account-lines/models': { kind: 'registered', actionIds: ['account.line_models.read'], note: 'Read-only: the key never travels in a proposal, only the host-held account credential is used' },
  'POST /api/quota/refresh': { kind: 'registered', actionIds: ['quota.refresh'] },

  // ---- Zero-secret Action Card protocol (sensitive / OAuth / secret / destructive flows) ----
  'PUT /api/auth/passphrase': { kind: 'action_card', cardKind: 'passphrase_manage' },
  'DELETE /api/auth/passphrase': { kind: 'action_card', cardKind: 'passphrase_manage' },
  'POST /api/admissions/lookup': { kind: 'action_card', cardKind: 'admit_device_or_machine' },
  'POST /api/admissions/approve': { kind: 'action_card', cardKind: 'admit_device_or_machine' },
  'POST /api/admissions/reject': { kind: 'action_card', cardKind: 'admit_device_or_machine' },
  'POST /api/console-sessions/:id/revoke': { kind: 'action_card', cardKind: 'manage_console_sessions' },
  'POST /api/console-sessions/revoke-others': { kind: 'action_card', cardKind: 'manage_console_sessions' },
  'POST /api/desktop/devices/:id/revoke': { kind: 'action_card', cardKind: 'manage_console_sessions' },
  'POST /api/pools': { kind: 'action_card', cardKind: 'pool_create_with_token' },
  'POST /api/pools/:id/token/rotate': { kind: 'action_card', cardKind: 'pool_token_manage' },
  'DELETE /api/pools/:id/token': { kind: 'action_card', cardKind: 'pool_token_manage' },
  'POST /api/inbound/:id/key': { kind: 'action_card', cardKind: 'inbound_key_rotate' },
  'PUT /api/wecom/secret': { kind: 'action_card', cardKind: 'wecom_secret_set' },
  'POST /api/weixin/login': { kind: 'action_card', cardKind: 'weixin_auth' },
  'POST /api/weixin/pin': { kind: 'action_card', cardKind: 'weixin_auth' },
  'DELETE /api/weixin': { kind: 'action_card', cardKind: 'weixin_auth' },
  'POST /api/github/pat': { kind: 'action_card', cardKind: 'github_auth' },
  'POST /api/github/device/start': { kind: 'action_card', cardKind: 'github_auth' },
  'POST /api/github/device/poll': { kind: 'action_card', cardKind: 'github_auth' },
  'DELETE /api/github': { kind: 'action_card', cardKind: 'github_auth' },
  'POST /api/accounts': { kind: 'action_card', cardKind: 'account_create_api_key' },
  'PUT /api/accounts/:id/credential': { kind: 'action_card', cardKind: 'account_credential_rotate' },
  'POST /api/claude-logins': { kind: 'action_card', cardKind: 'oauth_login_claude' },
  'POST /api/claude-logins/:id/code': { kind: 'action_card', cardKind: 'oauth_login_claude' },
  'POST /api/claude-logins/:id/save': { kind: 'action_card', cardKind: 'oauth_login_claude' },
  'POST /api/claude-logins/:id/cancel': { kind: 'action_card', cardKind: 'oauth_login_claude' },
  'POST /api/codex-logins': { kind: 'action_card', cardKind: 'oauth_login_codex' },
  'POST /api/codex-logins/:id/save': { kind: 'action_card', cardKind: 'oauth_login_codex' },
  'POST /api/codex-logins/:id/cancel': { kind: 'action_card', cardKind: 'oauth_login_codex' },
  'POST /api/sign-ins': { kind: 'action_card', cardKind: 'machine_executor_sign_in' },
  'POST /api/sign-ins/:id/code': { kind: 'action_card', cardKind: 'machine_executor_sign_in' },
  'POST /api/sign-ins/:id/cancel': { kind: 'action_card', cardKind: 'machine_executor_sign_in' },
  'DELETE /api/projects/:id': { kind: 'action_card', cardKind: 'destructive_delete' },
  'DELETE /api/accounts/:id': { kind: 'action_card', cardKind: 'destructive_delete' },
  'DELETE /api/logins/:id': { kind: 'action_card', cardKind: 'destructive_delete' },
  'DELETE /api/machines/:id': { kind: 'action_card', cardKind: 'destructive_delete' },
  'DELETE /api/pools/:id': { kind: 'action_card', cardKind: 'destructive_delete' },

  // ---- Dedicated first-class MCP tools (verified against `TOOL_DECLARATIONS`) ----
  'POST /api/machines/:id/retire': { kind: 'dedicated_mcp', tools: ['retire_pool_node'] },
  'POST /api/machines/:id/destroyed': { kind: 'dedicated_mcp', tools: ['confirm_machine_destroyed'] },
  'POST /api/machines/:id/retained': { kind: 'dedicated_mcp', tools: ['confirm_machine_retained'] },
  'POST /api/wiki/vaults/:id/pages': { kind: 'dedicated_mcp', tools: ['write_wiki'] },
  'POST /api/projects/:id/leads': { kind: 'exempt', reason: '主人显式新建分管' },
  'POST /api/projects/:id/files': { kind: 'dedicated_mcp', tools: ['write_project_file'] },
  'POST /api/projects/:id/triggers': { kind: 'dedicated_mcp', tools: ['create_trigger'] },
  'PUT /api/triggers/:id': { kind: 'dedicated_mcp', tools: ['update_trigger'] },
  'POST /api/triggers/:id/enabled': { kind: 'dedicated_mcp', tools: ['set_trigger_enabled'] },
  'POST /api/tasks/:id/thread': { kind: 'dedicated_mcp', tools: ['conclude_thread', 'update_task'] },
  'POST /api/tasks/:id/:action(resume|abandon|accept|rework|continue|interrupt|inputs|review|hold|integrate)': {
    kind: 'dedicated_mcp',
    tools: ['resume_task', 'abandon_task', 'accept_task', 'rework_task', 'continue_task', 'interrupt_task', 'hold_task', 'integrate_task'],
  },
  'POST /api/approvals/:id/answer': { kind: 'dedicated_mcp', tools: ['answer_approval'] },

  // ---- Explicit owner-console-only exemptions (runtime / chat / triage / approval gates) ----
  'POST /api/logout': { kind: 'exempt', reason: 'Owner browser session sign-out' },
  'POST /api/messages': { kind: 'exempt', reason: 'Owner console chat composer message ingress' },
  'POST /api/interrupt': { kind: 'exempt', reason: 'Owner immediate Router turn interrupt' },
  'POST /api/messages/assign': { kind: 'exempt', reason: 'Owner unassigned inbox message routing' },
  'POST /api/inbox/review': { kind: 'exempt', reason: 'Owner inbox read/triage acknowledgement' },
  'POST /api/inbox/undo-review': { kind: 'exempt', reason: 'Owner inbox triage undo' },
  'POST /api/projects/:id/leads/:leadId/retry': { kind: 'exempt', reason: 'Owner manual runtime turn retry' },
  'POST /api/projects/:id/messages/:messageId/retry': { kind: 'exempt', reason: 'Owner manual unverified message retry' },
  'POST /api/projects/:id/chat-search': { kind: 'exempt', reason: 'Read-only chat search' },
  'POST /api/projects/:id/chat-model': { kind: 'exempt', reason: 'Owner recheck of the current authorized chat target without configuration edits' },
  'POST /api/machines/replacement/preview': { kind: 'exempt', reason: 'Read-only machine replacement and stale-registration impact preview with persisted v72 plan' },
  'POST /api/machines/replacement/apply': {
    kind: 'registered',
    actionIds: ['project.machines.update', 'project.sources.set'],
    note: 'Owner-only machine replacement and stale-registration cleanup accepting strict { plan_id, idempotency_key } against v72 machine_replacement_plan; machine scope changes must complete via L2 project.machines.update approvals first (never raw UPDATE machines_json), and placement changes stay exclusively on agent.placement.set L2',
  },
  'PUT /api/projects/:id/chat-model': { kind: 'exempt', reason: 'Owner chat model choice or history association' },
  'PUT /api/tasks/:id/chat-model': { kind: 'exempt', reason: 'Owner task thread model choice' },
  'POST /api/projects/:id/new-topic': { kind: 'exempt', reason: 'Owner console chat segment reset' },
  'POST /api/projects/:id/side-ask': { kind: 'exempt', reason: 'Owner ephemeral read-only side-ask UX' },
  'POST /api/tasks/:id/artifacts': { kind: 'exempt', reason: 'Owner manual task artifact refetch' },
  'POST /api/tasks/:id/deliverables': { kind: 'exempt', reason: 'Owner manual worker deliverable ingestion' },
  'POST /api/tasks/:id/rollback': { kind: 'exempt', reason: 'Owner task branch rollback continuation' },
  'PATCH /api/tasks/:id/inputs/:inputId': { kind: 'exempt', reason: 'Owner queued task input edit' },
  'DELETE /api/tasks/:id/inputs/:inputId': { kind: 'exempt', reason: 'Owner queued task input deletion' },
  'POST /api/tasks/:id/feedback': { kind: 'exempt', reason: 'Owner task feedback annotation' },
  'POST /api/outbox/:id/retry': { kind: 'exempt', reason: 'Owner outbox notification retry' },
  'POST /api/outbox/confirm-all': { kind: 'exempt', reason: 'Owner batch outbox acknowledgement' },
  'POST /api/outbox/:id/confirm': { kind: 'exempt', reason: 'Owner outbox failure acknowledgement' },
  'POST /api/outbox/:id/force-resend': { kind: 'exempt', reason: 'Owner outbox force resend' },
  'POST /api/approvals/:id/override': { kind: 'exempt', reason: 'Owner override of AI-handled approval' },
  'POST /api/approvals/:id/review': { kind: 'exempt', reason: 'Owner review acknowledgement of AI-handled approval' },
  'POST /api/approvals/:id/close': { kind: 'exempt', reason: 'Owner manual closure of open approval card' },
  'POST /api/config-proposals/:id/approve': { kind: 'exempt', reason: 'Owner approval gate for agent config proposals (never self-approved)' },
  'POST /api/config-proposals/:id/reject': { kind: 'exempt', reason: 'Owner rejection gate for agent config proposals' },
  'POST /api/config-proposals/:id/revert': { kind: 'exempt', reason: 'Owner one-click rollback gate for applied config proposals' },
  'POST /api/action-cards/:id/begin': { kind: 'exempt', reason: 'Owner browser-only ticket minting gate for action cards' },
  'POST /api/action-cards/:id/submit': { kind: 'exempt', reason: 'Owner browser-only ticket-bound secret/action submission gate' },
  'POST /api/action-cards/:id/complete': { kind: 'exempt', reason: 'Owner browser-only ticket-bound interactive flow completion gate' },
  'POST /api/action-cards/:id/cancel': { kind: 'exempt', reason: 'Owner cancellation gate for open/in-progress action cards' },
  'POST /api/desktop/bind/challenge': { kind: 'exempt', reason: 'Owner console session handshake ticket for native Desktop identity binding' },
  'POST /api/desktop/device/action-ticket': { kind: 'exempt', reason: 'Owner console session single-use ticket for explicit Desktop local execution opt-in' },
  'POST /api/desktop/device/disable': { kind: 'exempt', reason: 'Owner disable gate for Desktop local execution mode on current session' },
};
