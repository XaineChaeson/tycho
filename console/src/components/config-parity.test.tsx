// A missing renderer must fail the build. Secret fields and destructive confirmation must
// remain safe even when a form is submitted programmatically or the target disappears.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { ACTION_CARD_KINDS, type ActionCardKind, type ActionCardRecord } from '@shared/config-parity.ts';
import { serve } from '@/test/harness';
import { ACTION_CARD_RENDERERS } from './action-card-renderers';

function mount(kind: ActionCardKind, params: Record<string, unknown> = {}) {
  serve(call => {
    if (call.path === '/api/accounts') return {accounts:[], account_logins:{}, executors:[]};
    if (call.path === '/api/machines') return {machines:[], pools:[{id:'night',name:'Night builds'}]};
    if (call.path === '/api/settings') return {settings:[]};
    return {};
  });
  const Renderer = ACTION_CARD_RENDERERS[kind]!;
  const submit = vi.fn();
  const card = {id:'fixture',card_kind:kind,params} as ActionCardRecord;
  const view = render(<QueryClientProvider client={new QueryClient()}><Renderer card={card} submit={submit} complete={vi.fn()} actions={primary => <footer>{primary}</footer>}/></QueryClientProvider>);
  return {...view,submit};
}

test.each(ACTION_CARD_KINDS)('%s has an owner interface', kind => {
  expect(ACTION_CARD_RENDERERS[kind]).toBeDefined();
  expect(mount(kind).container).not.toBeEmptyDOMElement();
});

test('deletion requires the exact current pool name', async () => {
  const {container,submit} = mount('destructive_delete',{pool_id:'night'});
  const input = await screen.findByRole('textbox');
  fireEvent.change(input,{target:{value:'night builds'}});
  expect(await screen.findByRole('alert')).toBeVisible();
  fireEvent.submit(container.querySelector('form')!);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(input,{target:{value:'Night builds'}});
  fireEvent.submit(container.querySelector('form')!);
  expect(submit).toHaveBeenCalledWith({target:'pool',pool_id:'night',confirm_name:'Night builds'});
});

test('WeCom credential stays outside attributes and storage and is forgotten on unmount', () => {
  const {container,unmount,submit} = mount('wecom_secret_set');
  const input = container.querySelector('input[type=password]')!;
  fireEvent.change(input,{target:{value:'fixture-only-credential'}});
  expect(container.innerHTML + JSON.stringify([localStorage,sessionStorage])).not.toContain('fixture-only-credential');
  fireEvent.submit(container.querySelector('form')!);
  expect(submit).toHaveBeenCalledWith({secret:'fixture-only-credential'});
  unmount();
  expect(container).toBeEmptyDOMElement();
});
