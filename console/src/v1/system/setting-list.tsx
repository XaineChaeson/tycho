import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { settingShown, type LoginChoice } from '@/lib/settings';
import type { AccountsAndMachines, Setting } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath, V1Badge } from '../primitives';
import { resolveSettingDraft, SettingEditor, type SettingDraft } from './setting-editor';

export function SettingList({ settings, groupOf, showKey, logins = [], routeLogins, subscriptions = [], tierForms }: {
  settings: Setting[];
  groupOf: (setting: Setting) => string;
  showKey?: boolean;
  logins?: LoginChoice[];
  routeLogins?: Set<string>;
  subscriptions?: LoginChoice[];
  tierForms?: AccountsAndMachines['tier_forms'];
}) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const marked = params.get('setting');
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => (marked ? new Set([marked]) : new Set()));
  const [drafts, setDrafts] = useState<Record<string, SettingDraft>>({});
  useEffect(() => {
    if (!marked) return;
    setOpened(previous => (previous.has(marked) ? previous : new Set([...previous, marked])));
  }, [marked]);

  function toggle(key: string) {
    setOpened(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const groups = new Map<string, Setting[]>();
  for (const setting of settings) {
    const group = groupOf(setting);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(setting);
  }

  return <div className="grid min-w-0 gap-7">{Array.from(groups, ([group, items]) =>
    <section key={group} className="min-w-0">
      <h3 className="border-b border-border pb-2 text-sm font-semibold">{group}</h3>
      {items.map(s => {
        const open = opened.has(s.key);
        const draft = drafts[s.key] ?? null;
        const resolved = resolveSettingDraft(s, draft);
        const dirty = resolved.dirty;
        const choices = s.key === 'router.account' ? [...subscriptions, ...logins] : logins;
        const shownValue = dirty
          ? (resolved.numberMissing ? String(resolved.field) : settingShown(s, resolved.value, choices))
          : settingShown(s, s.value, choices);
        const Icon = open ? ChevronDown : ChevronRight;
        return <div
          key={s.key}
          data-setting-row={s.key}
          data-open={open ? 'true' : 'false'}
          data-dirty={dirty ? 'true' : undefined}
          className="min-w-0 border-b border-border"
        >
          <button type="button" aria-expanded={open} aria-label={t('sys.editSetting', {title:s.title})}
            onClick={() => toggle(s.key)}
            className="group grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-3 text-start hover:bg-muted/40 focus-visible:outline-2 sm:grid-cols-[minmax(0,1fr)_minmax(6rem,35%)_auto]">
            <span className="min-w-0 wrap-anywhere text-sm font-medium">
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {dirty && <span
                  data-slot="setting-dirty-dot"
                  aria-hidden="true"
                  title={t('set.dirtyDotTitle')}
                  className="inline-block size-1.5 flex-none rounded-full bg-[var(--accent)]"
                />}
                <span>{s.title}</span>
                {dirty && <V1Badge tone="waiting">{t('proj.settings.unsavedBadge')}</V1Badge>}
              </span>
              {!open && s.help && <span className="mt-1 block truncate text-xs font-normal text-muted-foreground">{s.key === 'quota.warnPercent' ? t('w3b.system.remainingHelp') : s.help}</span>}
              {showKey && <code className="block text-xs font-normal text-muted-foreground">{s.key}</code>}
            </span>
            <span className={cn(
              'col-start-1 row-start-2 min-w-0 wrap-anywhere text-xs tabular-nums sm:col-start-2 sm:row-start-1 sm:text-end',
              dirty ? 'font-medium text-[var(--accent)]' : 'text-muted-foreground',
            )}>{humanizeDisplayPath(shownValue)}</span>
            <Icon aria-hidden="true" className="col-start-2 row-span-2 row-start-1 size-4 text-muted-foreground sm:col-start-3 sm:row-span-1" />
          </button>
          {open && <SettingEditor setting={s} inline logins={s.key === 'router.account' && routeLogins ? choices.filter(l => routeLogins.has(l.id)) : choices}
            tierForms={tierForms} draft={draft} onDraftChange={change => setDrafts(previous => {
              const current = previous[s.key] ?? null;
              const next = typeof change === 'function' ? change(current) : change;
              if (current === next) return previous;
              const updated = {...previous};
              if (next === null) delete updated[s.key];
              else updated[s.key] = next;
              return updated;
            })} />}
        </div>;
      })}
    </section>
  )}</div>;
}
