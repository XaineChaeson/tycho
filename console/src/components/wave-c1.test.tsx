// A page change must erase one-time plaintext, and an unqueried machine must stay quiet.
import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { OneTimeSecretReveal } from './secure-action-card';
import { RemoteObservation } from '@/v1/compute/pool-observation';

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
