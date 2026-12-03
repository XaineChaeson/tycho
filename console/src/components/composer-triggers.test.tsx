import { expect, test } from 'vitest';
import {
  LARGE_PASTE_THRESHOLD,
  createPastedLogFile,
  detectComposerTrigger,
  replaceTriggerText,
} from '@/components/composer-triggers';

test('detectComposerTrigger, replaceTriggerText, and createPastedLogFile helpers work cleanly', () => {
  expect(detectComposerTrigger('$dep', 4)).toEqual({ kind: '$', query: 'dep', start: 0, end: 4 });
  expect(detectComposerTrigger('请参考 @main', 9)).toEqual({ kind: '@', query: 'main', start: 4, end: 9 });
  expect(detectComposerTrigger('foo@bar', 7)).toBeNull();
  expect(detectComposerTrigger('/us', 3)).toEqual({ kind: '/', query: 'us', start: 0, end: 3 });

  const applied = replaceTriggerText('请用 $dep 处理', { kind: '$', query: 'dep', start: 3, end: 7 }, '$部署规范 ');
  expect(applied).toEqual({ text: '请用 $部署规范  处理', caret: 9 });

  expect(LARGE_PASTE_THRESHOLD).toBe(16 * 1024);
  const file = createPastedLogFile('line1\nline2');
  expect(file.name).toMatch(/^pasted-log-.*\.txt$/);
  expect(file.type).toBe('text/plain');
});
