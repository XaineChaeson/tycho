import { useEffect, useState, type ReactNode } from 'react';
import { useBlocker } from 'react-router';
import { Button } from '@/components/ui/button';
import { Confirm, Sheet, SheetContent } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';

interface InspectorProps {
  open: boolean;
  title: ReactNode;
  children: ReactNode;
  dirty: boolean;
  busy?: boolean;
  error?: string | null;
  saveBlocked?: string | null;
  saveFeedback?: string | null;
  saveLabel?: string | undefined;
  pendingLabel?: string | undefined;
  onClose: () => void;
  onSave: () => void;
  onDiscard: () => void;
}

export function Inspector({ open, ...props }: InspectorProps) {
  return open ? <OpenInspector {...props} /> : null;
}

function OpenInspector({ title, children, dirty, busy, error, saveBlocked, saveFeedback, saveLabel, pendingLabel, onClose, onSave, onDiscard }: Omit<InspectorProps, 'open'>) {
  const { t } = useI18n();
  const [closing, setClosing] = useState(false);
  const blocker = useBlocker(dirty);
  useEffect(() => {
    if (!dirty) return;
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [dirty]);

  const saveBar = (dirty || saveFeedback) && <>
    <span role="status" className={cn('me-auto min-w-0 text-xs leading-6 text-muted-foreground',
      saveBlocked && 'flex-1 text-balance')}>
      {saveBlocked ?? saveFeedback ?? (dirty && !busy ? t('proj.settings.unsavedBarText') : null)}
    </span>
    {dirty && <>
      <Button className="pointer-coarse:min-h-10" disabled={busy} onClick={onDiscard}>{t('common.cancel')}</Button>
      <Button className={saveBlocked ? 'pointer-coarse:min-h-10 placement-save' : 'pointer-coarse:min-h-10'}
        variant="primary" disabled={busy || !!saveBlocked} onClick={onSave}>
        {busy ? pendingLabel ?? t('common.saving') : saveLabel ?? t('common.save')}
      </Button>
    </>}
  </>;
  return <Sheet open onOpenChange={next => {
    if (!next && !busy) {
      if (dirty) setClosing(true);
      else onClose();
    }
  }}>
    <SheetContent data-dirty={dirty} title={<>{title}{dirty && <span aria-hidden="true" className="ms-2 inline-block size-1.5 rounded-full bg-primary align-middle" />}</>} footer={saveBar}>
      {children}
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
    </SheetContent>
    <Confirm open={closing || blocker.state === 'blocked'} busy={busy}
      title={t('proj.settings.unsavedBarText')} confirm={t('w3b.agent.discard')}
      onCancel={() => {
        setClosing(false);
        if (blocker.state === 'blocked') blocker.reset();
      }}
      onConfirm={() => {
        setClosing(false);
        onDiscard();
        if (blocker.state === 'blocked') blocker.proceed();
        else onClose();
      }} />
  </Sheet>;
}
