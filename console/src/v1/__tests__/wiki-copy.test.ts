// Protect the inspector and grant editor from untranslated labels or mismatched interpolation fields.
import { describe, expect, it } from 'vitest';
import zh from '../wiki/zh-CN.json';
import en from '../wiki/en.json';

describe('Wiki workspace copy', () => {
  it('has a nonempty English and Chinese label with the same parameters for every key', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    const params = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(en[key].trim(), key).not.toBe('');
      expect(zh[key].trim(), key).not.toBe('');
      expect(params(en[key]), key).toEqual(params(zh[key]));
    }
  });
});
