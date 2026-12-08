import { useLayoutEffect, useRef } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';

export default function Formula({ source, display = false }: { source: string; display?: boolean }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (host.current) katex.render(source, host.current, { displayMode: display, throwOnError: false });
  }, [source, display]);
  return <span ref={host} />;
}
