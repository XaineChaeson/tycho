export interface BuiltinLocaleMeta {
  id: string;
  name: string;
  nativeName: string;
  shortLabel: string;
  direction: 'ltr' | 'rtl';
  fallback?: string;
  messages: Record<string, string>;
}

export const BUILTIN_LOCALE_DEFINITIONS: readonly BuiltinLocaleMeta[] = [
  {
    id: 'zh-CN',
    name: 'Chinese (Simplified)',
    nativeName: '简体中文',
    shortLabel: '中',
    direction: 'ltr',
    messages: {},
  },
  {
    id: 'en',
    name: 'English',
    nativeName: 'English',
    shortLabel: 'EN',
    direction: 'ltr',
    fallback: 'zh-CN',
    messages: {},
  },
];
