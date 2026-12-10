// A page change must erase one-time plaintext, and an unqueried machine must stay quiet.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { V1ConfirmDialog } from '@/v1/primitives';
import { OneTimeSecretReveal } from './secure-action-card';
import type { NodePool } from "@/lib/types";
import { ReconcilePool, RemoteObservation } from '@/v1/compute/pool-observation';

test('one-time plaintext is rendered as text only and disappears on unmount', () => {
  const secret = 'example-ephemeral-value';
  const {container, unmount} = render(<OneTimeSecretReveal secret={secret}/>);
  expect(screen.getByText(secret)).toBeVisible();
  for (const element of container.querySelectorAll('*')) {
    expect([...element.attributes].some(a => a.value.includes(secret))).toBe(false);
  }
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(secret);
  unmount();
  expect(screen.queryByText(secret)).toBeNull();
});

test('unqueried instances add no badge', () => {
  const view = render(<RemoteObservation machine={{}}/>);
  expect(view.container).toBeEmptyDOMElement();
  view.rerender(<RemoteObservation machine={{last_remote_state:'gone', last_remote_confirmed_at:new Date().toISOString()}}/>);
  expect(view.container.querySelector('time')).toBeVisible();
});

test('pool reconciliation refreshes instance observations after a successful provider response', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({outcomes: []})));
  const refresh = vi.fn().mockResolvedValue(undefined);
  try {
    render(<ReconcilePool pool={{id:'nightly', provider:{status:'ready'}} as NodePool} disabled={false} refresh={refresh}/>);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledWith('/api/pools/nightly/compute/reconcile', expect.objectContaining({method:'POST', body:'{}'}));
    expect(await screen.findByRole('status')).toBeVisible();
  } finally { fetch.mockRestore(); }
});


test('a queued native close event from the last confirmation preserves a reopened dialog', () => {
  const onClose = vi.fn();
  const view = (open: boolean) => <V1ConfirmDialog open={open} title="Confirm" description="" confirmLabel="Apply" onConfirm={() => {}} onClose={onClose}/>;
  const {rerender} = render(view(true));
  rerender(view(false));
  rerender(view(true));
  const dialog = screen.getByRole('dialog') as HTMLDialogElement;
  expect(dialog.open).toBe(true);
  fireEvent(dialog, new Event('close'));
  expect(onClose).not.toHaveBeenCalled();
  dialog.removeAttribute('open');
  fireEvent(dialog, new Event('close'));
  expect(onClose).toHaveBeenCalledOnce();
});
