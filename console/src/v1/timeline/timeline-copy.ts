import { useLocalCopy } from '@/lib/local-copy';
import en from './en.json';
import zh from './zh-CN.json';

export function useTimelineCopy() {
  return useLocalCopy(zh, en);
}

export function taskActivity(copy: ReturnType<typeof useTimelineCopy>, stat: { running: number; verifying: number; held: number }) {
  return [
    stat.verifying && copy('graph.batchVerify', { count: stat.verifying }),
    stat.running && copy('graph.batchRunning', { count: stat.running }),
    stat.held && copy('graph.batchHeld', { count: stat.held }),
  ].filter(Boolean).join(' · ');
}
