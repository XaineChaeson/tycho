import { slugifyWikiHeading } from '@shared/wiki';
import { useLayoutEffect, useState, type RefObject } from 'react';
import { Link, useLocation } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { V1SectionLabel } from '../primitives';

export function WikiReadingOutline({ body, markdown, page, vault }: {
  body: RefObject<HTMLDivElement | null>;
  markdown: string;
  page: string;
  vault: string;
}) {
  const { t } = useI18n();
  const { pathname, search, hash } = useLocation();
  const [headings, setHeadings] = useState<HTMLElement[]>([]);
  useLayoutEffect(() => {
    // Read the rendered document so setext headings, inline markup and code fences
    // follow exactly the same Markdown rules as the text the reader sees.
    const nodes = Array.from(body.current?.querySelectorAll<HTMLElement>('.prose > :is(h1,h2,h3,h4,h5,h6)') ?? []);
    nodes.forEach((node, index) => {
      node.id = 'wiki-section-' + (index + 1);
      node.tabIndex = -1;
    });
    setHeadings(nodes);
  }, [body, markdown, page, vault]);

  function jump(node: HTMLElement) {
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: 'start' });
  }
  const target = headings.find(node => '#' + node.id === hash ||
    '#heading-' + encodeURIComponent(slugifyWikiHeading(node.textContent ?? '')) === hash);
  useLayoutEffect(() => {
    if (target) jump(target);
  }, [hash, target]);

  if (!headings.length) return null;
  const params = new URLSearchParams(search);
  params.set('vault', vault);
  params.set('page', page);
  const firstLevel = headings.reduce((min, node) => Math.min(min, Number(node.tagName.slice(1))), 6);
  return <nav aria-label={t('know.wiki.tocAria')} data-slot="wiki-outline">
    <V1SectionLabel>{t('know.wiki.tocTitle')}</V1SectionLabel>
    <ul className="mt-2 border-s border-[var(--border-section)]">
      {headings.map(node => <li key={node.id}>
        <Link to={{ pathname, search: '?' + params, hash: '#' + node.id }}
          aria-current={target === node ? 'location' : undefined}
          onClick={event => { if (hash === '#' + node.id && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) jump(node); }}
          style={{ paddingInlineStart: 12 + 10 * (Number(node.tagName.slice(1)) - firstLevel) }}
          className="-ms-px block border-s border-transparent py-1.5 pe-1 text-[12.5px] leading-snug text-[var(--fg-secondary)] no-underline hover:text-[var(--accent)] aria-[current=location]:border-[var(--accent)] aria-[current=location]:text-[var(--accent)]">
          {node.textContent}
        </Link>
      </li>)}
    </ul>
  </nav>;
}
