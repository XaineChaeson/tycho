// The project's「上下文」tab, read-only: which Wiki pages and skills apply to this project, and —
// from the same fitting functions a round itself calls — what one role would actually be handed.
// Nothing here is a second store: every field is derived by the service from the Wiki, the
// dispatch scope and the machines at read time.
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { ContextEffectiveMode, ContextPreview, ProjectKnowledgeAccess, SkillNativeSync } from '@shared/collaboration.ts';
import { WIKI_LOADING_LABELS, WIKI_WRITE_POLICY_LABELS, parseWikiCitation } from '@shared/wiki.ts';
import { Callout, CopyButton, Details, Fact, Facts, Mono, Note, PRE, Problem, Rows, SectionTitle } from '@/components/bits';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Checkbox, Choice } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { useI18n } from '@/lib/i18n';
import { projectContextPreviewQuery, skillsQuery } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { wikiPagePath } from '@/lib/wiki-path';

type Vault = ProjectKnowledgeAccess['wiki_vaults'][number];
type Skill = ProjectKnowledgeAccess['skills'][number];
type Lead = ProjectKnowledgeAccess['lead_wiki_prefixes'][number];
type Translate = ReturnType<typeof useI18n>['t'];

const manageLink = 'text-xs font-medium text-link hover:underline';

// A citation is the only place a lead's resolved page carries its vault and commit: parse it back
// to the reader's address so the link opens that page at the version the project reads it at.
function citePath(cite: string | null): string | null {
  if (!cite) return null;
  const parsed = parseWikiCitation(cite);
  return parsed ? wikiPagePath(parsed.vaultId, parsed.pageId, parsed.commit ?? null) : null;
}

// The three moves a fitted entry can take, said in the owner's words rather than the code's.
const MODE_KEYS: Record<ContextEffectiveMode, string> = {
  resident: 'proj.collab.modeResident',
  folded_to_catalog: 'proj.collab.modeFolded',
  catalog: 'proj.collab.modeCatalog',
  snapshot_file: 'proj.collab.modeSnapshot',
  native_synced: 'proj.collab.modeNative',
  clipped: 'proj.collab.modeClipped',
  dropped: 'proj.collab.modeDropped',
};

function modeLabel(mode: ContextEffectiveMode, t: Translate): string {
  return t(MODE_KEYS[mode]);
}

function modeTone(mode: ContextEffectiveMode): BadgeTone {
  if (mode === 'dropped') return 'failed';
  if (mode === 'clipped') return 'waiting';
  if (mode === 'catalog' || mode === 'folded_to_catalog') return 'plain';
  return 'success';
}

function nativeSyncLabel(state: SkillNativeSync['state'], t: Translate): string {
  return state === 'synced'
    ? t('proj.collab.nativeSynced')
    : state === 'skipped'
      ? t('proj.collab.nativeSkipped')
      : t('proj.collab.nativeUnknown');
}

function nativeSyncTone(state: SkillNativeSync['state']): BadgeTone {
  return state === 'synced' ? 'success' : state === 'skipped' ? 'waiting' : 'ended';
}

function limitLabel(label: string, t: Translate): string {
  if (label === 'router.materialKb') return t('proj.collab.limitRouter');
  if (label === 'wiki.briefLimitKb') return t('proj.collab.limitBrief');
  return label;
}

// A vault's effective readable paths. The project's own room is the one path the owner should not
// have to read as a ULID: it is tagged, with the raw path kept on hover.
function ReadPrefixes({ vault, projectId, children }: { vault: Vault; projectId: string; children?: ReactNode }) {
  const { t } = useI18n();
  const ownRoom = `projects/${projectId}`;
  const prefixes = vault.effective_path_prefixes;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      {prefixes.length === 0 ? (
        <span>{vault.all_shared_paths ? t('proj.collab.allVisiblePaths') : t('proj.collab.noVisiblePaths')}</span>
      ) : prefixes.map((prefix) => (
        prefix.replace(/\/+$/, '') === ownRoom
          ? <Badge key={prefix} tone="plain" title={prefix}>{t('proj.collab.projectRoomTag')}</Badge>
          : <Mono key={prefix} title={prefix}>{prefix}</Mono>
      ))}
      {children}
    </div>
  );
}

