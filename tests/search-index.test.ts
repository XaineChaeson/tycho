// The old SQLite recall evaluation went away with the retired knowledge ledger. Without this file
// the hybrid tokenizer, the query coverage floor and the RRF merge that decide what Chinese Wiki
// search returns have no regression line at all: a tokenizer that stops splitting Latin identifiers
// or CJK runs, a floor that lets a coincidental shared word through, or a fusion that stops ordering
// by rank would make `ledger.wiki.searchPages` quietly answer with the wrong pages — and a reader
// would take that answer for "nothing there".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedPage } from './wiki-seed.ts';
import { fixture } from './helpers.ts';
import {
  FtsIndex, buildFtsOrQuery, defaultMinCoverage, rrfFuse, toFtsDocument, tokenCoverage, tokenizeForSearch,
} from '../service/search-index.ts';

test('tokenizeForSearch splits Latin identifiers and keeps CJK runs as overlapping bigrams', () => {
  assert.deepEqual(tokenizeForSearch(''), [], '空文本没有词');
  // A Latin identifier is kept whole and by its parts, so `dmob_10` is found either way.
  assert.deepEqual(new Set(tokenizeForSearch('dmob_10')), new Set(['dmob_10', 'dmob', '10']));
  assert.deepEqual([...new Set(tokenizeForSearch('内存限制'))].sort(), ['内存', '存限', '限制']);
  // A one-character CJK run has no bigram to keep: the character itself is the term.
  assert.deepEqual(tokenizeForSearch('中'), ['中']);
  const mixed = tokenizeForSearch('ClickHouse 内存限制 max_server_memory');
  for (const token of ['clickhouse', '内存', '存限', '限制', 'max_server_memory', 'server', 'memory']) {
    assert.ok(mixed.includes(token), `混合文本应分出 ${token}`);
  }
  // Tokens are deduplicated across runs.
  assert.equal(tokenizeForSearch('内存 内存').filter((token) => token === '内存').length, 1);
  // The FTS document is the same tokens, space separated, and a query is the same tokenization.
  assert.equal(toFtsDocument('dmob_10'), 'dmob_10 dmob 10');
  assert.equal(buildFtsOrQuery('内存限制'), '"内存" OR "存限" OR "限制"');
  assert.equal(buildFtsOrQuery('  '), '');
});

test('the coverage floor is strict for one term, half for two, and a third past that', () => {
  assert.equal(defaultMinCoverage([]), 1.0);
  assert.equal(defaultMinCoverage(tokenizeForSearch('内存')), 1.0);
  assert.equal(defaultMinCoverage(['内存', '限制']), 0.5);
  assert.equal(defaultMinCoverage(tokenizeForSearch('内存限制')), 0.34, '四个汉字分成三个二元词，只要三分之一的覆盖');
  assert.equal(defaultMinCoverage(['a', 'b', 'c', 'd']), 0.34);

  const doc = new Set(['内存', '存限', '限制']);
  assert.equal(tokenCoverage(['内存'], doc), 1);
  assert.equal(tokenCoverage(['内存', '存限', '限制', '缺失'], doc), 0.75);
  assert.equal(tokenCoverage(['缺失'], doc), 0);
  assert.equal(tokenCoverage([], doc), 0, '没有查询词不是全覆盖，而是没有覆盖');
});

test('rrfFuse ranks an id several lists name above one a single list names', () => {
  const fused = rrfFuse([['a', 'b'], ['b', 'c']]);
  assert.ok(fused.get('b')! > fused.get('a')!, '两条榜都点名的排在只被一条点名的前面');
  assert.ok(fused.get('b')! > fused.get('c')!);
  assert.ok(fused.get('a')! > fused.get('c')!, '同分时名次靠前的略高');
  assert.equal(rrfFuse([], 60).size, 0);
  // k decides how fast a rank's weight falls: a smaller k spreads two ranks further apart.
  const spread = (k: number) => rrfFuse([['a', 'b']], k).get('a')! - rrfFuse([['a', 'b']], k).get('b')!;
  assert.ok(spread(1) > spread(100));
});

test('FtsIndex merges FTS rank with coverage and drops a near miss below the floor', () => {
  const index = new FtsIndex();
  index.upsert({ id: 'A', title: 'ClickHouse 内存限制', subtitle: '', body: 'max_server_memory_usage 要小于容器内存上限。', phrases: [] });
  index.upsert({ id: 'B', title: '内存使用率巡检', subtitle: '', body: '看内存使用率曲线。', phrases: [] });
  index.upsert({ id: 'C', title: 'dmob_10 十档盘口', subtitle: '', body: '价量交替 Schema。', phrases: [] });

  const hits = index.search('内存限制');
  assert.deepEqual(hits.map((hit) => hit.id), ['A'], '只共享一个二元词的近似页被覆盖率下限挡掉');
  assert.equal(hits[0]!.coverage, 1, '整词命中的覆盖是满的');
  // It was the floor that dropped B, not the FTS match: below the floor it comes back under A.
  const loose = index.search('内存限制', { minCoverage: 0 });
  assert.deepEqual(loose.map((hit) => hit.id), ['A', 'B']);
  assert.ok(loose[0]!.coverage > loose[1]!.coverage);
  // Latin identifiers are found whole and by their split parts.
  assert.deepEqual(index.search('dmob_10').map((hit) => hit.id), ['C']);
  assert.deepEqual(index.search('dmob').map((hit) => hit.id), ['C']);
  // allowedIds is the project gate: a page outside it is never returned.
  assert.deepEqual(index.search('内存限制', { allowedIds: new Set(['C']) }), []);
  index.remove('A');
  assert.deepEqual(index.search('内存限制'), []);
  index.rebuild([{ id: 'A', title: 'ClickHouse 内存限制', subtitle: '', body: '', phrases: [] }]);
  assert.deepEqual(index.search('内存限制').map((hit) => hit.id), ['A']);
  index.close();
});

test('searchPages finds a mixed CJK/Latin Wiki page and refuses a close negative on the coverage floor', async (t) => {
  const f = fixture(t);
  const target = await seedPage(f, {
    title: 'ClickHouse 内存限制',
    when_to_use: '排查容器内存上限时',
    body: '# ClickHouse 内存限制\n\nmax_server_memory_usage 要小于容器内存上限，否则会被 OOM 杀掉。',
  });
  await seedPage(f, {
    title: '内存使用率巡检',
    body: '# 内存使用率巡检\n\n看内存使用率曲线，和上限无关。',
  });
  const page = await f.ledger.wiki.readPage(target.vault_id, target.page_id);

  const hits = f.ledger.wiki.searchPages({ query: '内存限制', projectId: f.projectId });
  assert.deepEqual(hits.map((hit) => hit.page_id), [page.page_id], '四个汉字整词命中，只共享「内存」的近似页不出现');
  assert.equal(hits[0]!.coverage, 1);
  // A mixed identifier + CJK query still reaches the page whose identifier lives in its title.
  const mixed = f.ledger.wiki.searchPages({ query: 'ClickHouse 内存限制', projectId: f.projectId });
  assert.deepEqual(mixed.map((hit) => hit.page_id), [page.page_id]);
  // A query no page answers is an empty result, never an error or a fallback.
  assert.deepEqual(f.ledger.wiki.searchPages({ query: '量子退火调度', projectId: f.projectId }), []);
});
