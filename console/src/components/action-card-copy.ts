import { useLocalCopy } from '@/lib/local-copy';
import en from './action-card.en.json';
import zh from './action-card.zh-CN.json';

export type ActionCardCopyKey = keyof typeof zh;

export function useActionCardCopy() {
  return useLocalCopy(zh, en);
}
