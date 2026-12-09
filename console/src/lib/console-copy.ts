import { useLocalCopy } from './local-copy';
import en from './en.json';
import zh from './zh-CN.json';

export function useConsoleCopy() {
  return useLocalCopy(zh, en);
}
