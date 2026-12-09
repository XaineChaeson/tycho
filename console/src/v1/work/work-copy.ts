import { useLocalCopy } from '@/lib/local-copy';
import en from './en.json';
import zh from './zh-CN.json';

export function useWorkCopy() {
  return useLocalCopy(zh, en);
}
