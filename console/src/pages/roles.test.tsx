import { expect, test } from 'vitest';
import { waitFor, screen } from '@testing-library/react';
import { open } from '@/test/harness';

test('the retired roles route opens dispatch settings', async () => {
  const { reads } = open('#/roles');
  await waitFor(() => expect(window.location.hash).toBe('#/settings/dispatch'));
  expect(screen.queryByRole('link', { name: '职能' })).toBeNull();
  expect(reads.includes('/api/roles')).toBe(false);
});
