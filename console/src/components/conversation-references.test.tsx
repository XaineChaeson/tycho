// Guards where a message's reference badges lead: the page that holds the thing named, and
// inside that page the thing itself — a Wiki page's vault and page, a machine or a pool on the
// machines page — rather than one overview for each kind. A skill with no page of its own keeps
// a plain, unlinked badge.
import { expect, test } from 'vitest';
import { referencePath } from '@/components/conversation';
import type { ComposerReference } from '@shared/composer-references.ts';

const SKILL: ComposerReference = {
  kind: 'skill', id: 's1', ref_id: 's1', slug: 'deploy', title: 'Deploy', detail: '', origin: 'ledger', revision: 1, machine_id: null,
};
const KNOWLEDGE: ComposerReference = {
  kind: 'knowledge', id: 'k1', revision: 2, title: '部署规范', detail: '', scope: 'project', loading: 'resident',
};
const WIKI: ComposerReference = {
  kind: 'wiki', vault_id: 'v1', vault: '工程 Wiki', page_id: 'w1', path: 'ops/deploy.md', title: '部署手册',
  detail: '', commit: 'abc', indexed_commit: 'abc',
};
const TASK: ComposerReference = { kind: 'task', id: 't1', title: '部署到生产', state: 'running', detail: '' };
const MACHINE: ComposerReference = { kind: 'machine', id: 'gpu-01', name: 'gpu-01', pool_id: null, ephemeral: false, detail: '' };
const POOL: ComposerReference = { kind: 'pool', id: 'pool-1', name: '弹性池', detail: '' };

test('each badge leads to the object itself, not to its kind\'s overview', () => {
  expect(referencePath(SKILL)).toBe('/knowledge/entries/s1');
  expect(referencePath(KNOWLEDGE)).toBe('/knowledge/entries/k1');
  expect(referencePath(WIKI)).toBe('/knowledge?view=wiki&vault=v1&page=w1');
  expect(referencePath(TASK)).toBe('/task/t1');
  expect(referencePath(MACHINE)).toBe('/machines?machine=gpu-01');
  expect(referencePath(POOL)).toBe('/machines?pool=pool-1');
});

test('a skill that lives only on a machine has no page, and an identifier that needs escaping is escaped', () => {
  expect(referencePath({ ...SKILL, id: 'dir-deploy', origin: 'directory' })).toBeNull();
  expect(referencePath({ ...SKILL, id: 'machine-m2-deploy', origin: 'machine' })).toBeNull();
  expect(referencePath({ ...WIKI, vault_id: 'v/1', page_id: 'p 2' })).toBe('/knowledge?view=wiki&vault=v%2F1&page=p%202');
  expect(referencePath({ ...MACHINE, id: 'gpu 01' })).toBe('/machines?machine=gpu%2001');
});
