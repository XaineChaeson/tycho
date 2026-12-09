import { CloseReferencedPreview, useFileReferenceTarget } from './file-reference-action';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { PREVIEW_EDITABLE_SELECTOR } from '@shared/preview-keys.ts';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';

export interface PreviewNavigation {
  index: number;
  count: number;
  onSelect: (index: number) => void;
}

export function stepPreview(navigation: PreviewNavigation | undefined, direction: number) {
  if (!navigation) return;
  const next = navigation.index + direction;
  if (next >= 0 && next < navigation.count) navigation.onSelect(next);
}

function handleArrow(event: KeyboardEvent<HTMLElement>, navigation?: PreviewNavigation) {
  if (!navigation || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  if (!(event.target instanceof HTMLElement) || !event.currentTarget.contains(event.target)) return;
  if (event.target.closest(PREVIEW_EDITABLE_SELECTOR)) return;
  event.preventDefault();
  event.stopPropagation();
  stepPreview(navigation, event.key === 'ArrowLeft' ? -1 : 1);
}

export function PreviewWindow({ open, onOpenChange, onCloseAutoFocus, navigation, slot, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  navigation?: PreviewNavigation;
  slot: string;
  children: ReactNode;
}) {
  const target = useFileReferenceTarget();
  const referenced = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const windowRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = windowRef.current;
    if (!dialog?.open) return;
    // A page switch can remove the focused body control or disable its navigation button.
    const focused = document.activeElement;
    if (!dialog.contains(focused) || focused?.matches(':disabled')) dialog.focus({ preventScroll: true });
  }, [navigation?.index]);
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Content asChild aria-describedby={undefined}
        onOpenAutoFocus={event => {
          const dialog = event.target as HTMLDialogElement;
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          // Native modality also handles platform close requests while an embedded viewer owns focus.
          if (!dialog.open) {
            if (typeof dialog.showModal === 'function') dialog.showModal();
            else dialog.setAttribute('open', '');
          }
        }}
        onCloseAutoFocus={event => {
          if (referenced.current && target?.focus) {
            referenced.current = false;
            event.preventDefault();
            target.focus();
            return;
          }
          onCloseAutoFocus?.(event);
          if (!event.defaultPrevented) {
            event.preventDefault();
            opener.current?.focus({preventScroll: true});
          }
        }}
        onEscapeKeyDown={event => event.stopPropagation()}
        onKeyDown={event => handleArrow(event, navigation)}>
        <dialog ref={windowRef} data-slot={slot}
          onCancel={event => { event.preventDefault(); event.stopPropagation(); onOpenChange(false); }}
          onClick={event => {
            if (event.target !== event.currentTarget) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onOpenChange(false);
          }}
          className={slot === 'image-lightbox'
            ? 'fixed z-50 flex-col open:flex'
            : `fixed z-50 max-h-none max-w-none flex-col overflow-hidden border-0 bg-raised p-0 text-sm text-foreground shadow-dialog open:flex backdrop:bg-overlay ${slot === 'sheet'
              ? 'inset-y-0 right-0 left-auto m-0 h-dvh w-[min(960px,95vw)]'
              : 'inset-0 m-auto h-[92dvh] w-[94vw] rounded-2xl'}`}
        >
          <CloseReferencedPreview value={() => { referenced.current = true; onOpenChange(false); }}>{children}</CloseReferencedPreview>
        </dialog>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function PreviewHeader({ title, navigation, closeLabel, status, variant = 'default' }: {
  title: string; navigation?: PreviewNavigation; closeLabel?: string; status?: ReactNode; variant?: 'default' | 'lightbox';
}) {
  const { t } = useI18n();
  const isLightbox = variant === 'lightbox';
  const btnClass = isLightbox ? 'v1-lightbox-btn !size-10 !min-h-10 !min-w-10 !rounded-full !border-0 !p-0' : undefined;
  return <header className={isLightbox
    ? 'v1-lightbox-header'
    : 'flex flex-none flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border px-4 py-2'}>
    <Dialog.Title className={isLightbox
      ? 'min-w-0 max-w-full flex-1 truncate text-sm font-medium'
      : 'min-w-0 max-w-full flex-1 truncate text-sm font-semibold'} title={title}>{title}</Dialog.Title>
    {navigation && <div className="inline-flex shrink-0 items-center gap-1">
      <Button type="button" variant="ghost" size="icon-sm" className={btnClass} aria-label={t('proj.preview.previous')}
        disabled={navigation.index === 0} onClick={() => stepPreview(navigation, -1)}><ChevronLeft aria-hidden="true"/></Button>
      <span aria-live="polite" aria-atomic="true" className={isLightbox
        ? 'whitespace-nowrap px-1 font-mono text-xs tabular-nums'
        : 'whitespace-nowrap text-xs tabular-nums'}>{navigation.index + 1} / {navigation.count}</span>
      <Button type="button" variant="ghost" size="icon-sm" className={btnClass} aria-label={t('proj.preview.next')}
        disabled={navigation.index + 1 >= navigation.count} onClick={() => stepPreview(navigation, 1)}><ChevronRight aria-hidden="true"/></Button>
    </div>}
    {status}
    <Dialog.Close asChild><Button type="button" variant="ghost" size="icon-sm" className={btnClass} aria-label={closeLabel ?? t('proj.preview.close')}><X aria-hidden="true"/></Button></Dialog.Close>
  </header>;
}
