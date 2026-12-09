import { defineConfig } from 'astro/config';
import { sections } from './scripts/catalog.mjs';
import { sectionAnchors } from './scripts/section-anchors.mjs';
import { unified } from '@astrojs/markdown-remark';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://xainechaeson.github.io',
  base: '/tycho',
  trailingSlash: 'always',
  markdown: { processor: unified({ remarkPlugins: [sectionAnchors] }) },
  integrations: [starlight({
    title: 'Tycho',
    logo: { src: '../assets/tycho-logo.svg' },
    favicon: '/tycho-logo.svg',
    defaultLocale: 'en',
    locales: { en: { label: 'English', lang: 'en' }, zh: { label: '简体中文', lang: 'zh-CN' } },
    components: { MarkdownContent: './src/components/ArticleContent.astro', Search: './src/components/DocSearch.astro' },
    customCss: ['./src/styles/docs.css'],
    sidebar: sections.map(([label, zh, slugs]) => ({
      label, translations: { 'zh-CN': zh }, collapsed: true, items: slugs.map(slug => ({ slug })),
    })),
  })],
});
