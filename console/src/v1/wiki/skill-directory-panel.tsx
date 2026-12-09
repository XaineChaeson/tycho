// The host's own `skills/<slug>/SKILL.md` directory, as the owner manages it: every skill the
// host may hand a round, with the one binding that decides whether it is dispatched at all, how
// it is handed over (resident or on demand), and which projects and machines may see it
// (`shared/skill-catalog.ts`). The file itself is never written here — the binding is a row in
// the ledger, and `PUT /api/skills/registry/:slug` is its only writer.
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Folder, Search } from 'lucide-react';
import { WIKI_LOADING_LABELS } from '@shared/wiki.ts';
import type { DirectorySkill, IgnoredSkillEntry, SkillRegistryBinding } from '@shared/skill-catalog.ts';
import { t as tr } from '@shared/i18n.ts';
import { Empty, Mono, Note, Problem } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox, Choice } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Link } from 'react-router';
import { Switch } from '@/components/ui/switch';
import { messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath } from '../primitives';

export interface SkillMachineOption {
  id: string;
  host: string;
}

function sameBinding(left: SkillRegistryBinding, right: SkillRegistryBinding): boolean {
  return left.enabled === right.enabled
    && left.loading === right.loading
    && JSON.stringify(left.project_ids) === JSON.stringify(right.project_ids)
    && JSON.stringify(left.machine_ids) === JSON.stringify(right.machine_ids);
}

function machineScopeLabel(machineIds: readonly string[] | null, machines: readonly SkillMachineOption[]): string {
  if (machineIds === null) return tr('know.machine.allShort');
  if (machineIds.length === 0) return tr('know.machine.onlyLabel', { short: tr('know.machine.unassigned') });
  const named = machineIds.map((id) => machines.find((machine) => machine.id === id)?.host ?? tr('proj.collab.unknownMachine'));
  if (named.length <= 2) return tr('know.machine.onlyLabel', { short: named.join(tr('know.listSep')) });
  return tr('know.machine.shortMore', { head: named[0]!, count: named.length });
}

