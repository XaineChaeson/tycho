import type { ComponentType, ReactNode } from 'react';
import type { GatewayCardDraft } from '@shared/provider-form.ts';
import type { ActionCardRecord } from '@shared/config-parity.ts';
import { humanizeDisplayPath } from '@/v1/primitives';
import { useActionCardCopy } from './action-card-copy';

export interface FormProps {
  actions: (primary?: ReactNode) => ReactNode;
  card: ActionCardRecord;
  gateway?: GatewayCardDraft;
  submit: (body: Record<string, unknown>) => void;
  complete: (body: Record<string, unknown>) => void;
}
export type ActionCardRenderer = ComponentType<FormProps>;
export const control = 'min-h-10 min-w-0 w-full rounded-md border border-[var(--border-input)] bg-[var(--surface-elevated)] px-3 py-1.5';
export const label = 'grid min-w-0 gap-1.5';
export const form = 'secure-card-form grid min-w-0 max-w-xl gap-3 text-sm';

export function targetParam(card: ActionCardRecord, ...keys: string[]) {
  for (const key of keys) {
    const value = card.params[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export function CardForm({children, send, action, disabled, danger}: {
  children: ReactNode; send: (data: FormData) => void; action: string; disabled?: boolean; danger?: boolean;
}) {
  return <form className={form} method="post" autoComplete="off" onSubmit={e => {
    e.preventDefault();
    if (!disabled && e.currentTarget.reportValidity()) send(new FormData(e.currentTarget));
  }}>{children}<button type="submit" disabled={disabled} data-danger={danger || undefined}>{action}</button></form>;
}

export type Choice = {id:string; name:string};
export function TargetSelect({title, choices, value, fixed, change}: {
  title:string; choices:readonly Choice[]; value:string; fixed?:boolean; change:(id:string)=>void;
}) {
  const copy = useActionCardCopy();
  return <label className={label}>{title}<select className={control} required value={value} disabled={fixed} onChange={e=>change(e.target.value)}>
    <option value="">{copy('chooseTarget')}</option>
    {choices.filter(item => !fixed || item.id === value).map(item =>
      <option key={item.id} value={item.id}>{humanizeDisplayPath(item.name)}</option>)}
  </select></label>;
}
