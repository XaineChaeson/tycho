import { useSyncExternalStore, type KeyboardEvent } from 'react';

const query = '(pointer: coarse)';
function subscribe(listener: () => void) {
  const media = window.matchMedia(query);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}
function coarsePointer() {
  return window.matchMedia(query).matches;
}

export function useCoarsePointer() {
  return useSyncExternalStore(subscribe, coarsePointer);
}

export function sendsOnEnter(event: KeyboardEvent<HTMLTextAreaElement>, coarse: boolean) {
  return event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229
    && (!coarse || event.metaKey || event.ctrlKey);
}
