import { useLocalCopy } from '@/lib/local-copy';

export function useComputeCopy() {
  return useLocalCopy({
    limit: '并发上限', accounts: '{n} 个账号', relogin: '{n} 待重登', minQuota: '5h 最低余量',
    capacity: '这台机器暂时无法接单。请检查节点磁盘空间和待传输出。',
    unmanaged: '尚未配置实例托管，机器可通过加入令牌接入。',
  }, {
    limit: 'Run limit', accounts: '{n} accounts', relogin: '{n} need sign-in', minQuota: 'Lowest 5h balance',
    capacity: 'This machine cannot take work. Check its disk space and pending output.',
    unmanaged: 'Instance management is unconfigured. Machines can join with a pool token.',
  });
}
