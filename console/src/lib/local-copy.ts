import { interpolate, type TranslationParams } from '@shared/i18n.ts';
import { useI18n } from '@/lib/i18n';

export function useLocalCopy<K extends string>(zh: Record<K, string>, en: Record<K, string>) {
  const { locale, pack, t } = useI18n();
  const base = locale === 'en' || locale === 'zh-CN' ? locale : pack?.fallback ?? locale;
  const labels = base.startsWith('zh') ? zh : en;
  return (key: K, params?: TranslationParams): string => {
    // Site language packs can override these view-specific labels like other Console copy.
    const translated = t(key, params);
    return translated === key ? interpolate(labels[key], params) : translated;
  };
}
