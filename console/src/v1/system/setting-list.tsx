import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { settingShown, type LoginChoice } from '@/lib/settings';
import type { AccountsAndMachines, Setting } from '@/lib/types';
import { SettingEditor, type SettingDraft } from './setting-editor';

export function SettingList({ settings, groupOf, showKey, logins = [], routeLogins, tierForms }: {
  settings: Setting[];
  groupOf: (setting: Setting) => string;
  showKey?: boolean;
  logins?: LoginChoice[];
  routeLogins?: Set<string>;
  tierForms?: AccountsAndMachines['tier_forms'];
}) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const marked = params.get('setting');
  const [opened, setOpened] = useState(marked);
  const [drafts, setDrafts] = useState<Record<string, SettingDraft>>({});
  useEffect(() => { setOpened(marked); }, [marked]);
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
        const open = s.key === opened;
        const Icon = open ? ChevronDown : ChevronRight;
        return <div key={s.key} className="min-w-0 border-b border-border">
          <button type="button" aria-expanded={open} aria-label={t('sys.editSetting', {title:s.title})}
            onClick={() => setOpened(open ? null : s.key)}
            className="group grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-3 text-start hover:bg-muted/40 focus-visible:outline-2 sm:grid-cols-[minmax(0,1fr)_minmax(6rem,35%)_auto]">
            <span className="min-w-0 wrap-anywhere text-sm font-medium">{s.title}
              {!open && s.help && <span className="mt-1 block truncate text-xs font-normal text-muted-foreground">{s.key === 'quota.warnPercent' ? t('w3b.system.remainingHelp') : s.help}</span>}
              {showKey && <code className="block text-xs font-normal text-muted-foreground">{s.key}</code>}
            </span>
            <span className="col-start-1 row-start-2 min-w-0 wrap-anywhere text-xs text-muted-foreground tabular-nums sm:col-start-2 sm:row-start-1 sm:text-end">{settingShown(s,s.value,logins)}</span>
            <Icon aria-hidden="true" className="col-start-2 row-span-2 row-start-1 size-4 text-muted-foreground sm:col-start-3 sm:row-span-1" />
          </button>
          {open && <SettingEditor setting={s} inline logins={s.key === 'router.account' && routeLogins ? logins.filter(l => routeLogins.has(l.id)) : logins}
            tierForms={tierForms} draft={drafts[s.key] ?? null} onDraftChange={change => setDrafts(previous => {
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
