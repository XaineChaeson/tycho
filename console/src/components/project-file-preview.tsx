import { lazy, Suspense } from 'react';
import { useI18n } from '@/lib/i18n';
import type { ProjectFilePreviewProps } from './file-preview';

const Preview = lazy(async () => ({ default: (await import('./file-preview')).ProjectFilePreview }));

export function ProjectFilePreview(props: ProjectFilePreviewProps) {
  const { t } = useI18n();
  return props.file && <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
    <Preview {...props} />
  </Suspense>;
}
