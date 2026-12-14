import { lazy, Suspense } from 'react';
import { useI18n } from '@/lib/i18n';
import type { ProjectFilePreviewProps } from './file-preview';

const Preview = lazy(async () => ({ default: (await import('./file-preview')).ProjectFilePreview }));

export function ProjectFilePreview(props: ProjectFilePreviewProps) {
  const { t } = useI18n();
  return props.file && <Suspense fallback={
    <span role="status" className="pointer-events-none fixed inset-0 z-50 m-auto h-fit w-fit rounded-lg bg-raised px-4 py-2 text-sm text-foreground shadow-dialog">
      {t('common.loading')}
    </span>
  }>
    <Preview {...props} />
  </Suspense>;
}
