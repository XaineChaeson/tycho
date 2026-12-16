// A burst that names both a wide key and a key under it used to send the narrow one as its
// own invalidation as well: TanStack cancels the in-flight read for the second one and
// starts it again, so the same answer was fetched twice, the first one thrown away.
import { QueryClient } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { collectDomainQueryKeys, invalidateDomains } from './query-bus';
import { PAGE, accountsOnlyQuery, accountsQuery, sidebarProjectsQuery } from './queries';
import { desktopDeviceQuery, desktopDevicesListQuery } from './desktop-device';

test('a scope edit refreshes that project, a machine change refreshes all desktop bindings', () => {
  const edited = collectDomainQueryKeys(['projects'], { projectId: 'edited' });
  expect(edited).toContainEqual(desktopDeviceQuery('edited').queryKey);
  expect(edited).not.toContainEqual(desktopDeviceQuery('other').queryKey);
  const changed = collectDomainQueryKeys(['machines']);
  expect(changed).toContainEqual(desktopDeviceQuery().queryKey.slice(0, 1));
  expect(changed).toContainEqual(desktopDevicesListQuery.queryKey);
});

test('a key already under another collected key is not collected a second time', () => {
  // `allPage` is `[PAGE]`, which by prefix covers every `[PAGE, ...]` read.
  expect(collectDomainQueryKeys(['overview', 'allPage'])).toEqual([[PAGE]]);
  expect(collectDomainQueryKeys(['tasks', 'allPage'], { taskId: 't1' })).toEqual([['tasks'], [PAGE]]);
  // A key of another root is not covered by `[PAGE]`.
  expect(collectDomainQueryKeys(['allPage', 'approvals'])).toEqual([[PAGE], ['approvals']]);
  // Keys that only share a root, and the same key asked for by two domains, stay one each.
  expect(collectDomainQueryKeys(['quota', 'overview'])).toEqual([
    [PAGE, 'quota'],
    accountsQuery.queryKey,
    accountsOnlyQuery.queryKey,
    [PAGE, 'overview'],
    [PAGE, 'unassigned'],
  ]);
});

test('a scoped approval invalidation takes the one Task read with it', () => {
  expect(collectDomainQueryKeys(['tasks'])).toContainEqual(sidebarProjectsQuery.queryKey);
  expect(collectDomainQueryKeys(['approvals'])).toEqual([['approvals'], sidebarProjectsQuery.queryKey]);
  expect(collectDomainQueryKeys(['approvals'], { taskId: 't1' })).toEqual([['approvals'], sidebarProjectsQuery.queryKey, [PAGE, 'task', 't1']]);
});

test('one burst asks each read once, and never one already inside another', async () => {
  const client = new QueryClient();
  const asked = vi.spyOn(client, 'invalidateQueries').mockImplementation(async () => undefined);

  await invalidateDomains(client, ['overview', 'tasks', 'allPage'], { taskId: 't1' });
  // `[PAGE, 'task', 't1']`, `[PAGE, 'overview']` and `[PAGE, 'unassigned']` are inside `[PAGE]`.
  expect(asked.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([['tasks'], [PAGE]]);
  expect(asked).toHaveBeenCalledTimes(2);
});
