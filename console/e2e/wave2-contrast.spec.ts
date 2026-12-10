// Prevent timestamps, hints and small status labels becoming unreadable on composed console surfaces.
// Sample solid swatches with the text's ink, so font-edge antialiasing cannot skew the WCAG ratio.
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const tokens = readFileSync(new URL('../src/v1/tokens.css', import.meta.url), 'utf8');
const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : 'chromium', viewport: { width: 100, height: 3400 }, deviceScaleFactor: 1 });

interface Pair {
  surface: string;
  overlay?: string;
  fill?: string;
  ink: string;
  opacity?: number;
  minimum?: number;
}

const pairs: Pair[] = [];
const inks = ['fg-primary', 'fg-secondary', 'fg-tertiary', 'fg-faint'];
const states = ['running', 'waiting', 'failed', 'success', 'review', 'ended'];
for (const surface of ['surface-primary', 'surface-chrome', 'surface-subtle', 'surface-muted', 'surface-elevated']) {
  for (const overlay of [undefined, 'bg-hover', 'bg-active']) {
    for (const ink of inks) pairs.push({ surface, overlay, ink });
    for (const ink of [...states.map(state => `state-${state}-mark`), 'accent-focus', 'border-input']) pairs.push({surface, overlay, ink, minimum: 3});
    for (const state of states) {
      const ink = 'state-' + state;
      pairs.push({ surface, overlay, ink });
      pairs.push({ surface, overlay, fill: ink + '-soft', ink });
      for (const text of inks) pairs.push({ surface, overlay, fill: ink + '-soft', ink: text });
      // Dispatch chips dim the entire badge on hover, including its background.
      pairs.push({ surface, overlay, fill: ink + '-soft', ink, opacity: 0.85 });
    }
  }
}
for (const surface of ['surface-primary', 'surface-chrome', 'surface-elevated', 'accent-soft']) {
  pairs.push({ surface, ink: 'accent' });
}
for (const surface of ['code', 'bubble']) for (const ink of inks) pairs.push({ surface, ink });
for (const surface of ['cta-bg', 'cta-hover', 'state-failed']) pairs.push({ surface, ink: 'cta-fg' }, { surface, ink: 'cta-fg', opacity: 0.85 });
// Semantic quota bar colors and 6-hue OKLCH categorical chart palette must pass WCAG AA graphical contrast (>= 3:1).
for (const surface of ['surface-primary', 'surface-elevated']) {
  for (const ink of ['state-ok', 'state-warn', 'state-danger', 'series-1', 'series-2', 'series-3', 'series-4', 'series-5', 'series-6']) {
    pairs.push({ surface, ink, minimum: 3 });
  }
}

function luminance(rgb: readonly number[]): number {
  const [r, g, b] = rgb.map(byte => {
    const value = byte / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

for (const theme of ['light', 'dark'] as const) {
  test(`console text and graphical marks meet AA contrast in ${theme} mode`, async ({ page, browser }) => {
    await page.setContent(`<html data-ui="v1" data-theme="${theme}"><meta name="color-scheme" content="${theme}"><body style="margin:0"></body></html>`);
    await page.addStyleTag({ content: tokens });
    // Edge resolves light-dark(), then composites each translucent surface in its normal paint pipeline.
    await page.evaluate(pairs => {
      function layer(parent: HTMLElement, token?: string) {
        const node = parent.appendChild(document.createElement('div'));
        node.style.height = '4px';
        if (token) node.style.background = `var(--${token})`;
        return node;
      }
      for (const pair of pairs) {
        const surface = layer(document.body, pair.surface);
        const overlay = layer(surface, pair.overlay);
        const badge = layer(overlay, pair.fill);
        badge.style.opacity = String(pair.opacity ?? 1);
        const ink = layer(badge, pair.ink);
        ink.style.width = '4px';
      }
    }, pairs);
    const screenshot = await page.screenshot({ clip: { x: 0, y: 0, width: 8, height: pairs.length * 4 } });
    const colors = await page.evaluate(async base64 => {
      const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + base64)).blob());
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      const at = (x: number, y: number) => [...data.slice((y * bitmap.width + x) * 4, (y * bitmap.width + x) * 4 + 3)];
      return Array.from({ length: bitmap.height / 4 }, (_, row) => ({ ink: at(2, row * 4 + 2), backdrop: at(6, row * 4 + 2) }));
    }, screenshot.toString('base64'));
    const results = colors.map(({ ink, backdrop }, i) => {
      const fore = luminance(ink);
      const back = luminance(backdrop);
      return { ...pairs[i]!, ratio: (Math.max(fore, back) + 0.05) / (Math.min(fore, back) + 0.05), inkRgb: ink, backgroundRgb: backdrop };
    }).sort((a, b) => a.ratio - b.ratio);
    const minimum = results[0]!;
    console.log(JSON.stringify({ browser: browser.version(), theme, pairs: pairs.length, minimum, byInk: Object.fromEntries([...new Set(results.map(item => item.ink))].map(ink => [ink, +results.find(item => item.ink === ink)!.ratio.toFixed(3)])) }));
    for (const pair of results) expect(pair.ratio, JSON.stringify(pair)).toBeGreaterThanOrEqual(pair.minimum ?? 4.5);
  });
}
