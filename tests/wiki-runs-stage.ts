// Seed the real stage before the session host can take the scheduled message.
import './guard.ts';
import assert from 'node:assert/strict';
import { ulid } from '../service/ids.ts';
import type { Ledger } from '../service/ledger.ts';
import { createSettings } from '../service/settings.ts';

export async function seedWikiRuns(ledger: Ledger) {
  const owner = { actor: 'owner' };
  const project = ledger.createProject({ name: '值班交接', loginMode: 'all' }, owner);
  const vault = await ledger.wiki.ensureDefaultVault();
  const now = Date.now() - 86400000 - 120000;
  const rule = ledger.createTrigger(
    project,
    {
      name: '每日交接复核',
      instruction: '核对当天的值班记录，保留复核结论。',
      schedule: { kind: 'every', every_ms: 86400000, anchor: new Date(now + 60000).toISOString() },
    },
    owner,
    new Date(now),
  );
  const write = async (messageId: string, path: string, new_content: string, base_commit: string | null) => {
    const id = ulid();
    ledger.startRouterCall({
      id,
      projectId: project,
      messageId,
      messageIds: [messageId],
      contextId: null,
      name: 'write_wiki',
      request: null,
    });
    try {
      const result = await ledger.wiki.submitUpdate(
        { vault_id: vault.id, project_id: project, path, base_commit, new_content, source: 'router' },
        { actor: 'router', messageId, toolCallId: id },
      );
      ledger.finishRouterCall(id, 'returned', null);
      return result.commit;
    } catch (error) {
      ledger.finishRouterCall(id, 'refused', null);
      throw error;
    }
  };
  ledger.fireDue(new Date(now + 61000));
  const first = ledger.takeNextTurn(project)!.message.id;
  const path = 'projects/' + project + '/handoff.md';
  const body = '# 交接复核\n\n值班记录已核对。\n下次交接前复查备份。';
  const commit = await write(first, path, body, vault.published_commit);
  ledger.finishMessage(first, 'processed');
  ledger.updateTrigger(
    rule.id,
    { instruction: '核对值班记录与备份状态，再写入交接结论。' },
    owner,
    new Date(now + 120000),
  );
  ledger.fireDue(new Date(now + 86461000));
  const second = ledger.takeNextTurn(project)!.message.id;
  await write(second, path, body, commit);
  await assert.rejects(write(second, path, '# 旧记录', vault.published_commit), /stale_snapshot/);
  const notes = 'projects/' + project + '/notes.md';
  const locked = await ledger.wiki.submitUpdate(
    { vault_id: vault.id, path: notes, new_content: '# 交班要求\n\n## My Notes\n保留' },
    owner,
  );
  await assert.rejects(write(second, notes, '# 改动', locked.commit), /锁定/);
  await assert.rejects(write(second, 'projects/other/notes.md', '# 记录', commit), /房间/);
  ledger.finishMessage(second, 'processed');
  ledger.setWhitelist({ console: ['console'] }, owner);
  const decision = ledger.openProjectDecision(
    project,
    { title: '交接要求', questions: [{ question: '每天交接时核对什么？' }] },
    owner,
  );
  ledger.answerApproval(decision.id, ['确认备份完成并核对交班记录。'], 'console', 'console');
  const settings = createSettings({ ledger });
  settings.set('wiki.consolidationEnabled', true, owner);
  await ledger.consolidation.runNightly({ limit: 10 });
  settings.set('wiki.consolidationEnabled', false, owner);
  await ledger.wiki.patrolVault(vault.id, owner, { syncRemote: false });
  return { project, vault: vault.id };
}
