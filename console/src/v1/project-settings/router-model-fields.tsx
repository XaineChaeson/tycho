import { useId } from 'react';
import type { RouterModel, RouterModelView } from '@shared/router-model.ts';
import { useI18n } from '@/lib/i18n';
import { humanizeDisplayPath } from '../primitives';

const selectClass =
  'min-h-[var(--hit)] min-w-0 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)] disabled:bg-[var(--surface-muted)] pointer-coarse:min-h-12 pointer-coarse:text-base';

export function RouterModelFields({
  view,
  value,
  disabled,
  changed,
  onChange,
}: {
  view?: RouterModelView;
  value?: RouterModel | null;
  disabled: boolean;
  changed: boolean;
  onChange: (selection: RouterModel | null) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  if (!view) return null;
  const models = changed ? [] : view.models;
  const model = value?.model ?? view.inherited.model;
  const efforts = models.find(item => item.id === model)?.efforts ?? [];
  function field(key: keyof RouterModel, options: string[]) {
    const held = value?.[key] ?? '';
    const inherited = key === 'effort' && model !== view?.inherited.model ? undefined : view?.inherited[key];
    const name = id + key;
    return (
      <div className="grid min-w-0 gap-1.5">
        <label className="font-medium" htmlFor={name}>
          {t(key === 'model' ? 'router.choice.model' : 'router.choice.effort')}
        </label>
        <select
          autoComplete="off"
          id={name}
          className={selectClass}
          name={'router_' + key}
          value={held}
          aria-describedby={id}
          disabled={disabled || (!options.length && !held)}
          onChange={event => {
            const selected = event.target.value;
            const next = { ...value };
            if (selected) next[key] = selected;
            else delete next[key];
            onChange(Object.keys(next).length ? next : null);
          }}
        >
          <option value="">
            {t('router.choice.default')}
            {inherited ? ' · ' + humanizeDisplayPath(inherited) : ''}
          </option>
          {held && !options.includes(held) && (
            <option value={held} disabled>
              {humanizeDisplayPath(held)} · {t('router.choice.unavailable')}
            </option>
          )}
          {options.map(option => (
            <option key={option} value={option}>
              {humanizeDisplayPath(option)}
            </option>
          ))}
        </select>
      </div>
    );
  }
  const incompatible = value?.effort && !efforts.includes(value.effort);
  return (
    <div className="grid min-w-0 gap-2">
      <div className="grid min-w-0 gap-3 sm:grid-cols-2 sm:gap-4">
        {field(
          'model',
          models.map(item => item.id),
        )}
        {field('effort', efforts)}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--fg-secondary)]">
        <p id={id} role="status" className="wrap-anywhere leading-5">
          {changed
            ? t('router.choice.refresh')
            : incompatible
              ? t('router.choice.mismatch')
              : view.problem
                ? humanizeDisplayPath(view.problem)
                : t('router.choice.hint')}
        </p>
        {value && (
          <button
            type="button"
            className="min-h-8 text-[var(--accent)] hover:underline focus-visible:outline-2 pointer-coarse:min-h-12"
            disabled={disabled}
            onClick={() => onChange(null)}
          >
            {t('router.choice.reset')}
          </button>
        )}
      </div>
    </div>
  );
}
