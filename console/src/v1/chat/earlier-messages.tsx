import { useRef, useEffect } from 'react';
import { usePreserveReading } from '@/components/page-scroll';
import { useI18n } from '@/lib/i18n';
import { useLive, useLiveState } from '@/lib/live-context';
import { V1Button } from '../primitives';

export function EarlierMessages({ anchor }: { anchor?: string }) {
  const { t } = useI18n();
  const live = useLive();
  const { hasEarlier, loadingEarlier, earlierError, messages } = useLiveState();
  const preserve = usePreserveReading();
  const box = useRef<HTMLDivElement>(null);

  const located = useRef<string | undefined>(undefined);
  useEffect(() => {
    const viewport = box.current?.closest<HTMLElement>('[data-scroll]');
    if (!viewport || !hasEarlier || loadingEarlier || earlierError) return;
    const events = new AbortController();
    const options = { passive: true, signal: events.signal };
    const load = () => {
      if (viewport.scrollTop < 80) void live.loadEarlier(preserve);
    };
    let finger: number | undefined;
    viewport.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && e.deltaY < 0) load();
      },
      options,
    );
    viewport.addEventListener(
      'touchstart',
      (e) => {
        finger = e.touches[0]?.clientY;
      },
      options,
    );
    viewport.addEventListener(
      'touchmove',
      (e) => {
        const next = e.touches[0]?.clientY;
        if (finger !== undefined && next !== undefined && next > finger) load();
        finger = next;
      },
      options,
    );
    return () => events.abort();
  }, [hasEarlier, loadingEarlier, earlierError, live, preserve]);
  useEffect(() => {
    if (!anchor || located.current === anchor || loadingEarlier || earlierError) return;
    const viewport = box.current?.closest('[data-scroll]');
    const row = Array.from(viewport?.querySelectorAll<HTMLElement>('[data-message-id]') ?? []).find(
      (el) => el.dataset.messageId === anchor,
    );
    if (!row && hasEarlier) {
      void live.loadEarlier(preserve);
      return;
    }
    if (!row) return;
    // Prepending pages restores the old scroll offset after React commits.
    const frame = requestAnimationFrame(() => {
      if (!row.isConnected) return;
      located.current = anchor;
      preserve(() => {});
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [anchor, hasEarlier, loadingEarlier, earlierError, messages, live, preserve]);
  if (!hasEarlier) return <div ref={box} />;
  return (
    <div ref={box} className="mb-4 grid justify-items-center gap-1">
      {earlierError && (
        <p role="alert" className="text-xs text-[var(--state-failed)]">
          {earlierError}
        </p>
      )}
      <V1Button size="xs" variant="secondary" disabled={loadingEarlier} onClick={() => void live.loadEarlier(preserve)}>
        {t(loadingEarlier ? 'common.loading' : earlierError ? 'common.retry' : 'v1.chat.loadEarlier')}
      </V1Button>
    </div>
  );
}
