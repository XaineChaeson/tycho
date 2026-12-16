import { useLayoutEffect, useRef } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';

export default function Formula({ source, display = false }: { source: string; display?: boolean }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    try {
      katex.render(source, element, { displayMode: display, throwOnError: false });
    } catch {
      // Deep nesting can exhaust the stack outside KaTeX's parse-error handling.
      element.textContent = source;
    }
  }, [source, display]);
  return <span ref={host} />;
}
