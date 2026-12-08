// Node consumers receive both built-ins synchronously, including the canonical template keys.
import { BUILTIN_LOCALE_DEFINITIONS as metadata, type BuiltinLocaleMeta } from './metadata.ts';
import zh from './zh-CN/messages.ts';
import en from './en/messages.ts';

export type { BuiltinLocaleMeta };
export type MessageKey = keyof typeof zh;
export const BUILTIN_ZH_CN_MESSAGES = zh;
export const BUILTIN_EN_MESSAGES: Record<string, string> = en;
export const CANONICAL_LOCALE_KEYS: readonly string[] = Object.keys(zh);
export const BUILTIN_LOCALE_DEFINITIONS: readonly BuiltinLocaleMeta[] = metadata.map(pack => ({
  ...pack, messages: pack.id === 'zh-CN' ? zh : en,
}));
