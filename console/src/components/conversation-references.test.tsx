// Guards where a message's reference badges lead: the page that holds the thing named, and
// inside that page the thing itself — a Wiki page's vault, page and fixed commit, a machine or a
// pool on the machines page, a knowledge entry at the revision the owner picked — rather than one
// overview for each kind. The link an id makes is the id the reader of the ledger can resolve: a
// ledger skill's badge opens its knowledge entry by `ref_id`, never by the `ledger:<编号>`
// catalogue identity, and a skill with no entry of its own keeps a plain, unlinked badge.
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { ItemView, referencePath } from '@/components/conversation';
import type { ComposerReference } from '@shared/composer-references.ts';

const SKILL: ComposerReference = {
  kind: 'skill', id: 's1', ref_id: 's1', slug: 'deploy', title: 'Deploy', detail: '', origin: 'ledger', revision: 1, machine_id: null,
};
// A ledger entry as the menu hands it over: the catalogue identity, and the entry id a Task's
// `skill_ids` takes — which is the one the entry page is addressed by.
const LEDGER_SKILL: ComposerReference = {
  kind: 'skill', id: 'ledger:01M8W66W1CBF6JN24XFHWRFZ5Q', ref_id: '01M8W66W1CBF6JN24XFHWRFZ5Q', slug: null,
  title: '发布检查', detail: '', origin: 'ledger', revision: 4, machine_id: null,
};
const DIRECTORY_SKILL: ComposerReference = {
  kind: 'skill', id: 'dir-deploy', ref_id: 'dir-deploy', slug: 'deploy', title: 'Deploy',
  detail: '', origin: 'directory', revision: null, machine_id: null,
};
const MACHINE_SKILL: ComposerReference = {
  kind: 'skill', id: 'machine:m2:deploy', ref_id: null, slug: 'deploy', title: 'Deploy',
  detail: '', origin: 'machine', revision: null, machine_id: 'm2',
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
  expect(referencePath(KNOWLEDGE)).toBe('/knowledge/entries/k1?revision=2');
  expect(referencePath(WIKI)).toBe('/knowledge?view=wiki&vault=v1&page=w1&commit=abc');
  expect(referencePath(TASK)).toBe('/task/t1');
  expect(referencePath(MACHINE)).toBe('/machines?machine=gpu-01');
  expect(referencePath(POOL)).toBe('/machines?pool=pool-1');
});

test('a ledger skill is addressed by its ref_id, and the revision the owner picked rides along', () => {
  // `/knowledge/entries/ledger:01M8…` is no page at all: the entry page takes the entry id.
  expect(referencePath(LEDGER_SKILL)).toBe('/knowledge/entries/01M8W66W1CBF6JN24XFHWRFZ5Q');
  expect(referencePath(KNOWLEDGE)).toBe('/knowledge/entries/k1?revision=2');
  expect(referencePath({ ...KNOWLEDGE, revision: 9 })).toBe('/knowledge/entries/k1?revision=9');
});

test('a skill with no entry of its own has no page, and an identifier that needs escaping is escaped', () => {
  // The host's own directory skills and a machine's are not ledger entries: there is nothing to
  // open, so the badge stays text.
  expect(referencePath(DIRECTORY_SKILL)).toBeNull();
  expect(referencePath(MACHINE_SKILL)).toBeNull();
  expect(referencePath({ ...WIKI, vault_id: 'v/1', page_id: 'p 2' })).toBe('/knowledge?view=wiki&vault=v%2F1&page=p%202&commit=abc');
  expect(referencePath({ ...MACHINE, id: 'gpu 01' })).toBe('/machines?machine=gpu%2001');
});

test('a Wiki badge carries the commit the project reads the page at, and none when there is no pin', () => {
  // The commit is the fixed version the Lead was given; without it the reader would show whatever
  // the index holds now. With nothing pinned and nothing published there is no fixed version to
  // name, so the address leaves the parameter out and the reader falls back to the current index.
  expect(referencePath({ ...WIKI, commit: null })).toBe('/knowledge?view=wiki&vault=v1&page=w1');
  expect(referencePath({ ...WIKI, commit: '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c' }))
    .toBe('/knowledge?view=wiki&vault=v1&page=w1&commit=9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c');
});

test('the badges themselves link the same way, and a machine-local skill stays plain text', () => {
  render(
    <MemoryRouter>
      <ItemView
        item={{
          key: 'in:m1',
          kind: 'mine',
          text: '看这几个',
          references: [LEDGER_SKILL, KNOWLEDGE, MACHINE_SKILL],
        }}
      />
    </MemoryRouter>,
  );

  const list = screen.getByRole('list', { name: '本条消息引用的东西' });

  // The ledger skill's badge is a link to its entry, spelled with the entry id and no prefix.
  const skillLink = within(list).getByRole('link', { name: /发布检查/ });
  expect(skillLink).toHaveAttribute('href', '/knowledge/entries/01M8W66W1CBF6JN24XFHWRFZ5Q');
  expect(skillLink).not.toHaveAttribute('href', expect.stringContaining('ledger:'));

  // The knowledge badge opens the entry at the revision the owner picked.
  expect(within(list).getByRole('link', { name: /部署规范/ }))
    .toHaveAttribute('href', '/knowledge/entries/k1?revision=2');

  // A machine-local skill has no page: it is text, with the machine in its name and its tooltip.
  const plain = within(list).getByTitle('skill deploy · machine m2');
  expect(plain.tagName).toBe('SPAN');
  expect(within(plain).queryByRole('link')).toBeNull();
  expect(plain).toHaveTextContent('Deploy · m2');
  expect(within(list).getAllByRole('link')).toHaveLength(2);
});
