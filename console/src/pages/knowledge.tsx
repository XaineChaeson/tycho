// The knowledge page (docs/design/knowledge-and-skills.md §3), in five parts told apart by the
// address: what waits for the owner (a change to agree to, what took effect while the owner was
// away, old rulings that were not carried over), the unified catalog of entries and native skills,
// the effective-context budget preview, every proposal, and how knowledge MCP clients connect.
// An entry of the owner's own is written from any of them.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, CircleCheck, Download, FileUp, FolderSync, GitBranch, KeyRound, Plus, RefreshCw, Search, Server, ShieldCheck, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import {
  GLOBAL_LABEL, GRANTS, GRANT_LABELS, OWNER_REASON_LABELS, PROPOSAL_STATE_LABELS, SOURCE_LABELS,
  type Grant,
} from '@shared/knowledge.ts';
import { t as tr } from '@shared/i18n.ts';
import { Callout, Card, Chevron, CopyButton, Dot, Empty, Field, Mono, Note, Problem, Rows, SectionTitle, Time } from '@/components/bits';
import {
  BLANK_CANDIDATE, OwnerChangeForm, ROW_LINK, RetireDialog, changeSummary, entryPath, outputsScope, proposalPath,
  useKnowledgeAction,
} from '@/components/knowledge-bits';
import { KnowledgeCatalog } from '@/components/knowledge-catalog';
import { KnowledgeEffectivePanel } from '@/components/knowledge-effective';
import { KnowledgeWikiPanel } from '@/components/knowledge-wiki';
import { SkillSourcesPanel, SkillSourcesQuickBar } from '@/components/skill-sources-panel';
import { PageBar, PageBody, PageLead, PageTabs } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox, Choice } from '@/components/ui/checkbox';
import { Confirm, Sheet, SheetContent } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { api, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { isActiveMachine } from '@/lib/machines';
import { accountsQuery, dotfilesBoundaryQuery, KNOWLEDGE, knowledgeQuery } from '@/lib/queries';
import type { EntryReport, KnowledgeClient, KnowledgeEntry, KnowledgeImportReport, KnowledgePage as Page, KnowledgeProposalRow, LegacyDecision } from '@/lib/types';
import { cn } from '@/lib/utils';

const VIEWS = ['pending', 'entries', 'effective', 'wiki', 'proposals', 'access'] as const;
type View = (typeof VIEWS)[number];
const isView = (value: string | null): value is View => value !== null && (VIEWS as readonly string[]).includes(value);

const shownChange = (row: KnowledgeProposalRow) => row.final ?? row.change;
const evidenceText = (row: KnowledgeProposalRow): string => tr('know.list.evidenceCount', { total: row.evidence_count, verified: row.verified_count });
const sourceText = (row: KnowledgeProposalRow): string => `${SOURCE_LABELS[row.source] ?? row.source} · ${row.proposed_by}`;

function Awaiting({ page }: { page: Page }) {
  const { t } = useI18n();
  if (!page.awaiting.length) return null;
  return (
    <section aria-label={t('know.pending.awaitingTitle')}>
      <SectionTitle count={page.awaiting.length} action={<Badge tone="waiting">{t('know.pending.blockingBadge')}</Badge>}>{t('know.pending.awaitingTitle')}</SectionTitle>
      <Note className="-mt-1 mb-2 text-xs">{t('know.pending.awaitingNote')}</Note>
      <Rows className="border-waiting-border">
        <ul className="divide-y divide-waiting-border">
          {page.awaiting.map((row) => (
            <li key={row.id}>
              <Link to={proposalPath(row.id)} className={cn(ROW_LINK, 'flex items-start gap-2 py-3')}>
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold wrap-anywhere">{changeSummary(shownChange(row), page.entries)}</span>
                  {row.owner_reasons.map((reason) => <span key={reason} className="mt-1 block text-waiting-foreground wrap-anywhere">{OWNER_REASON_LABELS[reason]}</span>)}
                  <span className="mt-1 block text-xs text-muted-foreground wrap-anywhere">{`${outputsScope(page, shownChange(row))} · ${sourceText(row)} · ${evidenceText(row)}`}</span>
                </span>
                <Chevron className="mt-0.5" />
              </Link>
            </li>
          ))}
        </ul>
      </Rows>
    </section>
  );
}

// The entry a change in force wrote, when it wrote exactly one: what 直接改 and 退役 act on.
function soleEntry(row: KnowledgeProposalRow, entries: readonly KnowledgeEntry[]): KnowledgeEntry | undefined {
  const outputs = shownChange(row).outputs;
  if (outputs.length !== 1) return undefined;
  const id = outputs[0]!.knowledge_id ?? outputs[0]!.revises;
  return id === null ? undefined : entries.find((each) => each.id === id);
}

function ReviewRow({ row, page }: { row: KnowledgeProposalRow; page: Page }) {
  const { t } = useI18n();
  const action = useKnowledgeAction();
  const [retiring, setRetiring] = useState(false);
  const summary = changeSummary(shownChange(row), page.entries);
  const entry = soleEntry(row, page.entries);
  const live = entry?.state === 'active' ? entry : undefined;
  return (
    <li aria-label={summary} className="px-3.5 py-3">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-[min(100%,18rem)] flex-1 text-sm">
          <Link to={proposalPath(row.id)} className="font-semibold wrap-anywhere">{summary}</Link>
          <p className="mt-1 text-xs text-muted-foreground wrap-anywhere">
            {`${outputsScope(page, shownChange(row))} · ${sourceText(row)} · ${evidenceText(row)} · `}
            <Time at={row.published_at} prefix={t('know.pending.publishedPrefix')} />
          </p>
          {row.gate ? <p className="mt-1 text-xs text-muted-foreground wrap-anywhere">{t('know.pending.gateReason', { reason: row.gate.reason })}</p> : null}
        </div>
        <div className="flex flex-none flex-wrap items-center gap-1.5">
          <Button size="sm" disabled={action.busy} onClick={() => void action.run(() => post(`/api/knowledge/proposals/${encodeURIComponent(row.id)}/review`))}>{t('know.markReviewed')}</Button>
          {live ? (
            <>
              <Button size="sm" asChild><Link to={`${entryPath(live.id)}?edit=1`}>{t('know.entry.directEdit')}</Link></Button>
              <Button size="sm" variant="danger" disabled={action.busy} onClick={() => setRetiring(true)}>{t('know.pending.retire')}</Button>
            </>
          ) : shownChange(row).outputs.length > 1 ? (
            <Button size="sm" asChild><Link to={proposalPath(row.id)}>{t('know.pending.handleOnProposal')}</Link></Button>
          ) : null}
        </div>
      </div>
      {action.error ? <Problem role="alert" className="mt-2">{action.error}</Problem> : null}
      {/* Against the revision on the page: one published meanwhile is refused. */}
      {retiring && live ? <RetireDialog entry={live} onClose={() => setRetiring(false)} /> : null}
    </li>
  );
}

function ToReview({ page }: { page: Page }) {
  const { t } = useI18n();
  const action = useKnowledgeAction();
  if (!page.to_review.length) return null;
  return (
    <section aria-label={t('know.pending.toReviewAria')}>
      <SectionTitle
        count={page.to_review.length}
        action={(
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="plain">{t('know.pending.autoPublishedBadge')}</Badge>
            <Button
              size="sm"
              disabled={action.busy}
              onClick={() => void action.run(() => post('/api/knowledge/proposals/review-all'))}
            >
              {action.busy ? t('know.pending.processing') : t('know.pending.markAllReviewed')}
            </Button>
          </div>
        )}
      >
        {t('know.pending.toReviewTitle')}
      </SectionTitle>
      <Note className="-mt-1 mb-2 text-xs">{t('know.pending.toReviewNote')}</Note>
      {action.error ? <Problem role="alert" className="mb-2">{action.error}</Problem> : null}
      <Rows>
        <ul className="divide-y divide-border">{page.to_review.map((row) => <ReviewRow key={row.id} row={row} page={page} />)}</ul>
      </Rows>
    </section>
  );
}

// The old rulings the upgrade could not carry over (project-sessions §6): nothing reads them any
// more, so they are put where the owner sees them, with why, instead of sitting unseen.
function Legacy({ page }: { page: Page }) {
  const { t } = useI18n();
  if (!page.legacy.length) return null;
  const projectName = (id: string) => page.projects.find((project) => project.id === id)?.name ?? id;
  const scope = (row: LegacyDecision) => (row.project_id === null ? GLOBAL_LABEL : t('know.pending.legacyProjectScope', { name: projectName(row.project_id) }));
  const title = t('know.pending.legacyTitle', { count: page.legacy.length });
  return (
    <Callout tone="waiting" role="region" aria-label={title} title={title}>
      <Note className="mt-1 text-xs">{t('know.pending.legacyNote')}</Note>
      <ul className="mt-2.5 divide-y divide-waiting-border border-t border-waiting-border">
        {page.legacy.map((row) => (
          <li key={row.id} aria-label={row.text} className="py-2.5 last:pb-0">
            <span className="block font-semibold whitespace-pre-wrap wrap-anywhere">{row.text}</span>
            <span className="mt-1 block text-xs text-muted-foreground wrap-anywhere">
              {scope(row)}{t('know.pending.legacyRecordedMid')}<Time at={row.created_at} />
            </span>
            <span className="mt-1 block text-waiting-foreground wrap-anywhere">
              {row.problem === null ? t('know.pending.legacyPendingRetry') : t('know.pending.legacyProblem', { problem: row.problem })}
            </span>
          </li>
        ))}
      </ul>
    </Callout>
  );
}

function Pending({ page }: { page: Page }) {
  const { t } = useI18n();
  const nothing = !page.awaiting.length && !page.to_review.length && !page.legacy.length;
  return (
    <>
      <PageLead>{t('know.pending.lead')}</PageLead>
      {nothing ? (
        <Empty icon={<CircleCheck />} title={t('know.pending.emptyTitle')}>{t('know.pending.emptyBody')}</Empty>
      ) : (
        <div className="grid grid-cols-1 gap-8">
          <div aria-label={t('know.pending.summaryAria')} className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface/60 px-3.5 py-2.5 text-xs">
            {page.awaiting.length > 0 ? (
              <Badge tone="waiting">{t('know.pending.blockingSummary', { count: page.awaiting.length })}</Badge>
            ) : (
              <Badge tone="success">{t('know.pending.noBlocking')}</Badge>
            )}
            {page.to_review.length > 0 ? (
              <Badge tone="plain">{t('know.pending.nonBlockingSummary', { count: page.to_review.length })}</Badge>
            ) : null}
            {page.legacy.length > 0 ? (
              <Badge tone="waiting">{t('know.pending.legacySummary', { count: page.legacy.length })}</Badge>
            ) : null}
          </div>
          <Awaiting page={page} />
          <ToReview page={page} />
          <Legacy page={page} />
        </div>
      )}
    </>
  );
}

function Proposals({ page }: { page: Page }) {
  const { t } = useI18n();
  return (
    <section aria-label={t('know.tabs.proposals')}>
      <PageLead>{t('know.proposals.lead')}</PageLead>
      {page.proposals.length ? (
        <Rows>
          <ul className="divide-y divide-border">
            {page.proposals.map((row) => (
              <li key={row.id}>
                <Link to={proposalPath(row.id)} className={ROW_LINK}>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <Badge tone={row.state === 'awaiting_owner' ? 'waiting' : row.state === 'gating' ? 'running' : 'ended'}>{PROPOSAL_STATE_LABELS[row.state]}</Badge>
                    <span className="min-w-0 font-medium wrap-anywhere">{changeSummary(shownChange(row), page.entries)}</span>
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground wrap-anywhere">
                    {`${sourceText(row)} · ${evidenceText(row)} · `}
                    <Time at={row.created_at} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Rows>
      ) : <Empty title={t('know.proposals.empty')} />}
    </section>
  );
}

function SkillDirectoryCard({ dir }: { dir: string | undefined }) {
  const { t } = useI18n();
  return (
    <Card aria-label={t('know.access.skillDirAria')} className="px-4 py-3.5">
      <div className="flex flex-col gap-3 shell:flex-row shell:items-center shell:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex size-9 flex-none items-center justify-center rounded-lg bg-brand-soft text-brand-foreground" aria-hidden="true">
            <FolderSync className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">{t('know.access.skillDirTitle')}</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('know.access.skillDirDescBefore')}<Mono>{t('know.access.skillDirPathPattern')}</Mono>{t('know.access.skillDirDescAfter')}
            </p>
          </div>
        </div>
        {dir ? (
          <div className="flex max-w-full flex-none items-center gap-1.5 rounded-lg border border-border bg-code py-1 pr-1.5 pl-3">
            <Mono className="truncate text-xs">{dir}</Mono>
            <CopyButton value={dir} />
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function ClientRow({ client, onRotated }: { client: KnowledgeClient; onRotated: (rotated: { name: string; token: string }) => void }) {
  const { t } = useI18n();
  const action = useKnowledgeAction();
  const [token, setToken] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const revoked = client.revoked_at !== null;
  const path = `/api/knowledge/clients/${encodeURIComponent(client.id)}`;
  return (
    <li aria-label={client.name} className="px-3.5 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={cn('font-semibold wrap-anywhere', revoked && 'text-muted-foreground')}>{client.name}</span>
        <Mono>{client.executor}</Mono>
        {client.grants.map((grant) => <Badge key={grant} tone="plain">{GRANT_LABELS[grant] ?? grant}</Badge>)}
        {revoked ? <Badge tone="ended">{t('know.access.revokedPrefix')}<Time at={client.revoked_at} /></Badge> : null}
        <Time at={client.created_at} prefix={t('know.access.issuedPrefix')} className="text-xs text-faint" />
        {typeof client.request_count === 'number' ? (
          <span className="text-xs text-faint tabular-nums">{t('know.access.requestCount', { count: client.request_count })}</span>
        ) : null}
        {client.last_used_at ? (
          <Time at={client.last_used_at} prefix={t('know.access.lastUsedPrefix')} className="text-xs text-faint" />
        ) : typeof client.request_count === 'number' ? (
          <span className="text-xs text-faint">{t('know.access.neverUsed')}</span>
        ) : null}
        {revoked ? null : (
          <span className="ml-auto flex flex-none items-center gap-0.5">
            {token ? null : (
              <Button type="button" size="sm" variant="ghost" disabled={action.busy} onClick={() => void action.run(() => api<{ token: string }>(`${path}/token`), (answer) => setToken(answer.token))}>{t('know.access.showToken')}</Button>
            )}
            <Button type="button" size="sm" variant="ghost" disabled={action.busy} onClick={() => { action.clear(); setConfirmRotate(true); }}>
              <KeyRound className="size-3.5" aria-hidden="true" />
              {t('know.access.rotate')}
            </Button>
            <Button type="button" size="sm" variant="danger" disabled={action.busy} onClick={() => { action.clear(); setConfirmRevoke(true); }}>{t('know.access.revoke')}</Button>
          </span>
        )}
      </div>
      {token && !revoked ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Mono>{token}</Mono>
          <CopyButton value={token} />
          <Button type="button" size="sm" variant="ghost" onClick={() => setToken(null)}>{t('know.access.hideToken')}</Button>
        </div>
      ) : null}
      {action.error && !confirmRevoke && !confirmRotate ? <Problem role="alert" className="mt-2">{action.error}</Problem> : null}
      <Confirm
        open={confirmRotate}
        title={t('know.access.rotateConfirmTitle', { name: client.name })}
        description={t('know.access.rotateConfirmDesc')}
        confirm={t('know.access.rotateConfirmBtn')}
        busy={action.busy}
        error={confirmRotate ? action.error : null}
        onConfirm={() => void action.run(
          () => post<{ token: string }>(`${path}/rotate`),
          (answer) => {
            setToken(answer.token);
            setConfirmRotate(false);
            onRotated({ name: client.name, token: answer.token });
          },
        )}
        onCancel={() => { setConfirmRotate(false); action.clear(); }}
      />
      <Confirm
        open={confirmRevoke}
        title={t('know.access.revokeConfirmTitle', { name: client.name })}
        description={t('know.access.revokeConfirmDesc')}
        confirm={t('know.access.revokeConfirmBtn', { name: client.name })}
        busy={action.busy}
        error={confirmRevoke ? action.error : null}
        onConfirm={() => void action.run(() => post(`${path}/revoke`), () => { setToken(null); setConfirmRevoke(false); })}
        onCancel={() => { setConfirmRevoke(false); action.clear(); }}
      />
    </li>
  );
}

// A new client: who it is, which executor it runs, what it may do. It is there while it is mounted.
function IssueSheet({ executors, onIssued, onClose }: { executors: readonly string[]; onIssued: (issued: { name: string; token: string }) => void; onClose: () => void }) {
  const { t } = useI18n();
  const action = useKnowledgeAction();
  const [name, setName] = useState('');
  const [executor, setExecutor] = useState('');
  const [grants, setGrants] = useState<Grant[]>(['read']);
  const issue = () => action.run(
    // In the order the grants are declared, whatever order they were ticked in.
    () => post<{ client: KnowledgeClient; token: string }>('/api/knowledge/clients', { name: name.trim(), executor, grants: GRANTS.filter((grant) => grants.includes(grant)) }),
    (answer) => onIssued({ name: answer.client.name, token: answer.token }),
  );
  return (
    <Sheet open onOpenChange={(open) => { if (!open && !action.busy) onClose(); }}>
      <SheetContent
        title={t('know.access.issueBtn')}
        footer={(
          <>
            <Button variant="primary" disabled={action.busy || !name.trim() || !executor || grants.length === 0} onClick={() => void issue()}>{action.busy ? t('know.access.issuing') : t('know.access.issue')}</Button>
            <Button variant="ghost" disabled={action.busy} onClick={onClose}>{t('common.cancel')}</Button>
          </>
        )}
      >
        <div className="grid grid-cols-1 gap-4">
          <Field label={t('know.field.name')}>
            <Input aria-label={t('know.access.clientNameAria')} placeholder={t('know.access.clientNamePlaceholder')} value={name} disabled={action.busy} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label={t('know.access.executor')}>
            <Select aria-label={t('know.access.executor')} wrapperClassName="flex" value={executor} disabled={action.busy} onChange={(event) => setExecutor(event.target.value)}>
              <Option value="" disabled>{t('know.access.executorPlaceholder')}</Option>
              {executors.map((each) => <Option key={each} value={each}>{each}</Option>)}
            </Select>
          </Field>
          <Field label={t('know.access.grants')}>
            <div className="flex flex-wrap gap-x-5">
              {GRANTS.map((grant) => (
                <Choice key={grant}>
                  <Checkbox
                    checked={grants.includes(grant)}
                    disabled={action.busy}
                    onChange={(event) => setGrants(event.target.checked ? [...grants, grant] : grants.filter((each) => each !== grant))}
                  />
                  {GRANT_LABELS[grant]}
                </Choice>
              ))}
            </div>
          </Field>
          {action.error ? <Problem role="alert">{action.error}</Problem> : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

type SnippetMode = 'stdio' | 'http' | 'cli';

function Clients({ clients, executors, publicUrl }: { clients: readonly KnowledgeClient[]; executors: readonly string[]; publicUrl?: string | null }) {
  const { t } = useI18n();
  const [issuing, setIssuing] = useState(false);
  // The token just issued or rotated: shown once here, and after that only on asking for it by its row.
  const [issued, setIssued] = useState<{ name: string; token: string; rotated?: boolean } | null>(null);
  const [snippetMode, setSnippetMode] = useState<SnippetMode>('stdio');

  const localStreamUrl = 'http://127.0.0.1:4100/api/knowledge/mcp/stream';
  const nodeStreamUrl = publicUrl
    ? `${publicUrl.replace(/\/+$/, '')}/api/node/knowledge/mcp/stream`
    : '/api/node/knowledge/mcp/stream';

  const snippets = useMemo(() => {
    if (!issued) return null;
    const stdio = JSON.stringify({
      mcpServers: {
        'tycho-knowledge': {
          command: 'tycho',
          args: ['knowledge-mcp'],
          env: {
            TYCHO_KNOWLEDGE_TOKEN: issued.token,
          },
        },
      },
    }, null, 2);
    const http = JSON.stringify({
      mcpServers: {
        'tycho-knowledge': {
          type: 'http',
          url: localStreamUrl,
          headers: {
            Authorization: `Bearer ${issued.token}`,
          },
        },
      },
    }, null, 2);
    const cli = [
      `# Claude Code (local host)`,
      `claude mcp add --transport http tycho-knowledge ${localStreamUrl} --header "Authorization: Bearer ${issued.token}"`,
      ``,
      `# Codex / Gemini / DSH (Streamable HTTP JSON-RPC 2.0)`,
      `# URL: ${localStreamUrl}`,
      `# Header: Authorization: Bearer ${issued.token}`,
    ].join('\n');
    return { stdio, http, cli };
  }, [issued, localStreamUrl]);

  const activeSnippet = snippets ? snippets[snippetMode] : null;

  return (
    <section aria-label={t('know.access.mcpClientsAria')} className="grid gap-3">
      <SectionTitle action={<Button type="button" size="sm" onClick={() => setIssuing(true)}><Plus aria-hidden="true" />{t('know.access.issueBtn')}</Button>}>{t('know.access.mcpClientsTitle')}</SectionTitle>
      <Note className="-mt-2 text-xs">{t('know.access.mcpClientsNoteBefore')}<Mono>propose_learning</Mono>{t('know.access.mcpClientsNoteAfter')}</Note>

      <Card className="grid gap-2 px-4 py-3 text-xs">
        <div className="font-semibold text-foreground">{t('know.access.streamTitle')}</div>
        <p className="text-muted-foreground">{t('know.access.streamDesc')}</p>
        <div className="flex flex-wrap gap-3 pt-0.5">
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">{`${t('know.access.streamLocalUrl')}:`}</span>
            <Mono>{localStreamUrl}</Mono>
            <CopyButton value={localStreamUrl} />
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">{`${t('know.access.streamNodeUrl')}:`}</span>
            <Mono>{nodeStreamUrl}</Mono>
            <CopyButton value={nodeStreamUrl} />
          </div>
        </div>
      </Card>

      {issued ? (
        <Callout tone="waiting" role="status" className="grid gap-2">
          <p className="wrap-anywhere">
            {issued.rotated ? t('know.access.rotatedNotice', { name: issued.name }) : t('know.access.tokenFor', { name: issued.name })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Mono>{issued.token}</Mono>
            <CopyButton value={issued.token} />
          </div>
          {activeSnippet ? (
            <div className="grid gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div role="tablist" aria-label={t('know.access.mcpSnippetLabel')} className="flex flex-nowrap items-center gap-1 overflow-x-auto rounded-lg border border-border bg-surface/60 p-0.5 text-xs">
                  {([
                    ['stdio', t('know.access.snippetTabStdio')],
                    ['http', t('know.access.snippetTabHttp')],
                    ['cli', t('know.access.snippetTabCli')],
                  ] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      role="tab"
                      aria-selected={snippetMode === mode}
                      onClick={() => setSnippetMode(mode)}
                      className={cn(
                        'flex-none rounded-md px-2.5 py-1 font-medium transition-colors',
                        snippetMode === mode ? 'bg-raised text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <CopyButton value={activeSnippet} />
              </div>
              <pre className="overflow-x-auto rounded-md border border-border bg-card p-2.5 font-mono text-xs leading-relaxed text-foreground">{activeSnippet}</pre>
              {snippetMode === 'stdio' ? (
                <Note className="text-xs">{t('know.access.mcpNodeHintBefore')}<Mono>["knowledge-mcp", "--node"]</Mono>{t('know.access.mcpNodeHintAfter')}</Note>
              ) : null}
            </div>
          ) : null}
          <Note className="text-xs">{t('know.access.tokenOnceHint')}</Note>
          <div><Button type="button" size="sm" onClick={() => setIssued(null)}>{t('common.collapse')}</Button></div>
        </Callout>
      ) : null}
      {clients.length ? (
        <Rows>
          <ul className="divide-y divide-border">
            {clients.map((client) => (
              <ClientRow
                key={client.id}
                client={client}
                onRotated={(rotated) => setIssued({ ...rotated, rotated: true })}
              />
            ))}
          </ul>
        </Rows>
      ) : <Note>{t('know.access.noClients')}</Note>}
      {issuing ? <IssueSheet executors={executors} onIssued={(made) => { setIssued(made); setIssuing(false); }} onClose={() => setIssuing(false)} /> : null}
    </section>
  );
}

const ENTRY_STATE_META: Record<string, { labelKey: string; tone: 'success' | 'waiting' | 'failed' | 'plain' }> = {
  written: { labelKey: 'know.entryState.written', tone: 'success' },
  cleared: { labelKey: 'know.entryState.cleared', tone: 'plain' },
  unconfirmed: { labelKey: 'know.entryState.unconfirmed', tone: 'waiting' },
  covered: { labelKey: 'know.entryState.covered', tone: 'waiting' },
  occupied: { labelKey: 'know.entryState.occupied', tone: 'failed' },
  failed: { labelKey: 'know.entryState.failed', tone: 'failed' },
};

const NORMAL_ENTRY_STATES = new Set(['written', 'cleared']);
const REDUNDANT_CLEARED_NOTE = '没有要写的全局常驻知识'; // i18n-ignore

interface KnowledgeMachineTarget {
  id: string;
  label: string;
  isHost: boolean;
  connected: boolean;
  entry: EntryReport | null | undefined;
  localSkills: readonly { slug: string; name?: string | null; description?: string | null }[];
  issueCount: number;
  writtenCount: number;
}

function summarizeReport(report: EntryReport | null | undefined): { issueCount: number; writtenCount: number } {
  if (!report) return { issueCount: 0, writtenCount: 0 };
  let issueCount = 0;
  let writtenCount = 0;
  for (const item of report.executors) {
    if (!NORMAL_ENTRY_STATES.has(item.state)) issueCount += 1;
    if (item.state === 'written') writtenCount += 1;
  }
  return { issueCount, writtenCount };
}

type EntryRepairAction = 'coexist' | 'backup_takeover' | 'resync';

interface EntryRepairResponse {
  status: { executor: string; path: string; state: string; note?: string };
  backup_path?: string;
  report: EntryReport;
}

interface PendingRepairConfirm {
  executor: string;
  path: string;
  action: 'coexist' | 'backup_takeover';
}

const RESYNC_ENTRY_STATES = new Set(['failed', 'covered', 'unconfirmed']);

function repairConfirmCopy(targetLabel: string, pending: PendingRepairConfirm): { title: string; description: string; confirm: string; danger: boolean } {
  if (pending.action === 'coexist') {
    return {
      title: tr('know.repair.coexistTitle', { target: targetLabel, executor: pending.executor }),
      description: tr('know.repair.coexistDesc', { path: pending.path }),
      confirm: tr('know.repair.coexistConfirm'),
      danger: false,
    };
  }
  return {
    title: tr('know.repair.takeoverTitle', { target: targetLabel, executor: pending.executor }),
    description: tr('know.repair.takeoverDesc', { path: pending.path }),
    confirm: tr('know.repair.takeoverConfirm'),
    danger: true,
  };
}

function repairSuccessText(executor: string, action: EntryRepairAction, backupPath?: string): string {
  if (action === 'coexist') return tr('know.repair.coexistSuccess', { executor });
  if (action === 'backup_takeover') {
    return backupPath
      ? tr('know.repair.takeoverSuccessBackup', { executor, backupPath })
      : tr('know.repair.takeoverSuccess', { executor });
  }
  return tr('know.repair.resyncSuccess', { executor });
}

function EntryTable({
  targetId,
  targetLabel,
  online,
  report,
  onRepaired,
}: {
  targetId: string;
  targetLabel: string;
  online: boolean;
  report: EntryReport | null | undefined;
  onRepaired: () => void;
}) {
  const { t } = useI18n();
  const [pendingConfirm, setPendingConfirm] = useState<PendingRepairConfirm | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const targetRef = useRef(targetId);
  targetRef.current = targetId;

  useEffect(() => {
    setPendingConfirm(null);
    setBusyKey(null);
    setError(null);
    setNotice(null);
  }, [targetId]);

  const runRepair = async (executor: string, action: EntryRepairAction): Promise<void> => {
    if (busyKey !== null) return;
    const requestedTarget = targetId;
    setBusyKey(`${executor}:${action}`);
    setError(null);
    setNotice(null);
    try {
      const answer = await post<EntryRepairResponse>('/api/knowledge/entry/repair', {
        target: requestedTarget,
        executor,
        action,
      });
      onRepaired();
      if (targetRef.current === requestedTarget) {
        setPendingConfirm(null);
        setNotice(repairSuccessText(executor, action, answer.backup_path));
      }
    } catch (err) {
      if (targetRef.current === requestedTarget) {
        setError(messageOf(err));
      }
    } finally {
      if (targetRef.current === requestedTarget) {
        setBusyKey(null);
      }
    }
  };

  if (!report || report.executors.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border px-3.5 py-4 text-xs text-muted-foreground">
        {t('know.machine.noEntryReported')}
      </div>
    );
  }

  const isBusy = busyKey !== null;
  const confirmCopy = pendingConfirm ? repairConfirmCopy(targetLabel, pendingConfirm) : null;

  return (
    <div className="grid gap-2">
      {notice ? (
        <div
          role="status"
          className="flex items-start justify-between gap-2 rounded-lg border border-success-border bg-success-soft px-3 py-2 text-xs text-success-foreground"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">{notice}</span>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('know.dismissNotice')}
            className="-my-1 -mr-1 size-6 text-success-foreground hover:not-disabled:bg-success/15 hover:not-disabled:text-success-foreground"
            onClick={() => setNotice(null)}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      ) : null}
      {error && !pendingConfirm ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
      <ul className="divide-y divide-border/70 overflow-hidden rounded-lg border border-border bg-surface/40">
        {report.executors.map((item) => {
          const rawMeta = ENTRY_STATE_META[item.state];
          const meta = rawMeta ? { label: t(rawMeta.labelKey), tone: rawMeta.tone } : { label: item.state, tone: 'plain' as const };
          const abnormal = !NORMAL_ENTRY_STATES.has(item.state);
          const showNote = Boolean(item.note) && (abnormal || !(item.state === 'cleared' && item.note === REDUNDANT_CLEARED_NOTE));
          const isOccupied = item.state === 'occupied';
          const canResync = RESYNC_ENTRY_STATES.has(item.state);
          const hasActions = isOccupied || canResync;
          const stripText = showNote
            ? item.note
            : isOccupied
              ? t('know.machine.occupiedFallback')
              : canResync
                ? t('know.machine.resyncFallback')
                : null;
          return (
            <li key={item.executor} aria-label={item.executor} className="px-3.5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <Mono className="w-16 flex-none font-semibold text-foreground">{item.executor}</Mono>
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  <span title={item.path} className="truncate font-mono text-[11px] text-muted-foreground">{item.path}</span>
                  <CopyButton value={item.path} className="opacity-70 hover:opacity-100" />
                </div>
                <Badge tone={meta.tone} className="flex-none">{meta.label}</Badge>
              </div>
              {showNote || hasActions ? (
                <div
                  className={cn(
                    'mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-md px-2.5 py-1.5 text-xs',
                    meta.tone === 'failed'
                      ? 'bg-failed-soft/70 text-failed-foreground'
                      : meta.tone === 'waiting'
                        ? 'bg-waiting-soft/70 text-waiting-foreground'
                        : 'bg-hover/60 text-muted-foreground',
                  )}
                >
                  <p className="min-w-0 flex-1 wrap-anywhere">
                    {stripText}
                    {!online && hasActions ? (
                      <span className="ml-2 text-faint">{t('know.machine.offlineRepairHint')}</span>
                    ) : null}
                  </p>
                  {hasActions ? (
                    <div className="flex flex-none flex-wrap items-center gap-1.5">
                      {isOccupied ? (
                        <>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={!online || isBusy}
                            onClick={() => {
                              setError(null);
                              setPendingConfirm({ executor: item.executor, path: item.path, action: 'coexist' });
                            }}
                          >
                            {t('know.repair.coexistBtn')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!online || isBusy}
                            onClick={() => {
                              setError(null);
                              setPendingConfirm({ executor: item.executor, path: item.path, action: 'backup_takeover' });
                            }}
                          >
                            {t('know.repair.takeoverBtn')}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!online || isBusy}
                          onClick={() => void runRepair(item.executor, 'resync')}
                        >
                          {busyKey === `${item.executor}:resync` ? t('know.repair.resyncing') : t('know.repair.resyncBtn')}
                        </Button>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <Confirm
        open={pendingConfirm !== null}
        title={confirmCopy?.title ?? ''}
        description={confirmCopy?.description}
        confirm={confirmCopy?.confirm ?? ''}
        danger={confirmCopy?.danger ?? false}
        busy={isBusy}
        error={pendingConfirm ? error : null}
        onConfirm={() => {
          if (pendingConfirm) void runRepair(pendingConfirm.executor, pendingConfirm.action);
        }}
        onCancel={() => {
          setPendingConfirm(null);
          setError(null);
        }}
      />
    </div>
  );
}

function LocalSkillsPanel({ machineId, skills }: { machineId: string; skills: KnowledgeMachineTarget['localSkills'] }) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setQuery('');
    setExpanded(new Set());
  }, [machineId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter((skill) =>
      skill.slug.toLowerCase().includes(q)
      || (skill.name?.toLowerCase().includes(q) ?? false)
      || (skill.description?.toLowerCase().includes(q) ?? false),
    );
  }, [query, skills]);

  const allExpanded = filtered.length > 0 && filtered.every((skill) => expanded.has(skill.slug));
  const toggleAll = () => {
    if (allExpanded) {
      setExpanded(new Set());
    } else {
      setExpanded(new Set(filtered.map((skill) => skill.slug)));
    }
  };
  const toggleOne = (slug: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug); else next.add(slug);
      return next;
    });
  };

  return (
    <div className="grid gap-2.5 border-t border-border/70 pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h4 className="text-xs font-semibold text-foreground">{t('know.localSkills.title')}</h4>
          <span className="rounded-full bg-hover px-1.5 text-xs leading-[18px] font-medium text-muted-foreground tabular-nums">{skills.length}</span>
          <span className="hidden text-xs text-faint sm:inline">{t('know.localSkills.hint')}</span>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {skills.length >= 4 ? (
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
              <Input
                aria-label={t('know.localSkills.filterAria')}
                placeholder={t('know.localSkills.filterPlaceholder')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="h-7 w-40 pl-7 text-xs"
              />
            </div>
          ) : null}
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={toggleAll}>
            {allExpanded ? t('know.localSkills.collapseAll') : t('know.localSkills.expandAll')}
          </Button>
        </div>
      </div>
      {filtered.length > 0 ? (
        <ul className="max-h-[340px] divide-y divide-border/70 overflow-y-auto overscroll-contain rounded-lg border border-border bg-surface/40 text-xs">
          {filtered.map((skill) => {
            const open = expanded.has(skill.slug);
            return (
              <li key={skill.slug}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => toggleOne(skill.slug)}
                  className="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-hover/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <Mono className="font-semibold text-foreground">{skill.slug}</Mono>
                      {skill.name && skill.name !== skill.slug ? <span className="text-muted-foreground">{skill.name}</span> : null}
                    </div>
                    {skill.description ? (
                      <p className={cn('mt-0.5 text-muted-foreground wrap-anywhere', !open && 'line-clamp-1')}>
                        {skill.description}
                      </p>
                    ) : null}
                  </div>
                  {skill.description ? (
                    <ChevronDown
                      aria-hidden="true"
                      className={cn('mt-0.5 size-3.5 flex-none text-faint transition-transform duration-150 motion-reduce:transition-none', open && 'rotate-180')}
                    />
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">
          {t('know.localSkills.noMatch', { query })}
        </p>
      )}
    </div>
  );
}

type MachineKnowledgeFilter = 'all' | 'issues' | 'skills';

function MachineKnowledgeSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data } = useQuery({ ...accountsQuery, retry: false });
  const [filter, setFilter] = useState<MachineKnowledgeFilter>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const targets = useMemo<KnowledgeMachineTarget[]>(() => {
    if (!data) return [];
    const list: KnowledgeMachineTarget[] = [];
    if (data.host_entry) {
      const stats = summarizeReport(data.host_entry);
      list.push({
        id: '__host__',
        label: t('know.machine.hostLocal'),
        isHost: true,
        connected: true,
        entry: data.host_entry,
        localSkills: [],
        ...stats,
      });
    }
    for (const machine of data.machines.filter(isActiveMachine)) {
      const stats = summarizeReport(machine.node.entry);
      list.push({
        id: machine.uid,
        label: machine.id,
        isHost: false,
        connected: machine.node.connected,
        entry: machine.node.entry,
        localSkills: machine.node.local_skills ?? [],
        ...stats,
      });
    }
    return list;
  }, [data, t]);

  const issueTargetsCount = useMemo(() => targets.filter((each) => each.issueCount > 0).length, [targets]);
  const skillTargetsCount = useMemo(() => targets.filter((each) => each.localSkills.length > 0).length, [targets]);
  const totalIssues = useMemo(() => targets.reduce((sum, each) => sum + each.issueCount, 0), [targets]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return targets.filter((target) => {
      if (filter === 'issues' && target.issueCount === 0) return false;
      if (filter === 'skills' && target.localSkills.length === 0) return false;
      if (q && !target.label.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [targets, filter, query]);

  useEffect(() => {
    if (visible.length === 0) return;
    if (selectedId && visible.some((each) => each.id === selectedId)) return;
    const firstWithIssue = visible.find((each) => each.issueCount > 0);
    setSelectedId((firstWithIssue ?? visible[0]!).id);
  }, [visible, selectedId]);

  if (!data || targets.length === 0) return null;

  const selected = visible.find((each) => each.id === selectedId) ?? visible[0] ?? null;

  const handleRailKeyDown = (event: React.KeyboardEvent<HTMLUListElement>) => {
    if (visible.length <= 1) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const index = visible.findIndex((each) => each.id === selected?.id);
    const next = event.key === 'ArrowDown'
      ? visible[(index + 1 + visible.length) % visible.length]!
      : visible[(index - 1 + visible.length) % visible.length]!;
    setSelectedId(next.id);
  };

  return (
    <section id="machine-knowledge" aria-label={t('know.machine.sectionAria')} className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">{t('know.machine.sectionTitle')}</h2>
            <span className="rounded-full bg-hover px-1.5 text-xs leading-[18px] font-medium text-muted-foreground tabular-nums">{targets.length}</span>
            {totalIssues > 0
              ? <Badge tone="failed">{t('know.machine.issuesNeedAttention', { count: totalIssues })}</Badge>
              : <Badge tone="success">{t('know.machine.allHealthy')}</Badge>}
          </div>
          <Note className="mt-0.5 text-xs">{t('know.machine.sectionNote')}</Note>
        </div>
        {targets.length > 1 ? (
          <div role="group" aria-label={t('know.machine.filterGroupAria')} className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-surface/60 p-0.5 text-xs">
            {([
              ['all', t('know.machine.filterAll', { count: targets.length })],
              ['issues', t('know.machine.filterIssues', { count: issueTargetsCount })],
              ['skills', t('know.machine.filterSkills', { count: skillTargetsCount })],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  filter === key
                    ? 'bg-raised text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-1 items-start gap-4 shell:grid-cols-[232px_minmax(0,1fr)] wide:grid-cols-[268px_minmax(0,1fr)]">
        <aside aria-label={t('know.machine.railAria')} className="overflow-hidden rounded-xl bg-raised shadow-card shell:sticky shell:top-4">
          {targets.length > 4 ? (
            <div className="border-b border-border/70 p-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
                <Input
                  aria-label={t('know.machine.searchAria')}
                  placeholder={t('know.machine.searchPlaceholder')}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  className="h-8 pl-8 text-xs"
                />
              </div>
            </div>
          ) : null}
          {visible.length > 0 ? (
            <ul className="divide-y divide-border/60" onKeyDown={handleRailKeyDown}>
              {visible.map((target) => {
                const active = selected?.id === target.id;
                const dotTone = target.issueCount > 0 ? 'failed' : target.connected ? 'success' : 'waiting';
                const statusText = target.issueCount > 0
                  ? t('know.machine.statusIssues', { count: target.issueCount })
                  : target.writtenCount > 0
                    ? t('know.machine.statusWritten', { count: target.writtenCount })
                    : target.entry?.executors.length
                      ? t('know.machine.statusCleared')
                      : t('know.machine.statusUnreported');
                return (
                  <li key={target.id}>
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      aria-label={t('know.machine.selectAria', { label: target.label })}
                      onClick={() => setSelectedId(target.id)}
                      className={cn(
                        'relative flex w-full flex-col gap-1 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60',
                        active && 'bg-brand-soft/45 hover:bg-brand-soft/55',
                      )}
                    >
                      {active ? <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] rounded-r-full bg-primary" /> : null}
                      <div className="flex items-center gap-2">
                        <Dot tone={dotTone} />
                        <span className={cn('min-w-0 flex-1 truncate text-sm', active ? 'font-semibold text-foreground' : 'font-medium text-foreground')}>
                          {target.label}
                        </span>
                        {target.isHost ? <Badge tone="plain" className="text-[10px]">Host</Badge> : null}
                      </div>
                      <div className="flex items-center justify-between gap-2 pl-4 text-xs">
                        <span className={cn('truncate', target.issueCount > 0 ? 'font-medium text-failed-foreground' : 'text-muted-foreground')}>
                          {statusText}
                        </span>
                        {target.localSkills.length > 0 ? (
                          <span className="flex-none rounded-full bg-hover px-1.5 text-[11px] leading-[17px] text-muted-foreground tabular-nums">
                            {t('know.machine.skillCountBadge', { count: target.localSkills.length })}
                          </span>
                        ) : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="px-4 py-8 text-center text-xs text-muted-foreground">
              {t('know.machine.noFilteredMachines')}
            </div>
          )}
        </aside>

        {selected ? (
          <Card aria-label={t('know.machine.detailAria', { label: selected.label })} className="grid gap-4 p-5">
            <div className="flex flex-wrap items-center gap-2 border-b border-border/70 pb-3.5">
              <span className="flex size-8 flex-none items-center justify-center rounded-lg bg-surface text-muted-foreground" aria-hidden="true">
                <Server className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-semibold">{selected.label}</h3>
                  {selected.isHost
                    ? <Badge tone="plain">Host</Badge>
                    : <Badge tone={selected.connected ? 'success' : 'waiting'}>{selected.connected ? t('common.online') : t('common.offline')}</Badge>}
                  {selected.issueCount > 0 ? <Badge tone="failed">{t('know.machine.issuesNeedAttention', { count: selected.issueCount })}</Badge> : null}
                </div>
                {selected.entry?.at ? (
                  <p className="mt-0.5 text-xs text-faint">
                    <Time at={selected.entry.at} prefix={t('know.machine.entryReportedPrefix')} />
                  </p>
                ) : null}
              </div>
            </div>

            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-foreground">{t('know.machine.globalEntryTitle')}</h4>
                {selected.entry?.executors.length ? (
                  <span className="text-xs text-faint tabular-nums">{t('know.machine.executorCount', { count: selected.entry.executors.length })}</span>
                ) : null}
              </div>
              <EntryTable
                targetId={selected.isHost ? 'host' : selected.id}
                targetLabel={selected.label}
                online={selected.connected}
                report={selected.entry}
                onRepaired={() => { void queryClient.invalidateQueries({ queryKey: accountsQuery.queryKey }); }}
              />
            </div>

            {selected.localSkills.length > 0 ? (
              <LocalSkillsPanel machineId={selected.id} skills={selected.localSkills} />
            ) : !selected.isHost ? (
              <div className="border-t border-border/70 pt-3 text-xs text-faint">
                {t('know.machine.noLocalSkills')}
              </div>
            ) : null}
          </Card>
        ) : (
          <Card className="flex min-h-40 items-center justify-center text-sm text-muted-foreground">
            {t('know.machine.adjustFilterHint')}
          </Card>
        )}
      </div>
    </section>
  );
}

const DOTFILES_TONE: Record<string, 'success' | 'waiting' | 'failed' | 'plain'> = {
  coexist_block: 'success',
  tycho_managed: 'plain',
  external_dotfiles: 'plain',
  collision_risk: 'failed',
  absent: 'plain',
};

function DotfilesBoundaryCard() {
  const { t } = useI18n();
  const { data, isFetching, refetch } = useQuery({ ...dotfilesBoundaryQuery, retry: false });
  if (!data) return null;
  return (
    <Card aria-label={t('know.dotfiles.sectionAria')} className="grid gap-3 px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="size-4 text-muted-foreground" aria-hidden="true" />
            <h2 className="text-sm font-semibold">{t('know.dotfiles.title')}</h2>
            <Badge tone={data.chezmoi_detected ? 'waiting' : 'plain'}>
              {data.chezmoi_detected ? t('know.dotfiles.chezmoiYes') : t('know.dotfiles.chezmoiNo')}
            </Badge>
          </div>
          <Note className="mt-0.5 text-xs">{t('know.dotfiles.desc')}</Note>
        </div>
        <Button type="button" size="sm" variant="ghost" disabled={isFetching} onClick={() => void refetch()}>
          <RefreshCw className={cn('size-3.5', isFetching && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
          {t('know.dotfiles.refresh')}
        </Button>
      </div>
      <ul className="divide-y divide-border/70 rounded-lg border border-border bg-surface/40 text-xs">
        {data.items.map((item) => (
          <li key={`${item.executor}:${item.path}`} className="grid gap-1 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <Mono className="w-16 flex-none font-semibold text-foreground">{item.executor}</Mono>
              <Mono className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{item.path}</Mono>
              <Badge tone={DOTFILES_TONE[item.ownership] ?? 'plain'}>
                {t(`know.dotfiles.owner.${item.ownership}`)}
              </Badge>
            </div>
            <p className="text-muted-foreground wrap-anywhere">
              {item.detail}
              {item.symlink_target ? ` · ${t('know.dotfiles.symlinkTarget', { target: item.symlink_target })}` : ''}
            </p>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function PortableKnowledgeCard() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const inputId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [includeRetired, setIncludeRetired] = useState(false);
  const [jsonlText, setJsonlText] = useState('');
  const [report, setReport] = useState<KnowledgeImportReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const exportUrl = includeRetired ? '/api/knowledge/export.jsonl?include_retired=1' : '/api/knowledge/export.jsonl';

  async function onFilePicked(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const content = await file.text();
      setJsonlText(content);
      setReport(null);
      setError(null);
    } catch (err) {
      setError(messageOf(err));
    }
  }

  async function runImport(dryRun: boolean): Promise<void> {
    if (!jsonlText.trim()) {
      setError(t('know.portable.emptyInput'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const answer = await post<KnowledgeImportReport>('/api/knowledge/import.jsonl', {
        jsonl: jsonlText,
        dry_run: dryRun,
      });
      setReport(answer);
      if (!dryRun) {
        void queryClient.invalidateQueries({ queryKey: KNOWLEDGE });
      }
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card aria-label={t('know.portable.sectionAria')} className="grid gap-3 px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{t('know.portable.title')}</h2>
          <Note className="mt-0.5 text-xs">{t('know.portable.desc')}</Note>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Choice>
            <Checkbox checked={includeRetired} onChange={(e) => setIncludeRetired(e.target.checked)} />
            {t('know.portable.includeRetired')}
          </Choice>
          <Button size="sm" asChild>
            <a href={exportUrl} download="tycho-knowledge.jsonl" className="no-underline">
              <Download className="size-3.5" aria-hidden="true" />
              {t('know.portable.exportBtn')}
            </a>
          </Button>
        </div>
      </div>

      <div className="grid gap-2 border-t border-border/70 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-xs font-medium text-foreground">{t('know.portable.importLabel')}</label>
          <div className="relative">
            <input ref={fileRef} type="file" accept=".jsonl,.ndjson,text/plain" className="sr-only top-0 left-0" onChange={(e) => void onFilePicked(e)} />
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => fileRef.current?.click()}>
              <FileUp className="size-3.5" aria-hidden="true" />
              {t('know.portable.uploadFile')}
            </Button>
          </div>
        </div>
        <Textarea
          id={inputId}
          rows={4}
          placeholder={t('know.portable.importPlaceholder')}
          value={jsonlText}
          disabled={busy}
          onChange={(e) => {
            setJsonlText(e.target.value);
            setReport(null);
          }}
          className="font-mono text-xs"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={() => void runImport(true)}>
            {busy ? t('know.portable.busy') : t('know.portable.dryRunBtn')}
          </Button>
          {report?.dry_run && report.created > 0 ? (
            <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => void runImport(false)}>
              <Upload className="size-3.5" aria-hidden="true" />
              {t('know.portable.applyBtn', { count: report.created })}
            </Button>
          ) : null}
        </div>
        {error ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
        {report ? (
          <div role="status" aria-live="polite" className="grid gap-2 rounded-lg border border-border bg-surface/60 p-3 text-xs">
            <p className="font-medium text-foreground">
              {t(report.dry_run ? 'know.portable.previewSummary' : 'know.portable.appliedSummary', {
                total: report.total,
                created: report.created,
                skipped: report.skipped,
                invalid: report.invalid,
              })}
            </p>
            {report.items.length > 0 ? (
              <ul className="max-h-48 divide-y divide-border/60 overflow-y-auto overscroll-contain">
                {report.items.map((item) => (
                  <li key={`${item.line}:${item.source_id}`} className="flex flex-wrap items-center gap-2 py-1">
                    <Badge tone={item.action === 'create' ? 'success' : item.action === 'skip_duplicate' ? 'plain' : 'failed'}>
                      {item.action === 'create'
                        ? t('know.portable.actionCreate')
                        : item.action === 'skip_duplicate'
                          ? t('know.portable.actionSkip')
                          : t('know.portable.actionInvalid')}
                    </Badge>
                    <span className="font-medium text-foreground">{item.title || item.source_id}</span>
                    {item.reason ? <span className="text-muted-foreground">{item.reason}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </Card>
  );
}

const ACCESS_SECTIONS = ['sources', 'machines', 'mcp', 'portable'] as const;
type AccessSection = (typeof ACCESS_SECTIONS)[number];
const isAccessSection = (value: string | null): value is AccessSection =>
  value !== null && (ACCESS_SECTIONS as readonly string[]).includes(value);

function Access({ page, section }: { page: Page; section: AccessSection }) {
  const { t } = useI18n();
  const navItems: { id: AccessSection; label: string; icon: typeof GitBranch }[] = [
    { id: 'sources', label: t('know.access.secSources'), icon: GitBranch },
    { id: 'machines', label: t('know.access.secMachines'), icon: Server },
    { id: 'mcp', label: t('know.access.secMcp'), icon: KeyRound },
    { id: 'portable', label: t('know.access.secPortable'), icon: ShieldCheck },
  ];
  return (
    <div className="grid grid-cols-1 items-start gap-6 shell:grid-cols-[216px_minmax(0,1fr)]">
      <nav
        aria-label={t('know.access.navAria')}
        className="flex gap-1 overflow-x-auto pb-1 shell:sticky shell:top-4 shell:flex-col shell:overflow-visible shell:pb-0"
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <Link
              key={item.id}
              to={`/knowledge?view=access&section=${item.id}`}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'flex min-h-hit flex-none items-center gap-2 rounded-md px-2.5 text-sm whitespace-nowrap text-muted-foreground no-underline transition-colors duration-100 hover:bg-hover hover:text-foreground focus-visible:-outline-offset-2',
                active && 'bg-brand-soft font-medium text-brand-foreground',
              )}
            >
              <Icon className="size-4 flex-none" aria-hidden="true" />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>
      <div className="grid min-w-0 grid-cols-1 gap-6">
        {section === 'sources' ? (
          <>
            <SkillSourcesPanel />
            <SkillDirectoryCard dir={page.skills_dir ?? page.skill_folder} />
          </>
        ) : section === 'machines' ? (
          <MachineKnowledgeSection />
        ) : section === 'mcp' ? (
          <Clients clients={page.clients} executors={page.executors} publicUrl={page.public_url} />
        ) : (
          <>
            <DotfilesBoundaryCard />
            <PortableKnowledgeCard />
          </>
        )}
      </div>
    </div>
  );
}

export function KnowledgePage() {
  const { t } = useI18n();
  const { data, isPending, error } = useQuery(knowledgeQuery);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const askedView = params.get('view');
  const askedAccessSection = params.get('section');
  const accessSection: AccessSection = isAccessSection(askedAccessSection) ? askedAccessSection : 'sources';
  const pendingCount = data ? data.awaiting.length + data.to_review.length + data.legacy.length : 0;
  const view: View = isView(askedView) ? askedView : (data && pendingCount === 0 ? 'entries' : 'pending');
  const [writing, setWriting] = useState(false);
  const [createdNotice, setCreatedNotice] = useState<{ proposalId: string } | null>(null);
  const handleSelectedChange = useCallback((id: string | null) => {
    setParams((prev) => {
      if (prev.get('select') === id) return prev;
      const next = new URLSearchParams(prev);
      if (id === null) {
        next.delete('select');
      } else {
        next.set('select', id);
      }
      return next;
    }, { replace: true });
  }, [setParams]);
  return (
    <>
      <PageBar title={t('knowledge.title')} actions={data ? <Button variant="primary" onClick={() => setWriting(true)}><Plus aria-hidden="true" />{t('know.newEntryBtn')}</Button> : null}>
        <PageTabs
          label={t('know.tabs.ariaLabel')}
          tabs={[
            { to: '/knowledge?view=pending', label: t('know.tabs.pending'), current: view === 'pending', count: data ? pendingCount : undefined },
            { to: '/knowledge?view=entries', label: t('know.tabs.entries'), current: view === 'entries' },
            { to: '/knowledge?view=effective', label: t('know.tabs.effective'), current: view === 'effective' },
            { to: '/knowledge?view=wiki', label: t('know.tabs.wiki'), current: view === 'wiki' },
            { to: '/knowledge?view=proposals', label: t('know.tabs.proposals'), current: view === 'proposals' },
            { to: '/knowledge?view=access', label: t('know.tabs.access'), current: view === 'access' },
          ]}
        />
      </PageBar>
      <PageBody width={view === 'entries' || view === 'access' || view === 'wiki' ? 'wide' : 'default'} loading={isPending} failure={error?.message}>
        {createdNotice ? (
          <div
            role="status"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success-border bg-success-soft px-3.5 py-2.5 text-sm text-success-foreground"
          >
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{t('know.createdNotice')}</span>
              <Link to={proposalPath(createdNotice.proposalId)} className="underline">{t('know.viewChangeRecord')}</Link>
            </span>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('know.dismissNotice')}
              className="-my-1 -mr-1 size-6 text-success-foreground hover:not-disabled:bg-success/15 hover:not-disabled:text-success-foreground"
              onClick={() => setCreatedNotice(null)}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        ) : null}
        {data ? (
          view === 'entries' ? (
            <>
              <SkillSourcesQuickBar />
              <KnowledgeCatalog
                entries={data.entries}
                directorySkills={data.directory_skills ?? []}
                ignoredSkills={data.ignored_skills ?? []}
                skillsDir={data.skills_dir ?? data.skill_folder}
                projects={data.projects}

                machines={data.machines ?? []}
                entryMachines={data.entry_machines ?? {}}
                initialQuery={params.get('q') ?? ''}
                initialSelectedId={params.get('select')}
                onSelectedChange={handleSelectedChange}
              />
            </>
          ) : view === 'effective' ? (
            <KnowledgeEffectivePanel projects={data.projects} machines={data.machines ?? []} />
          ) : view === 'wiki' ? (
            // A badge in a message names the vault, the page and the commit it reads it at; all
            // three ride in the address, so the reader opens on that version of that page and a
            // refresh lands on it again.
            <KnowledgeWikiPanel vaultId={params.get('vault')} pageId={params.get('page')} commit={params.get('commit')} />
          ) : view === 'proposals' ? (
            <Proposals page={data} />
          ) : view === 'access' ? (
            <Access page={data} section={accessSection} />
          ) : (
            <Pending page={data} />
          )
        ) : null}
      </PageBody>
      {writing && data ? (
        <OwnerChangeForm
          label={t('know.createFormTitle')}
          lead={t('know.createFormLead')}
          names={data}
          initial={BLANK_CANDIDATE}
          chooseKind
          wrap={(output) => ({ outputs: [output] })}
          onSaved={(answer) => {
            const created = answer as { id: string; knowledge_id?: string; entry_id?: string; entry_ids?: string[] };
            const createdEntryId = created.knowledge_id ?? created.entry_id ?? created.entry_ids?.[0];
            setWriting(false);
            if (createdEntryId) {
              void navigate(entryPath(createdEntryId));
            } else {
              setCreatedNotice({ proposalId: answer.id });
              if (view !== 'entries') void navigate('/knowledge?view=entries');
            }
          }}
          onClose={() => setWriting(false)}
        />
      ) : null}
    </>
  );
}
