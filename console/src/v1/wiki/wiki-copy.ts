import { interpolate, type TranslationParams } from '@shared/i18n.ts';
import { useI18n } from '@/lib/i18n';
import en from './en.json';
import zh from './zh-CN.json';

type WikiText = keyof typeof zh;

export function useWikiCopy() {
  const { locale, pack, t } = useI18n();
  const base = locale === 'en' || locale === 'zh-CN' ? locale : pack?.fallback ?? locale;
  const labels = base.startsWith('zh') ? zh : en;
  return (key: WikiText, params?: TranslationParams): string => {
    // Site language packs can override these view-specific labels like other Console copy.
    const translated = t(key, params);
    return translated === key ? interpolate(labels[key], params) : translated;
  };
}
