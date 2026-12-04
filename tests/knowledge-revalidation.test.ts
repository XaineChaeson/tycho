// Protects review expiry in the Wiki: a page whose `review_after` has passed is said to await
// review in the Router's material and in a frozen round's brief, a page still inside its window is
// not, and the ledger's own host-version record still notices when the version moves. Without this,
// an overdue page would be handed out as if it were current, and nobody could tell from the round.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { routerWikiCitations, routerWikiMaterial } from '../service/router-material.ts';
import { routerWiki } from '../service/wiki-brief.ts';
import { openLedger } from '../service/ledger.ts';
import { wikiCitation, type WikiPage } from '../shared/wiki.ts';
import { fixture, USER, type Fixture } from './helpers.ts';

// One page written straight into the default vault with frontmatter seedPage does not carry
// (`review_after`), approved in the same call so it is in force.
async function seed(f: Fixture, path: string, fields: Record<string, string>, body: string): Promise<WikiPage> {
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const content = '---\n' + Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n') + '\n---\n\n' + body + '\n';
  const proposed = await f.ledger.wiki.proposeUpdate({
    vault_id: vault.id, path, new_content: content, proposed_by: 'user', source: 'console',
    rationale: '种一页复核期不同的页面', base_commit: vault.published_commit,
  }, USER);
  const applied = proposed.status === 'pending' ? (await f.ledger.wiki.decideProposal(proposed.id, { action: 'approve' }, USER)).proposal : proposed;
  return f.ledger.wiki.readPage(applied.vault_id, applied.page_id);
}

test('an expired review_after is said to await review in the Router material, and only that page is', async (t) => {
  const f = fixture(t);
  const overdue = await seed(f, 'global/overdue.md', { title: '过期巡检', review_after: '2020-01-01', summary: '早就该复核' }, '# 过期巡检');
  await seed(f, 'global/fresh.md', { title: '新规矩', review_after: '2099-01-01', summary: '还早' }, '# 新规矩');
  await seed(f, 'global/evergreen.md', { title: '常青', summary: '不设复核期' }, '# 常青');
  const overdueResident = await seed(f, 'global/resident-overdue.md',
    { title: '常驻过期', review_after: '2020-01-01', loading: 'resident', summary: '常驻' }, '# 常驻过期');

  const material = routerWikiMaterial(f.ledger.wiki, f.projectId);
  assert.match(material.catalog, /过期巡检（[^）]+） \[待复核\]/);
  assert.ok(material.catalog.includes(wikiCitation(overdue.vault_id, overdue.page_id, overdue.commit_sha)), '目录引用应绑定 Git commit_sha');
  assert.doesNotMatch(material.catalog, /新规矩[^\n]*待复核/, '复核期还在未来的页面不标');
  assert.doesNotMatch(material.catalog, /常青[^\n]*待复核/, '没有复核期的页面不标');
  assert.match(material.residentText, /常驻过期（[^）]+） \[待复核\]/);
  assert.ok(material.residentText.includes(wikiCitation(overdueResident.vault_id, overdueResident.page_id, overdueResident.commit_sha)), '常驻页引用应绑定 Git commit_sha');
  // The fingerprint set is identity and content digest alone: expiry does not change who is resident.
  assert.deepEqual(material.resident, [`${wikiCitation(overdueResident.vault_id, overdueResident.page_id)}#${overdueResident.content_sha256}`]);
  assert.deepEqual(routerWikiCitations(f.ledger.wiki, f.projectId), material.resident);
  assert.ok(!material.resident.includes(`${wikiCitation(overdue.vault_id, overdue.page_id)}#${overdue.content_sha256}`), '过期的按需页进目录，不进常驻');
});

test('a frozen round marks the overdue page and keeps a page inside its window unmarked', async (t) => {
  const f = fixture(t);
  await seed(f, 'global/overdue.md', { title: '过期巡检', review_after: '2020-01-01', summary: '早就该复核' }, '# 过期巡检');
  await seed(f, 'global/fresh.md', { title: '新规矩', review_after: '2099-01-01', summary: '还早' }, '# 新规矩');
  const limits = { entryBytes: 4096, briefBytes: 32768, snapshotBytes: 16384 };
  const round = await routerWiki(f.ledger.wiki, { projectId: f.projectId, today: '2027-01-01' }, limits);
  assert.match(round.sections, /过期巡检[^\n]*\[待复核\]/);
  assert.doesNotMatch(round.sections, /新规矩[^\n]*\[待复核\]/);
  // The page inside its window and the evergreen page are still handed over, just unmarked.
  assert.match(round.sections, /新规矩/);
});

test('ledger.recordHostVersion persists into setting table and detects upgrades', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-hostver-'));
  try {
    const ledger = openLedger(join(dir, 'ledger.db'));
    assert.equal(ledger.hostVersionState(), null);
    const first = ledger.recordHostVersion('0.1.860');
    assert.equal(first.current, '0.1.860');
    assert.equal(first.previous, null);
    assert.equal(first.upgraded, false);

    const same = ledger.recordHostVersion('0.1.860');
    assert.equal(same.upgraded, false);
    assert.equal(same.upgraded_at, first.upgraded_at);

    const next = ledger.recordHostVersion('0.1.861');
    assert.equal(next.current, '0.1.861');
    assert.equal(next.previous, '0.1.860');
    assert.equal(next.upgraded, true);

    const persisted = ledger.hostVersionState();
    assert.equal(persisted?.current, '0.1.861');
    assert.equal(persisted?.previous, '0.1.860');
    ledger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
