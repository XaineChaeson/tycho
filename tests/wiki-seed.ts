// What the tests that need knowledge in force share: one owner-written Wiki page in a vault the
// project may read, and the identities a proposal carries. There is one knowledge store now, so a
// card is a page, its revision is a Git commit, and its "when to use" is the page's summary.
import { createHash } from 'node:crypto';
import type { Ctx } from '../service/db.ts';
import type { Account } from '../runner/snapshot.ts';
import { slugifyWikiHeading, wikiCitation, type WikiLoading, type WikiPage, type WikiPageStatus, type WikiProposal, type WikiVault } from '../shared/wiki.ts';
import { content, type Fixture } from './helpers.ts';

export const OWNER: Ctx = { actor: 'user' };
// Who asks for a Wiki write, and through which entrance, as `proposeUpdate` names them.
export interface Author { proposed_by: string; source: string }
export const OWNER_SAYS: Author = { proposed_by: 'user', source: 'console' };
export const MCP: Author = { proposed_by: '外部会话', source: 'mcp' };
export const WHY = '要转方向时先分解差距再决定：三次反例，边界是性能类问题。';
export const EVIDENCE = '对话 TY 会话 jsonl L12607：「原型收益不到 20% 就放弃」。';
// The account a gate round runs as, and the verdict that passed it.
export const GATE: Account = { id: 'g1', name: 'g1', executor: 'claude', tiers: { light: content('{"model":"m"}'), standard: content('{"model":"m"}') } };
export const PASS = { result: 'pass', reason: '证据撑得住' };

export interface PageSeed {
  path?: string;
  title?: string;
  // The card's "when to use". `when_to_use` is the frontmatter spelling of a page's summary.
  when_to_use?: string;
  body?: string;
  // The projects the page is for. Absent or null is the shared page every project reads.
  project_ids?: string[] | null;
  loading?: WikiLoading;
  machines?: string[];
  search_phrases?: string[];
  status?: WikiPageStatus;
  owner?: string;
  scope?: string;
  id?: string;
}

// The Markdown one card becomes: the same frontmatter keys a card used, under the page's names.
export function pageMarkdown(seed: PageSeed = {}): string {
  const fields: Record<string, unknown> = {
    ...(seed.id === undefined ? {} : { id: seed.id }),
    ...(seed.title === undefined ? {} : { title: seed.title }),
    ...(seed.when_to_use === undefined ? {} : { when_to_use: seed.when_to_use }),
    ...(seed.loading === undefined ? {} : { loading: seed.loading }),
    ...(seed.project_ids === null || seed.project_ids === undefined ? {} : { projects: seed.project_ids }),
    ...(seed.machines === undefined ? {} : { machines: seed.machines }),
    ...(seed.search_phrases === undefined ? {} : { search_phrases: seed.search_phrases }),
    ...(seed.status === undefined ? {} : { status: seed.status }),
    ...(seed.owner === undefined ? {} : { owner: seed.owner }),
    ...(seed.scope === undefined ? {} : { scope: seed.scope }),
  };
  const yaml = Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
  return `---\n${yaml}\n---\n\n${seed.body ?? '# ' + (seed.title ?? '结论')}\n`;
}

// Where a card lives: a project's own room when it is one project's, the shared directory when
// every project reads it. A caller that names a path keeps it.
export function pagePath(seed: PageSeed): string {
  if (seed.path !== undefined) return seed.path;
  const title = seed.title ?? '结论';
  const slug = slugifyWikiHeading(title);
  const stem = slug === 'section' ? createHash('sha256').update(title).digest('hex').slice(0, 12) : slug;
  const project = seed.project_ids?.length === 1 ? seed.project_ids[0]! : null;
  return `${project === null ? 'global' : `projects/${project}`}/${stem}.md`;
}

export function defaultVault(f: Fixture): Promise<WikiVault> {
  return f.ledger.wiki.ensureDefaultVault();
}

// A vault whose writes wait for review, whatever the service's own default is. A new vault now
// commits straight away (the owner asked for that, with one-click revert behind it), so a test
// about approval says so itself instead of inheriting a default it is not about. The own-room rule
// `ensureDefaultVault` writes follows the default, so it is put back as well: these vaults behave
// exactly as they did before that default changed.
export async function proposeVault(f: Fixture): Promise<WikiVault> {
  const vault = await defaultVault(f);
  return f.ledger.wiki.updateVault(vault.id, {
    defaultWritePolicy: 'propose',
    writeRules: (vault.writeRules ?? []).map((rule) => ({ ...rule, policy: 'propose' as const })),
  }, OWNER);
}

// One card, as the owner writes it. A page the vault's policy holds for review is approved in the
// same call, so the caller gets a page in force; rewriting a card it already wrote compares against
// what is published now, so it is an edit rather than a stale snapshot.
export async function seedPage(f: Fixture, seed: PageSeed = {}, author: Author = OWNER_SAYS): Promise<WikiProposal> {
  const wiki = f.ledger.wiki;
  const vault = await defaultVault(f);
  const path = pagePath(seed);
  const project = seed.project_ids?.length === 1 ? seed.project_ids[0]! : null;
  const current = await wiki.readPage(vault.id, path).catch(() => undefined);
  const submitted = await wiki.proposeUpdate({
    vault_id: vault.id, ...(project === null ? {} : { project_id: project }), path,
    new_content: pageMarkdown(seed), proposed_by: author.proposed_by, source: author.source, rationale: WHY,
    base_commit: wiki.getVault(vault.id).published_commit,
    base_mutation_version: current?.mutation_version ?? 0,
    ...(current === undefined ? {} : { base_content_sha256: current.content_sha256 }),
  }, OWNER);
  return submitted.status === 'pending' ? (await wiki.decideProposal(submitted.id, { action: 'approve' }, OWNER)).proposal : submitted;
}

// The page itself, for a caller that asserts on its body, loading or version.
export async function ownerPageIn(f: Fixture, seed: PageSeed = {}): Promise<WikiPage> {
  const proposal = await seedPage(f, seed);
  return f.ledger.wiki.readPage(proposal.vault_id, proposal.page_id);
}

// The page in force, named the way a reference names it: `wiki:<vault>/<page id>@<content digest>`.
export async function ownerPage(f: Fixture, seed: PageSeed = {}): Promise<string> {
  const page = await ownerPageIn(f, seed);
  return wikiCitation(page.vault_id, page.page_id, page.content_sha256);
}
