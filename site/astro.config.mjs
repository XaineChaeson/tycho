import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://xainechaeson.github.io',
  base: '/tycho',
  trailingSlash: 'always',
  integrations: [starlight({
    title: 'Tycho',
    logo: { src: '../assets/tycho-logo.svg' },
    favicon: '/tycho-logo.svg',
    defaultLocale: 'en',
    locales: { en: { label: 'English', lang: 'en' }, zh: { label: '简体中文', lang: 'zh-CN' } },
    customCss: ['./src/styles/docs.css'],
    sidebar: [
      { slug: 'tutorial/first-run' },
      { label: 'Reference', translations: { zh: '精确参考' }, items: [
        { slug: 'reference/wiki' }, { slug: 'reference/settings' }, { slug: 'reference/cli' },
      ] },
      { label: 'Project', translations: { zh: '项目' }, items: [
        { slug: 'about/security' }, { slug: 'about/contributing' }, { slug: 'notes/releases' },
      ] },
    ],
  })],
});
