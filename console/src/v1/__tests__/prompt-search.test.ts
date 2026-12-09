// Searching a full ID must not select a different ID with the same short suffix or expose the full token.
import { expect, test } from 'vitest';
import { searchPrompt } from '../wiki/prompt-search';

test('full and abbreviated identifiers, partial identifiers, and a match crossing sections', () => {
  const a = '01M8X2HPR83N9RZW8BZAJ74EZ6';
  const b = '01M8X2HPR03N0RZW8BZAJ74EZ6';
  const first = '🌙' + a + '甲';
  const text = first + '乙' + b;
  const boundary = Array.from(first).length;
  const sections = [
    {kind:'charter' as const, label:'身份', start_char:0, end_char:boundary},
    {kind:'skills' as const, label:'技能', start_char:boundary, end_char:Array.from(text).length},
  ];
  for (const query of [a,'8X2HPR83']) {
    const result = searchPrompt(text, sections, query);
    expect(result.map(s => s.label)).toEqual(['身份']);
    expect(result[0]!.words.filter(w => w.hit).map(w => w.text)).toEqual(['#4ez6']);
  }
  expect(searchPrompt(text, sections, '#4ez6')).toHaveLength(2);
  expect(searchPrompt(text, sections, '甲乙').map(s => s.words.filter(w => w.hit).map(w => w.text))).toEqual([['甲'],['乙']]);
});
