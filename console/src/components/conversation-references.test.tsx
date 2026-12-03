// Guards where a message's reference badges lead: the page that holds the thing named, and
// inside that page the thing itself — a Wiki page's vault, page and fixed commit, a machine or a
// pool on the machines page, the host's own directory skill on the skills page — rather than one
// overview for each kind. The two things that no longer have a page of their own keep plain,
// unlinked badges: a reference persisted while the ledger held a SQLite knowledge entry, and a
// skill that lives only in one machine's own directory.
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { ItemView, referencePath } from '@/components/conversation';
import type { ComposerReference } from '@shared/composer-references.ts';

const LEDGER_SKILL: ComposerReference = {
  kind: 'skill', id: 'ledger:01M8W66W1CBF6JN24XFHWRFZ5Q', ref_id: '01M8W66W1CBF6JN24XFHWRFZ5Q', slug: null,
  title: '发布检查', detail: '', origin: 'ledger', revision: 4, machine_id: null,
};
const DIRECTORY_SKILL: ComposerReference = {
  kind: 'skill', id: 'host:deploy', ref_id: 'dir-deploy', slug: 'deploy', title: 'Deploy',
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
  detail: '', loading: 'resident', commit: 'abc', indexed_commit: 'abc',
};
const TASK: ComposerReference = { kind: 'task', id: 't1', title: '部署到生产', state: 'running', detail: '' };
const MACHINE: ComposerReference = { kind: 'machine', id: 'gpu-01', name: 'gpu-01', pool_id: null, ephemeral: false, detail: '' };
const POOL: ComposerReference = { kind: 'pool', id: 'pool-1', name: '弹性池', detail: '' };

test('each badge leads to the object itself, not to its kind\'s overview', () => {
  expect(referencePath(DIRECTORY_SKILL)).toBe('/skills?skill=deploy');
  expect(referencePath(WIKI)).toBe('/wiki?vault=v1&page=w1&commit=abc');
  expect(referencePath(TASK)).toBe('/task/t1');
  expect(referencePath(MACHINE)).toBe('/machines?machine=gpu-01');
  expect(referencePath(POOL)).toBe('/machines?pool=pool-1');
});

test('a badge for what has no page of its own leads nowhere', () => {
  // The SQLite knowledge entry the reference was persisted against is gone, and a ledger skill
  // was such an entry: neither has a page to open.
  expect(referencePath(LEDGER_SKILL)).toBeNull();
  expect(referencePath(KNOWLEDGE)).toBeNull();
  expect(referencePath(MACHINE_SKILL)).toBeNull();
});

test('an identifier that needs escaping is escaped', () => {
  expect(referencePath({ ...WIKI, vault_id: 'v/1', page_id: 'p 2' })).toBe('/wiki?vault=v%2F1&page=p%202&commit=abc');
  expect(referencePath({ ...DIRECTORY_SKILL, slug: 'a b' })).toBe('/skills?skill=a%20b');
  expect(referencePath({ ...MACHINE, id: 'gpu 01' })).toBe('/machines?machine=gpu%2001');
});

test('a Wiki badge carries the commit the project reads the page at, and none when there is no pin', () => {
  // The commit is the fixed version the Lead was given; without it the reader would show whatever
  // the index holds now. With nothing pinned and nothing published there is no fixed version to
  // name, so the address leaves the parameter out and the reader falls back to the current index.
  expect(referencePath({ ...WIKI, commit: null })).toBe('/wiki?vault=v1&page=w1');
  expect(referencePath({ ...WIKI, commit: '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c' }))
    .toBe('/wiki?vault=v1&page=w1&commit=9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c');
});

test('the badges themselves link the same way, and what has no page stays plain text', () => {
  render(
    <MemoryRouter>
      <ItemView
        item={{
          key: 'in:m1',
          kind: 'mine',
          text: '看这几个',
          references: [DIRECTORY_SKILL, KNOWLEDGE, MACHINE_SKILL],
        }}
      />
    </MemoryRouter>,
  );

  const list = screen.getByRole('list', { name: '本条消息引用的东西' });

  // The host's own directory skill is managed on the skills page, asked for it by slug.
  expect(within(list).getByRole('link', { name: /Deploy/ })).toHaveAttribute('href', '/skills?skill=deploy');

  // The knowledge badge and the machine-local skill have no page: they are text. The
  // machine-local one still says which machine it belongs to.
  expect(within(list).getByText('部署规范').tagName).toBe('SPAN');
  const plain = within(list).getByTitle('skill deploy · machine m2');
  expect(plain.tagName).toBe('SPAN');
  expect(within(plain).queryByRole('link')).toBeNull();
  expect(plain).toHaveTextContent('Deploy · m2');
  expect(within(list).getAllByRole('link')).toHaveLength(1);
});
