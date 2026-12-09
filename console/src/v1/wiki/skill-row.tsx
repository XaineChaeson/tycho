import { ChevronRight } from 'lucide-react';
import { Link } from 'react-router';
import type { ReactNode } from 'react';
import { t } from '@shared/i18n.ts';
import { useI18n } from '@/lib/i18n';

const desktopColumns = '@min-[38rem]/skills:grid-cols-[minmax(8rem,0.75fr)_minmax(0,1.5fr)_minmax(4rem,0.45fr)_7rem]';

export function skillScopeLabel(projectLimited: boolean, machines: readonly string[] | null): string {
  if (machines?.length === 0) return t('know.machine.unassigned');
  const limits = [
    projectLimited && t('proj.collab.projectScope'),
    machines && t('know.machine.specific'),
  ].filter(Boolean);
  return limits.join(' · ') || t('know.skills.scopeGlobal');
}

export function SkillList({children}: {children:ReactNode}) {
  const { t } = useI18n();
  return <>
    <div aria-hidden="true" className={`hidden gap-x-3 px-2 py-2 text-xs text-muted-foreground @min-[38rem]/skills:grid ${desktopColumns}`}>
      <span>{t('nav.skills')}</span><span>{t('know.skills.purpose')}</span>
      <span>{t('proj.collab.filterSource')}</span><span className="text-right">{t('know.wiki.metaScope')}</span>
    </div>
    <ul className="divide-y divide-border border-y border-border">{children}</ul>
  </>;
}

interface SkillRowProps {
  name: string;
  description: string;
  source: string;
  scope: string;
  slug?: string;
  children?: ReactNode;
}

export function SkillRow({name, description, source, scope, slug, children}: SkillRowProps) {
  const rowClass = [
    'group/row grid min-h-11 cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-2 py-2 text-sm',
    'text-foreground no-underline hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
    desktopColumns,
  ].join(' ');
  const cells = <>
      <span className="truncate font-medium group-hover/row:underline group-focus-visible/row:underline">{name}</span>
      <span className="col-start-1 row-start-2 truncate text-xs text-muted-foreground @min-[38rem]/skills:col-auto @min-[38rem]/skills:row-auto">{description}</span>
      <span className="col-start-2 row-start-2 max-w-28 truncate text-right text-xs text-muted-foreground @min-[38rem]/skills:col-auto @min-[38rem]/skills:row-auto @min-[38rem]/skills:text-left">{source}</span>
      <span className="col-start-2 row-start-1 inline-flex max-w-32 items-center justify-end gap-1 justify-self-end text-xs text-muted-foreground group-hover/row:text-foreground @min-[38rem]/skills:col-auto @min-[38rem]/skills:row-auto">
        <span className="truncate">{scope}</span><ChevronRight className="size-3.5 shrink-0 group-open/local:rotate-90" aria-hidden="true"/>
      </span>
  </>;
  return <li>{slug
    ? <Link id={'skill-row-' + slug} to={'?skill=' + encodeURIComponent(slug)} aria-haspopup="dialog" preventScrollReset className={rowClass}>{cells}</Link>
    : <details className="group/local"><summary className={rowClass}>{cells}</summary><div className="px-2 pb-3 text-sm leading-relaxed">{children}</div></details>}
  </li>;
}
