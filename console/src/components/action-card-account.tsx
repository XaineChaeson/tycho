import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { takesTypedLogin } from '@shared/logins.ts';
import type { ProviderDraft, ProviderForm } from '@shared/provider-form.ts';
import { accountsQuery } from '@/lib/queries';
import { CardForm, control, label, targetParam, type FormProps } from './action-card-fields';
import { useActionCardCopy } from './action-card-copy';
import { Checkbox, Choice } from './ui/checkbox';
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

export function AccountForm({ card, submit, gateway }: FormProps) {
  const copy = useActionCardCopy();
  const hintId = useId();
  const accounts = useQuery(accountsQuery);
  const fixed = targetParam(card, 'executor');
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState<ProviderDraft>();
  const [routeIndex, setRouteIndex] = useState(0);
  const [confirmed, setConfirmed] = useState(false);
  const route = gateway?.routes[routeIndex];
  const choices = Object.entries(accounts.data?.account_logins ?? {}).filter(([id, offers]) =>
    accounts.data?.executors.includes(id) && takesTypedLogin(offers.filter(o => o.available === true).map(o => o.way)));
  const executor = fixed || selected || choices[0]?.[0] || '';
  const offers = choices.find(([id]) => id === executor)?.[1];
  const providerOnly = offers !== undefined && !offers.some((offer) => offer.available === true && offer.way === 'key');
  const lines = providerOnly ? cardLineForm(accounts.data?.provider_forms?.[executor]) : undefined;
  const activeLine = lines ? draft ?? route?.provider ?? draftOf(lines.lines[0]!) : undefined;
  if (accounts.isPending) return <p role="status">{copy('loading')}</p>;
  if (accounts.isError) return <p role="alert">{copy('loadFailed')}</p>;
  const custom = lines?.lines.find(line => line.id === 'custom');
  const protocol = custom?.fields.find(field => field.name === 'api');
  if (card.params.source_account !== undefined && (!route || !custom || protocol?.kind !== 'choice'
    || !protocol.options.some(option => option.value === activeLine?.api))) {
    return <p role="alert">{copy('gatewayUnavailable')}</p>;
  }
  if (!offers || (providerOnly && !lines) || (draft && !lines?.lines.some(line => line.id === draft.line))) {
    return <p role="alert">{copy('loginUnavailable')}</p>;
  }

  const visibleLines = route && lines && custom
    ? { ...lines, lines: [{ ...custom, fields: custom.fields.filter(field => field.name !== 'baseURL') }] }
    : lines;
  const locked = !!route && !confirmed;
  return <CardForm action={copy('createAccount')} disabled={locked} send={(data) => {
    const provider = activeLine ? sendableLine(activeLine, lines) : undefined;
    const confirmed_gateway = route && confirmed && provider
      ? { version: route.version, baseURL: provider.baseURL, api: provider.api } : undefined;
    if (route) setConfirmed(false);
    submit({ executor, name: data.get('name'), credential: data.get('credential'), ...(provider ? { provider } : {}),
      ...(confirmed_gateway ? { confirmed_gateway } : {}) });
  }}>
    <div className="grid min-w-0 gap-3 @min-[26rem]/action-card:grid-cols-2">
      <label className={label}>{copy('accountName')}<input className={control} name="name" autoComplete="off" defaultValue={gateway?.name} required /></label>
      <label className={label}>{copy('executor')}<select className={control} name="executor" value={executor} disabled={!!fixed}
        onChange={(event) => { setSelected(event.target.value); setDraft(undefined); }}>
        {choices.filter(([id]) => !fixed || id === fixed).map(([id]) => <option key={id}>{id}</option>)}
      </select></label>
    </div>
    {gateway && route && <label className={label}>{copy('gatewaySource')}
      <select className={control} name="gateway" autoComplete="off" value={routeIndex} onChange={event => {
        setConfirmed(false);
        setDraft(undefined);
        setRouteIndex(Number(event.target.value));
      }}>
        {gateway.routes.map((item, index) => <option key={item.version} value={index}>{item.source}</option>)}
      </select>
    </label>}
    {visibleLines && activeLine && <LineFields form={visibleLines} draft={activeLine} disabled={false} required
      className={route ? 'items-start' : 'items-start @min-[26rem]/action-card:grid-cols-2'}
      onChange={next => { setConfirmed(false); setSelected(executor); setDraft(next); }} />}
    {activeLine?.line === 'custom' && <p className="text-xs text-muted-foreground">{copy('starterTiers')}</p>}
    {route && <div className="grid min-w-0 gap-1">
      <div aria-live="polite" className="grid min-w-0 gap-1">
        <span className="font-medium">{copy('gatewayDestination')}</span>
        <bdi dir="ltr" className="wrap-anywhere select-all">{route.provider.baseURL}</bdi>
      </div>
      <Choice className="min-h-11">
        <Checkbox name="confirm" checked={confirmed} required onChange={event => setConfirmed(event.target.checked)} />
        {copy('confirmGateway')}
      </Choice>
    </div>}
    <div className="grid gap-1.5">
      <label key={JSON.stringify([executor, activeLine?.line, activeLine?.baseURL, activeLine?.api, locked])} className={label}>
        API Key
        <input className={control} type="password" disabled={locked} name="credential" autoComplete="new-password"
          spellCheck={false} aria-describedby={hintId} required />
      </label>
      <p id={hintId} className="text-xs text-muted-foreground">{copy('accountKeyHint')}</p>
    </div>
  </CardForm>;
}
