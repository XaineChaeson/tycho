import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { ProviderDraft, ProviderForm } from '@shared/provider-form.ts';
import { accountsQuery } from '@/lib/queries';
import { CardForm, control, label, targetParam, type FormProps } from './action-card-fields';
import { useActionCardCopy } from './action-card-copy';
import { draftOf, LineFields, sendableLine } from './provider-steps';

function cardLineForm(declared: ProviderForm | undefined): ProviderForm | undefined {
  const official = declared?.lines.find((line) => line.id === 'official');
  if (!declared || !official) return undefined;
  return {
    ...declared,
    lines: [official, ...declared.lines.filter((line) => line !== official).map((line) => ({
      ...line, fields: line.fields.filter((field) => field.kind !== 'more'),
    }))],
  };
}

export function AccountForm({ card, submit }: FormProps) {
  const copy = useActionCardCopy();
  const hintId = useId();
  const accounts = useQuery(accountsQuery);
  const fixed = targetParam(card, 'executor');
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState<ProviderDraft>();
  const choices = Object.entries(accounts.data?.account_logins ?? {}).filter(([, offers]) =>
    offers.some((offer) => offer.available && (offer.way === 'key' || offer.way === 'provider')));
  const executor = fixed || selected || choices[0]?.[0] || '';
  const offers = choices.find(([id]) => id === executor)?.[1];
  const providerOnly = offers !== undefined && !offers.some((offer) => offer.available && offer.way === 'key');
  const lines = executor === 'dsh' ? cardLineForm(accounts.data?.provider_forms?.[executor]) : undefined;
  const activeLine = lines ? draft ?? draftOf(lines.lines[0]!) : undefined;
  if (accounts.isPending) return <p role="status">{copy('loading')}</p>;
  if (accounts.isError) return <p role="alert">{copy('loadFailed')}</p>;
  if (!offers || (executor === 'dsh' && !lines)) return <p role="alert">{copy('targetUnavailable')}</p>;

  return <CardForm action={copy('createAccount')} send={(data) => {
    const provider = activeLine ? sendableLine(activeLine, lines) : providerOnly ? { line: 'official' } : undefined;
    submit({ executor, name: data.get('name'), credential: data.get('credential'), ...(provider ? { provider } : {}) });
  }}>
    <div className="grid min-w-0 gap-3 @min-[26rem]/action-card:grid-cols-2">
      <label className={label}>{copy('accountName')}<input className={control} name="name" required /></label>
      <label className={label}>{copy('executor')}<select className={control} name="executor" value={executor} disabled={!!fixed}
        onChange={(event) => { setSelected(event.target.value); setDraft(undefined); }}>
        {choices.filter(([id]) => !fixed || id === fixed).map(([id]) => <option key={id}>{id}</option>)}
      </select></label>
    </div>
    {lines && activeLine && <LineFields form={lines} draft={activeLine} disabled={false} required
      className="items-start @min-[26rem]/action-card:grid-cols-2" onChange={setDraft} />}
    {activeLine?.line === 'custom' && <p className="text-xs text-muted-foreground">{copy('dshStarterTiers')}</p>}
    <div className="grid gap-1.5">
      <label key={`${executor}:${activeLine?.line ?? ''}`} className={label}>
        API Key
        <input className={control} type="password" name="credential" autoComplete="new-password"
          spellCheck={false} aria-describedby={hintId} required />
      </label>
      <p id={hintId} className="text-xs text-muted-foreground">{copy('accountKeyHint')}</p>
    </div>
  </CardForm>;
}