// The full on-demand catalogue, filtered by what the owner types: every row is a page, so the
// filter never hides one behind a page of results.
function OnDemandPages({ vault, machineName }: { vault: Vault; machineName: (id: string) => string }) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const pages = needle
    ? vault.on_demand_pages.filter((page) => `${page.title} ${page.path} ${page.summary}`.toLowerCase().includes(needle))
    : vault.on_demand_pages;
  return (
    <Details
      id={`project-wiki-on-demand-${vault.id}`}
      defaultOpen
      title={<span className="font-medium text-foreground">{t('proj.collab.onDemandPages', { count: vault.on_demand_pages.length })}</span>}
    >
      <div className="grid gap-1.5 border-t border-border pt-2">
        <Input
          type="search"
          aria-label={t('proj.collab.onDemandSearch')}
          placeholder={t('proj.collab.onDemandSearch')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-8 max-w-xs text-xs"
        />
        {pages.length === 0 ? (
          <Note className="text-xs">{t('proj.collab.onDemandSearchEmpty')}</Note>
        ) : (
          <ul className="divide-y divide-border">
            {pages.map((page) => (
              <li key={page.page_id} className="grid gap-0.5 py-2 text-xs">
                <Link
                  to={wikiPagePath(vault.id, page.page_id, vault.effective_commit)}
                  title={page.cite}
                  className="w-fit max-w-full font-medium text-link wrap-anywhere hover:underline"
                >
                  {page.title}
                </Link>
                <Mono className="text-muted-foreground">{page.path}</Mono>
                {page.summary && <Note className="text-xs">{page.summary}</Note>}
                {page.machines && page.machines.length > 0 && (
                  <span className="text-muted-foreground">
                    {t('proj.collab.forMachines', { hosts: page.machines.map(machineName).join(t('know.listSep')) })}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Details>
  );
}

function VaultAccess({ vault, projectId, machineName }: { vault: Vault; projectId: string; machineName: (id: string) => string }) {
  const { t } = useI18n();
  return (
    <li className="grid min-w-0 gap-2.5 px-3.5 py-3">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="min-w-0 text-sm font-semibold wrap-anywhere">{vault.name}</h3>
        {vault.is_default && <Badge tone="plain">{t('proj.collab.defaultVault')}</Badge>}
        {vault.effective_commit
          ? <Mono title={vault.effective_commit}>{vault.effective_commit.slice(0, 8)}</Mono>
          : <Badge tone="waiting">{t('know.wiki.unsynced')}</Badge>}
        {vault.sync_error && <Badge tone="failed">{t('proj.collab.syncError')}</Badge>}
        {vault.push_error && <Badge tone="failed">{t('proj.collab.pushError')}</Badge>}
        {vault.effective_commit && !vault.sync_error && !vault.push_error &&
          <span className="text-xs text-muted-foreground">{t('proj.collab.noSyncErrors')}</span>}
        <span className="text-xs text-muted-foreground sm:ml-auto">
          {vault.page_count === null || vault.on_demand === null
            ? t('proj.collab.unavailablePages')
            : t('proj.collab.pageCounts', { total: vault.page_count, resident: vault.resident.length, demand: vault.on_demand })}
        </span>
      </div>
      <Facts className="text-xs">
        <Fact label={t('proj.collab.readPrefixes')}>
          <ReadPrefixes vault={vault} projectId={projectId}>
            {vault.access_source === 'default_all' && <Badge tone="plain">{t('know.wiki.accessDefaultAllBadge')}</Badge>}
          </ReadPrefixes>
        </Fact>
        <Fact label={t('proj.collab.writeAccess')}>
          {vault.grant.can_propose ? t('proj.collab.grantedPaths') : vault.own_room_writable
            ? t('proj.collab.ownRoom') : t('know.wiki.grantReadOnly')}
        </Fact>
        <Fact label={t('know.wiki.policyTitle')}>
          <ul className="grid gap-1">
            <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {t('know.wiki.policyDefaultLabel')} <Badge tone="plain">{WIKI_WRITE_POLICY_LABELS[vault.write_policy]}</Badge>
            </li>
            {vault.write_rules.map((rule) => (
              <li key={rule.prefix} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Mono>{rule.prefix}</Mono><Badge tone="plain">{WIKI_WRITE_POLICY_LABELS[rule.policy]}</Badge>
              </li>
            ))}
          </ul>
        </Fact>
      </Facts>
      {vault.resident.length > 0 && (
        <Details
          id={`project-wiki-resident-${projectId}-${vault.id}`}
          defaultOpen
          title={t('proj.collab.residentPages', { count: vault.resident.length })}
        >
          <ul className="divide-y divide-border border-t border-border text-xs">
            {vault.resident.map((page) => (
              <li key={page.page_id} className="grid gap-0.5 py-2">
                <Link to={wikiPagePath(vault.id, page.page_id, vault.effective_commit)} title={page.cite} className="w-fit max-w-full font-medium text-link wrap-anywhere hover:underline">
                  {page.title}
                </Link>
                <Mono className="text-muted-foreground">{page.path}</Mono>
                {page.summary && <Note className="text-xs">{page.summary}</Note>}
              </li>
            ))}
          </ul>
        </Details>
      )}
      {vault.on_demand_pages.length > 0 && <OnDemandPages vault={vault} machineName={machineName} />}
    </li>
  );
}

// A lead's preferred prefix, resolved by the service against the frozen tree: a prefix that names
// exactly one readable page shows its title and cite; a directory keeps the raw string.
function LeadPrefixes({ leads }: { leads: Lead[] }) {
  const { t } = useI18n();
  return (
    <div className="mt-1 grid gap-2">
      <h3 className="text-xs font-semibold">{t('proj.collab.leadPrefixes')}</h3>
      <ul className="grid gap-2 text-xs">
        {leads.map((lead) => (
          <li key={lead.id} className="grid gap-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="font-medium wrap-anywhere">{lead.name}</span>
              <span className="text-muted-foreground">{lead.state === 'dormant' ? t('proj.leads.stateDormant') : t('proj.leads.stateActive')}</span>
            </div>
            {lead.pages.length === 0 ? (
              lead.wiki_prefixes.length
                ? <Mono>{lead.wiki_prefixes.join(t('know.listSep'))}</Mono>
                : <span className="text-muted-foreground">{t('proj.collab.noPreference')}</span>
            ) : (
              <ul className="grid gap-1">
                {lead.pages.map((page) => {
                  const href = citePath(page.cite);
                  return (
                    <li key={page.prefix} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                      {href && page.title
                        ? <Link to={href} title={page.path} className="font-medium text-link wrap-anywhere hover:underline">{page.title}</Link>
                        : <Mono title={page.prefix}>{page.prefix}</Mono>}
                      {page.path && page.path !== page.prefix && <Mono className="text-muted-foreground">{page.path}</Mono>}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// The one read of a `SKILL.md` body: the host's own catalogue (`GET /api/skills`), found by slug.
// The collaboration payload never carries the text, and the body is only read when a row is opened.
function SkillPreview({ slug }: { slug: string }) {
  const { t } = useI18n();
  const { data, isPending, error } = useQuery(skillsQuery);
  if (isPending) return <Note className="text-xs">{t('common.loading')}</Note>;
  if (error) return <Problem role="alert">{error.message}</Problem>;
  const skill = data.skills.find((entry) => entry.slug === slug);
  if (!skill) return <Note className="text-xs">{t('proj.collab.skillMissing')}</Note>;
  return (
    <div className="grid gap-1.5">
      <Mono className="text-muted-foreground">{skill.rel_path}</Mono>
      <pre className={cn(PRE, 'max-h-80 overflow-y-auto')}>{skill.body}</pre>
    </div>
  );
}

function SkillRow({ skill, projectId, machineName }: { skill: Skill; projectId: string; machineName: (id: string) => string }) {
  const { t } = useI18n();
  const skipped = skill.native_sync.filter((entry) => entry.state === 'skipped');
  const title = (
    <div className="grid min-w-0 gap-1 py-0.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-sm font-medium text-foreground wrap-anywhere">{skill.name}</span>
        <Mono className="text-muted-foreground">{skill.slug}</Mono>
        <Badge tone="plain">{WIKI_LOADING_LABELS[skill.loading]}</Badge>
        <Badge tone="plain">{skill.source === 'managed' ? t('proj.collab.managedSource') : t('proj.collab.directorySource')}</Badge>
        <Badge tone={skill.enabled ? 'success' : 'ended'}>{skill.enabled ? t('common.enabled') : t('common.disabled')}</Badge>
      </div>
      {skill.description && <Note className="text-xs">{skill.description}</Note>}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{skill.scope === 'global' ? t('know.skills.scopeGlobal') : t('proj.collab.projectScope')}</span>
        <span>{t('proj.collab.skillBytes', { bytes: skill.bytes })}</span>
        <span>
          {skill.machine_ids === null
            ? t('proj.collab.authorizedMachines')
            : t('proj.collab.skillMachines', { hosts: skill.machine_ids.map(machineName).join(t('know.listSep')) })}
        </span>
      </div>
      {skill.native_sync.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          {skill.native_sync.map((entry) => (
            <span key={entry.machine_id} className="inline-flex items-center gap-1">
              <Badge tone={nativeSyncTone(entry.state)} title={entry.reason ?? undefined}>{nativeSyncLabel(entry.state, t)}</Badge>
              <span className="text-muted-foreground">{entry.host}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
  return (
    <li className="px-3.5">
      <Details id={`project-skill-${projectId}-${skill.id}`} lazy className="py-1" title={title}>
        <div className="grid gap-2 border-t border-border pt-2 pb-2">
          <span className="text-xs text-muted-foreground">{t('proj.collab.skillPreview')}</span>
          {skipped.length > 0 && (
            <ul className="grid gap-0.5">
              {skipped.map((entry) => (
                <li key={entry.machine_id}>
                  <Note className="text-xs">{`${entry.host} · ${entry.reason ?? ''}`}</Note>
                </li>
              ))}
            </ul>
          )}
          <SkillPreview slug={skill.slug} />
        </div>
      </Details>
    </li>
  );
}

// What the machines' own executors load from their native skill directories. Tycho neither
// injects it into the brief nor into the snapshot, so the copy says so where they are listed.
function LocalSkills({ access, projectId }: { access: ProjectKnowledgeAccess; projectId: string }) {
  const { t } = useI18n();
  return (
    <div className="grid min-w-0 gap-1.5">
      <h3 className="text-sm font-medium">{t('proj.collab.localSkills')}</h3>
      <Note className="text-xs">{t('proj.collab.localSkillsNote')}</Note>
      {access.local_skills.length ? (
        <Rows>
          {access.local_skills.map((machine) => {
            const title = (
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-medium text-foreground wrap-anywhere">{machine.host}</span>
                <Badge tone={machine.connected ? 'success' : 'ended'}>{machine.connected ? t('know.skills.machineOnline') : t('know.skills.machineOffline')}</Badge>
                <span>{t('proj.collab.skillCount', { count: machine.skills.length })}</span>
              </span>
            );
            if (machine.skills.length === 0) {
              return <div key={machine.machine_id} className="px-3.5 py-2 text-sm text-muted-foreground">{title}</div>;
            }
            return (
              <Details key={machine.machine_id} id={`project-local-skills-${projectId}-${machine.machine_id}`} className="px-3.5" lazy title={title}>
                <ul className="divide-y divide-border border-t border-border">
                  {machine.skills.map((skill) => (
                    <li key={skill.slug} className="grid gap-1 py-2 text-xs">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-medium wrap-anywhere">{skill.name}</span>
                        <Mono className="text-muted-foreground">{skill.slug}</Mono>
                        {skill.conflicts_managed && <Badge tone="waiting">{t('proj.collab.localConflict')}</Badge>}
                      </div>
                      {skill.description && <Note className="text-xs">{skill.description}</Note>}
                    </li>
                  ))}
                </ul>
              </Details>
            );
          })}
        </Rows>
      ) : <Note className="text-xs">{t('proj.collab.noLocalSkills')}</Note>}
    </div>
  );
}

function SkillsSection({ access, projectId, machineName }: { access: ProjectKnowledgeAccess; projectId: string; machineName: (id: string) => string }) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const skills = needle
    ? access.skills.filter((skill) => `${skill.name} ${skill.slug} ${skill.description}`.toLowerCase().includes(needle))
    : access.skills;
  return (
    <section aria-label={t('proj.collab.skillsTitle')} className="grid min-w-0 gap-3">
      <SectionTitle count={access.skills.length} action={<Link to="/skills" className={manageLink}>{t('proj.collab.skillsManageLink')}</Link>}>
        {t('proj.collab.skillsTitle')}
      </SectionTitle>
      <Note className="text-xs">{t('proj.collab.skillsHint')}</Note>
      {access.skills.length ? (
        <div className="grid gap-2">
          <Input
            type="search"
            aria-label={t('proj.collab.skillSearch')}
            placeholder={t('proj.collab.skillSearch')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-8 max-w-xs text-xs"
          />
          {skills.length === 0 ? (
            <Note className="text-xs">{t('proj.collab.skillSearchEmpty')}</Note>
          ) : (
            <Rows>
              <ul className="divide-y divide-border">
                {skills.map((skill) => <SkillRow key={skill.id} skill={skill} projectId={projectId} machineName={machineName} />)}
              </ul>
            </Rows>
          )}
        </div>
      ) : (
        <div>
          <h3 className="text-sm font-medium">{t('proj.collab.directorySkills')}</h3>
          <Note className="mt-1 text-xs">{t('proj.collab.noDirectorySkills')}</Note>
        </div>
      )}
      <LocalSkills access={access} projectId={projectId} />
    </section>
  );
}

// What one role would actually be handed: the budget, the per-entry fitting decisions and the very
// text, straight from the service's own fitting functions.
function PreviewResult({ data }: { data: ContextPreview }) {
  const { t } = useI18n();
  const entries = data.diagnostics.flatMap((surface) => surface.entries);
  const percent = data.limit_bytes > 0 ? Math.min(100, Math.round((data.total.bytes / data.limit_bytes) * 100)) : 100;
  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid gap-1.5">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
          <span className="font-medium text-foreground">{limitLabel(data.limit_label, t)}</span>
          <span className="text-muted-foreground">{t('proj.collab.previewUsed', { used: data.total.bytes, limit: data.limit_bytes })}</span>
          <span className="text-muted-foreground">{t('proj.collab.previewTokens', { tokens: data.total.tokens })}</span>
        </div>
        <div
          role="progressbar"
          aria-label={t('proj.collab.previewBudget')}
          aria-valuenow={data.total.bytes}
          aria-valuemin={0}
          aria-valuemax={data.limit_bytes}
          className="h-1.5 w-full overflow-hidden rounded-full bg-hover"
        >
          <div className={cn('h-full rounded-full', data.total.over_limit ? 'bg-failed' : 'bg-primary')} style={{ width: `${percent}%` }} />
        </div>
      </div>
      {data.total.over_limit && <Callout tone="failed">{t('proj.collab.previewOverLimit')}</Callout>}
      {data.warning ? <Callout tone="waiting" title={t('proj.collab.previewWarning')}>{data.warning}</Callout> : null}
      {data.blocks.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {data.blocks.map((block) => (
            <span key={block.id} className="text-muted-foreground">
              <span className="text-foreground">{block.label}</span>
              {' · '}
              {t('proj.collab.previewBlockBytes', { bytes: block.bytes, tokens: block.tokens })}
            </span>
          ))}
        </div>
      )}
      <div className="grid gap-1.5">
        <h4 className="text-xs font-semibold">{t('proj.collab.previewDiagnostics')}</h4>
        {entries.length === 0 ? <Note className="text-xs">{t('proj.collab.previewDiagnosticsEmpty')}</Note> : (
          <div className="overflow-x-auto rounded-lg border border-border/80">
            <table className="w-full min-w-[640px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-surface/70">
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnItem')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnKind')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnLoading')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnMode')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnBytes')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnReason')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={`${entry.kind}:${entry.id}`} className="border-b border-border/60 align-top last:border-0">
                    <td className="px-3 py-1.5">
                      <span className="font-medium text-foreground wrap-anywhere">{entry.title}</span>
                      <Mono className="block text-muted-foreground">{entry.id}</Mono>
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground">{entry.kind === 'page' ? t('proj.collab.previewKindPage') : t('proj.collab.previewKindSkill')}</td>
                    <td className="px-3 py-1.5 text-muted-foreground">{WIKI_LOADING_LABELS[entry.loading]}</td>
                    <td className="px-3 py-1.5">
                      <Badge tone={modeTone(entry.effective_mode)}>{modeLabel(entry.effective_mode, t)}</Badge>
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground tabular-nums">
                      {t('proj.collab.previewBytesPair', { raw: entry.raw_bytes, fitted: entry.fitted_bytes })}
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground wrap-anywhere">{entry.reason ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {data.missing_skills.length > 0 && (
        <Callout tone="waiting" title={t('proj.collab.previewMissingTitle')}>
          <Mono>{data.missing_skills.join(t('know.listSep'))}</Mono>
        </Callout>
      )}
      {data.native_sync.length > 0 && (
        <div className="grid gap-1.5">
          <h4 className="text-xs font-semibold">{t('proj.collab.previewNativeSync')}</h4>
          <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {data.native_sync.map((entry) => (
              <li key={entry.machine_id} className="inline-flex items-center gap-1.5">
                <span className="text-muted-foreground">{entry.host}</span>
                <Badge tone={nativeSyncTone(entry.state)} title={entry.reason ?? undefined}>{nativeSyncLabel(entry.state, t)}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="grid gap-1.5">
        <div className="flex items-center gap-2">
          <h4 className="text-xs font-semibold">{t('proj.collab.previewText')}</h4>
          {data.text !== '' && <CopyButton value={data.text} label={t('proj.collab.previewCopy')} />}
        </div>
        {data.text === ''
          ? <Note className="text-xs">{t('proj.collab.previewTextEmpty')}</Note>
          : <pre className={cn(PRE, 'max-h-96 overflow-y-auto')}>{data.text}</pre>}
      </div>
    </div>
  );
}

function InjectionPreview({ access, projectId }: { access: ProjectKnowledgeAccess; projectId: string }) {
  const { t } = useI18n();
  const roleId = 'context-preview-role';
  const leadSelectId = 'context-preview-lead';
  const machineSelectId = 'context-preview-machine';
  const [role, setRole] = useState<'router' | 'lead' | 'worker'>('router');
  const [leadId, setLeadId] = useState('');
  const [machineId, setMachineId] = useState('');
  const [named, setNamed] = useState<string[]>([]);

  const leads = access.lead_wiki_prefixes;
  const onDemandSkills = useMemo(() => access.skills.filter((skill) => skill.loading === 'on_demand'), [access.skills]);
  const effectiveLead = leadId || leads[0]?.id || '';
  const effectiveMachine = machineId || access.machines[0]?.id || '';
  const canPreview = role === 'router'
    || (role === 'lead' && effectiveLead !== '')
    || (role === 'worker' && effectiveMachine !== '');

  const preview = useQuery(projectContextPreviewQuery(projectId, {
    role,
    leadId: role === 'lead' ? effectiveLead : null,
    machineId: role === 'worker' ? effectiveMachine : null,
    namedSkills: role === 'worker' ? named : [],
  }));

  return (
    <section aria-label={t('proj.collab.previewTitle')} className="grid min-w-0 gap-3">
      <SectionTitle>{t('proj.collab.previewTitle')}</SectionTitle>
      <Note className="text-xs">{t('proj.collab.previewHint')}</Note>
      <div className="grid max-w-3xl gap-3 rounded-lg border border-border bg-raised/35 p-4">
        <label className="grid gap-1.5" htmlFor={roleId}>
          <span className="text-sm font-medium">{t('proj.collab.previewRole')}</span>
          <Select id={roleId} value={role} onChange={(event) => setRole(event.target.value as 'router' | 'lead' | 'worker')}>
            <Option value="router">{t('proj.collab.roleRouter')}</Option>
            <Option value="lead">{t('proj.collab.roleLead')}</Option>
            <Option value="worker">{t('proj.collab.roleWorker')}</Option>
          </Select>
        </label>
        {role === 'lead' && (
          leads.length ? (
            <label className="grid gap-1.5" htmlFor={leadSelectId}>
              <span className="text-sm font-medium">{t('proj.collab.previewLead')}</span>
              <Select id={leadSelectId} value={effectiveLead} onChange={(event) => setLeadId(event.target.value)}>
                {leads.map((lead) => <Option key={lead.id} value={lead.id}>{lead.name}</Option>)}
              </Select>
            </label>
          ) : <Note className="text-xs">{t('proj.collab.previewNoLeads')}</Note>
        )}
        {role === 'worker' && (
          <>
            {access.machines.length ? (
              <label className="grid gap-1.5" htmlFor={machineSelectId}>
                <span className="text-sm font-medium">{t('proj.collab.previewMachine')}</span>
                <Select id={machineSelectId} value={effectiveMachine} onChange={(event) => setMachineId(event.target.value)}>
                  {access.machines.map((machine) => <Option key={machine.id} value={machine.id}>{machine.host}</Option>)}
                </Select>
              </label>
            ) : <Note className="text-xs">{t('proj.collab.previewNoMachines')}</Note>}
            <fieldset className="grid gap-1">
              <legend className="text-sm font-medium">{t('proj.collab.previewNamedSkills')}</legend>
              {onDemandSkills.length ? onDemandSkills.map((skill) => (
                <Choice key={skill.id} className="min-h-0 py-0.5">
                  <Checkbox
                    checked={named.includes(skill.id)}
                    onChange={(event) => setNamed((previous) => (
                      event.target.checked ? [...previous, skill.id] : previous.filter((id) => id !== skill.id)
                    ))}
                  />
                  <span className="min-w-0 wrap-anywhere">{skill.name} <Mono className="text-muted-foreground">{skill.id}</Mono></span>
                </Choice>
              )) : <Note className="text-xs">{t('proj.collab.previewNoNamedSkills')}</Note>}
            </fieldset>
          </>
        )}
      </div>
      {!canPreview ? (
        <Note className="text-xs">{t('proj.collab.previewUnavailable')}</Note>
      ) : preview.isPending ? (
        <Note>{t('common.loading')}</Note>
      ) : preview.error ? (
        <Problem role="alert">{preview.error.message}</Problem>
      ) : preview.data ? (
        <PreviewResult data={preview.data} />
      ) : null}
    </section>
  );
}

export function ProjectKnowledge({ access, projectId }: { access: ProjectKnowledgeAccess; projectId: string }) {
  const { t } = useI18n();
  const machineNames = useMemo(() => new Map(access.machines.map((machine) => [machine.id, machine.host])), [access.machines]);
  const machineName = (id: string): string => machineNames.get(id) ?? id;

  return (
    <>
      <section aria-label={t('proj.collab.wikiTitle')} className="grid min-w-0 gap-2">
        <SectionTitle count={access.wiki_vaults.length} action={<Link to="/wiki" className={manageLink}>{t('proj.collab.wikiManageLink')}</Link>}>
          {t('proj.collab.wikiTitle')}
        </SectionTitle>
        <Note className="text-xs">{t('proj.collab.wikiHint')}</Note>
        {access.wiki_vaults.length
          ? <Rows><ul className="divide-y divide-border">{access.wiki_vaults.map((vault) => <VaultAccess key={vault.id} vault={vault} projectId={projectId} machineName={machineName} />)}</ul></Rows>
          : <Note>{t('proj.collab.wikiEmpty')}</Note>}
        {access.lead_wiki_prefixes.length > 0 && <LeadPrefixes leads={access.lead_wiki_prefixes} />}
      </section>
      <SkillsSection access={access} projectId={projectId} machineName={machineName} />
      <InjectionPreview access={access} projectId={projectId} />
    </>
  );
}
