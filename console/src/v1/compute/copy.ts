import { useLocalCopy } from '@/lib/local-copy';
import zh from '@/locales/zh/settings.json';
import en from '@/locales/en/settings.json';

export function useComputeCopy() {
  return useLocalCopy(zh, en);
}