function BindingEditor({
  skill,
  projects,
  machines,
  onSaved,
}: {
  skill: DirectorySkill;
  projects: readonly { id: string; name: string }[];
  machines: readonly SkillMachineOption[];
  onSaved: (notice: string) => void;
}) {
  const { t } = useI18n();
  const server = skill.binding;
  const [enabled, setEnabled] = useState(server.enabled);
  const [loading, setLoading] = useState(server.loading);
  const [scope, setScope] = useState<'global' | 'projects'>(server.project_ids === null ? 'global' : 'projects');
  const [projectIds, setProjectIds] = useState<string[]>(server.project_ids ?? []);
  const [machineScope, setMachineScope] = useState<'all' | 'machines'>(server.machine_ids === null ? 'all' : 'machines');
  const [machineIds, setMachineIds] = useState<string[]>(server.machine_ids ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const draft: SkillRegistryBinding = {
    enabled,
    loading,
    project_ids: scope === 'global' ? null : [...projectIds].sort(),
    machine_ids: machineScope === 'all' ? null : [...machineIds].sort(),
  };
  const missingProjects = scope === 'projects' && projectIds.length === 0;
  const missingMachines = machineScope === 'machines' && machineIds.length === 0;
  const dirty = !sameBinding(draft, server);

  async function save(): Promise<void> {
    if (busy || missingProjects || missingMachines || !dirty) return;
    setBusy(true);
    setError(null);
    try {
      await put(`/api/skills/registry/${encodeURIComponent(skill.slug)}`, draft);
      onSaved(t('know.catalog.configSaved'));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-3.5 border-b border-border bg-muted/40 px-5 py-4 text-xs">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Choice className="min-h-hit-sm text-xs">
          <Switch
            aria-label={t('know.catalog.dispatchEnabledAria')}
            checked={enabled}
            disabled={busy}
            onCheckedChange={(checked) => { setEnabled(checked); setError(null); }}
          />
          <span className="font-medium text-foreground">{t('know.catalog.dispatchEnabled')}</span>
        </Choice>
        {scope === 'projects' ? <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">{t('know.catalog.skillRoundLoading')}</span>
          <select aria-label={t('know.catalog.skillRoundLoading')} value={loading} disabled={busy}
              className="rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1"
              onChange={event => { setLoading(event.target.value === 'on_demand' ? 'on_demand' : 'resident'); setError(null); }}>
              <option value={'on_demand'}>{WIKI_LOADING_LABELS.on_demand}</option>
              <option value={'resident'}>{WIKI_LOADING_LABELS.resident}</option>
            </select>
        </div> : null}
        <Badge tone="plain">{t(scope === 'global' ? 'proj.collab.nativeDelivery' : 'proj.collab.roundDelivery')}</Badge>
        <Button
          size="sm"
          variant={dirty ? 'primary' : 'secondary'}
          className="ml-auto"
          disabled={busy || missingProjects || missingMachines || !dirty}
          onClick={() => void save()}
        >
          {busy ? t('know.saving') : t('know.catalog.saveConfig')}
        </Button>
      </div>

      <div className="grid gap-3 border-t border-border/70 pt-3 xwide:grid-cols-2 xwide:gap-x-6">
        <div className="grid gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">{t('know.field.scope')}</span>
            <select aria-label={t('know.field.scope')} value={scope} disabled={busy}
              className="rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1"
              onChange={event => { setScope(event.target.value === 'global' ? 'global' : 'projects'); setError(null); }}>
              <option value={'global'}>{t('know.skills.scopeGlobal')}</option>
              <option value={'projects'}>{t('know.memory.scopeSelectedProjects')}</option>
            </select>
          </div>
          {scope === 'projects' ? (
            projects.length === 0 ? (
              <Note className="text-xs">{t('know.memory.noAgents')}</Note>
            ) : (
              <fieldset className="min-w-0">
                <legend className="sr-only">{t('know.memory.applicableProjects')}</legend>
                <ul className="flex flex-wrap gap-x-4 gap-y-0.5">
                  {projects.map((project) => (
                    <li key={project.id}>
                      <Choice className="min-h-hit-sm text-xs">
                        <Checkbox
                          checked={projectIds.includes(project.id)}
                          disabled={busy}
                          onChange={(event) => {
                            setProjectIds(event.target.checked
                              ? [...projectIds, project.id]
                              : projectIds.filter((id) => id !== project.id));
                            setError(null);
                          }}
                        />
                        {project.name}
                      </Choice>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )
          ) : null}
          {missingProjects ? <Note className="text-xs">{t('know.memory.selectProjectHint')}</Note> : null}
        </div>

        <div className="grid gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">{t('know.catalog.distributeMachines')}</span>
            <select aria-label={t('know.catalog.distributeMachines')} value={machineScope} disabled={busy}
              className="rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1"
              onChange={event => { setMachineScope(event.target.value === 'all' ? 'all' : 'machines'); setError(null); }}>
              <option value={'all'}>{t('know.machine.all')}</option>
              <option value={'machines'}>{t('know.machine.specific')}</option>
            </select>
          </div>
          {machineScope === 'machines' ? (
            machines.length === 0 ? (
              <Note className="text-xs">{t('know.catalog.noMachines')}</Note>
            ) : (
              <fieldset className="min-w-0">
                <legend className="sr-only">{t('know.catalog.applicableMachines')}</legend>
                <ul className="flex flex-wrap gap-x-4 gap-y-0.5">
                  {machines.map((machine) => (
                    <li key={machine.id}>
                      <Choice className="min-h-hit-sm text-xs">
                        <Checkbox
                          checked={machineIds.includes(machine.id)}
                          disabled={busy}
                          onChange={(event) => {
                            setMachineIds(event.target.checked
                              ? [...machineIds, machine.id]
                              : machineIds.filter((id) => id !== machine.id));
                            setError(null);
                          }}
                        />
                        <span title={machine.host}>{machine.host}</span>
                      </Choice>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )
          ) : null}
          {missingMachines ? <Note className="text-xs">{t('know.catalog.selectMachineHint')}</Note> : null}
        </div>
      </div>

      {error ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
    </div>
  );
}

export function SkillDirectoryPanel({
  dir,
  skills,
  ignored,
  projects,
  machines,
  selectedSlug = null,
  onChanged,
  onNotice,
}: {
  dir: string;
  skills: readonly DirectorySkill[];
  ignored: readonly IgnoredSkillEntry[];
  projects: readonly { id: string; name: string }[];
  machines: readonly SkillMachineOption[];
  // The skill an address named, so a link from the command palette opens that one.
  selectedSlug?: string | null;
  onChanged: () => void;
  onNotice: (notice: string) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const word = query.trim().toLowerCase();
  const shown = useMemo(
    () => (word === ''
      ? skills
      : skills.filter((skill) => `${skill.name} ${skill.slug} ${skill.description}`.toLowerCase().includes(word))),
    [skills, word],
  );
  const selected = selectedSlug ? skills.find(skill => skill.slug === selectedSlug) ?? null : shown[0] ?? null;
  const displayDir = humanizeDisplayPath(dir);
  const reader = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (reader.current) reader.current.scrollTop = 0;
  }, [selected?.slug]);

  if (skills.length === 0) {
    const search = new URLSearchParams({tab: 'sources'});
    if (selectedSlug) search.set('skill', selectedSlug);
    return <Empty title={t('know.skills.dirEmptyTitle')}>
      {t('know.skills.dirEmptyBody')}
      <Link className="mt-2 block underline underline-offset-2" to={{search: search.toString()}} replace>{t('know.skillSources.manageLink')}</Link>
    </Empty>;
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip shell:flex-row">
      <aside data-slot="skill-directory" className="flex min-h-0 min-w-0 flex-none basis-1/3 flex-col border-b border-border bg-[var(--surface-subtle)] shell:w-[300px] shell:basis-auto shell:border-r shell:border-b-0">
        <div className="flex flex-none items-center gap-1.5 border-b border-border/70 p-3">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
            <Input
              type="search"
              aria-label={t('know.skills.searchAria')}
              placeholder={t('know.skills.searchPlaceholder')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="h-8 pl-8 text-xs"
            />
          </div>
          <span className="text-xs text-faint tabular-nums">{shown.length}</span>
        </div>
        <nav data-slot="skill-list" aria-label={t('know.skills.dirTitle')} className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-2.5 [scrollbar-gutter:stable]">
          {shown.length === 0 ? (
            <Note className="px-2 py-3 text-xs">{t('know.skills.noMatch')}</Note>
          ) : (
            <ul className="grid gap-0.5">
              {shown.map((skill) => {
                const active = selected?.slug === skill.slug;
                return (
                  <li key={skill.slug} className="min-w-0">
                    <Link
                      to={`/skills?skill=${encodeURIComponent(skill.slug)}`}
                      aria-current={active ? 'true' : undefined}
                      className={cn(
                        'flex w-full flex-col gap-0.5 rounded-md no-underline px-2 py-1.5 text-left transition-colors',
                        active ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]' : 'hover:bg-hover/65',
                      )}
                    >
                      <span className={cn('line-clamp-2 text-[13px] leading-snug wrap-anywhere text-foreground', active && 'font-medium')}>{skill.name}</span>
                      <span className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-faint">
                        <span className="truncate">host:{skill.slug}</span>
                        {!skill.binding.enabled ? (
                          <span className="max-w-full rounded bg-muted px-1 text-[10px] wrap-anywhere text-muted-foreground">{t('common.disabled')}</span>
                        ) : null}
                        <span className="max-w-full rounded bg-muted px-1 text-[10px] wrap-anywhere text-muted-foreground">
                          {machineScopeLabel(skill.binding.machine_ids, machines)}
                        </span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
        <footer data-slot="skill-directory-footer" className="mt-auto min-w-0 flex-none border-t border-border/70 px-3 py-2 text-[11px] text-faint">
          <div className="flex min-w-0 items-center gap-2">
            <Folder className="size-3.5 flex-none" aria-hidden="true" />
            <span title={displayDir} className="truncate font-mono">{displayDir}</span>
          </div>
          {ignored.length > 0 ? (
            <p className="mt-1 text-waiting-foreground">{t('know.catalog.ignoredTitle', { count: ignored.length })}</p>
          ) : null}
        </footer>
      </aside>

      <article ref={reader} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        {selected === null ? (
          <div className="py-12 text-center"><Note className="text-xs">{t(selectedSlug ? 'w2.missing' : 'know.skills.selectHint')}</Note></div>
        ) : (
          <>
            <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-3.5">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold wrap-anywhere">{selected.name}</h2>
                  <Badge tone="plain" className="whitespace-normal wrap-anywhere">{`host:${selected.slug}`}</Badge>
                  {!selected.binding.enabled ? <Badge tone="ended">{t('common.disabled')}</Badge> : null}
                </div>
                <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                  <Mono className="break-all">{humanizeDisplayPath(selected.rel_path)}</Mono>
                  <span className="text-faint tabular-nums">{`${selected.bytes} B`}</span>
                </p>
              </div>
            </header>
            {/* Remount per skill: the editor's drafts belong to the skill they were read for. */}
            <BindingEditor
              key={`${selected.slug}:${JSON.stringify(selected.binding)}`}
              skill={selected}
              projects={projects}
              machines={machines}
              onSaved={(notice) => { onNotice(notice); onChanged(); }}
            />
            <div className="wide-reading grid min-w-0 gap-4 px-5 py-5">
              {selected.description ? (
                <div className="rounded-lg border border-border bg-muted/45 px-3.5 py-2.5">
                  <p className="text-xs font-medium text-muted-foreground">{t('know.catalog.triggerSection')}</p>
                  <p className="mt-1 text-sm leading-relaxed wrap-anywhere">{selected.description}</p>
                </div>
              ) : null}
              <div className="v1-doc-prose min-w-0">
                <p className="mb-2 text-xs font-medium text-muted-foreground">{t('know.field.body')}</p>
                <Markdown text={selected.body} />
              </div>
            </div>
          </>
        )}
      </article>
    </div>
  );
}
