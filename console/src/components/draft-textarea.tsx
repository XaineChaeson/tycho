import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type RefObject } from 'react';
import { cn } from '@/lib/utils';

type DraftTextareaProps = ComponentPropsWithoutRef<'textarea'> & {
  value: string;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
};

function sizeToDraft(field: HTMLTextAreaElement) {
  const scrollTop = field.scrollTop;
  field.style.height = '';
  if (!field.value) return;
  const style = getComputedStyle(field);
  const borders = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  field.style.height = (field.scrollHeight + borders) + 'px';
  field.scrollTop = scrollTop;
}

export function DraftTextarea({ value, inputRef, className, ...props }: DraftTextareaProps) {
  const localRef = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? localRef;
  const nativeSizing = globalThis.CSS?.supports?.('field-sizing', 'content');

  useLayoutEffect(() => {
    if (ref.current && !nativeSizing) sizeToDraft(ref.current);
  }, [nativeSizing, ref, value]);

  useLayoutEffect(() => {
    const field = ref.current;
    if (!field || nativeSizing || typeof ResizeObserver === 'undefined') return;
    // A split pane or viewport can rewrap the same draft. Ignore our own height changes.
    let width = field.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const next = field.getBoundingClientRect().width;
      if (next === width) return;
      width = next;
      sizeToDraft(field);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [nativeSizing, ref]);

  return <textarea {...props} rows={1} ref={ref} value={value} className={cn(
    'block box-border w-full min-w-0 max-h-[min(260px,34vh)] field-sizing-content resize-none overflow-y-auto transition-none placeholder-shown:field-sizing-fixed placeholder-shown:overflow-hidden',
    className,
  )} />;
}
