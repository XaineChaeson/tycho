import { useLocalCopy } from '@/lib/local-copy';
import en from './en.json';
import zh from './zh-CN.json';

export function useTimelineCopy() {
  return useLocalCopy(zh, en);
}
