import { ChartGantt, GitFork, List } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { moveTabFocus } from '../primitives';

const choices = [
  { id:'graph', key:'v1.dispatch.viewGraph', Icon:GitFork },
  { id:'timeline', key:'v1.dispatch.viewTimeline', Icon:ChartGantt },
  { id:'list', key:'v1.dispatch.viewList', Icon:List },
] as const;
export type ExecutionView = typeof choices[number]['id'];
const preference = 'tycho.execution-view';
export function executionView(raw: string | null): ExecutionView {
  let value = raw;
  try { value ??= localStorage.getItem(preference); } catch { /* Private browsing. */ }
  return choices.find(choice => choice.id === value)?.id ?? 'graph';
}
export function ViewSwitch({ value, onChange, compact }: {value: ExecutionView; onChange(view: ExecutionView): void; compact?: boolean}) {
  const {t} = useI18n();
  return <div role="tablist" aria-label={t('v1.dispatch.viewSwitchAria')} onKeyDown={moveTabFocus}
    className="inline-flex shrink-0 items-center rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-0.5">
    {choices.map(({id,key,Icon}) => <button key={id} role="tab" type="button" tabIndex={id === value ? 0 : -1} aria-selected={id === value}
      title={t(key)} onClick={() => { try { localStorage.setItem(preference,id); } catch { /* URL still carries the selection. */ } onChange(id); }}
      className="inline-flex min-h-7 max-sm:min-h-10 pointer-coarse:min-h-10 pointer-coarse:min-w-10 cursor-pointer items-center justify-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-xs text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] aria-selected:bg-[var(--surface-primary)] aria-selected:font-semibold aria-selected:text-[var(--fg-primary)]">
      <Icon className={compact ? 'size-3.5 shrink-0 @max-[500px]/dispatch:hidden' : 'size-3.5 shrink-0'} aria-hidden="true" />
      <span className={compact ? 'sr-only @max-[500px]/dispatch:not-sr-only @min-[780px]/dispatch:not-sr-only' : ''}>{t(key)}</span>
    </button>)}
  </div>;
}
