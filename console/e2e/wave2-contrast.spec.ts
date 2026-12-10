// Prevent timestamps, hints and small status labels becoming unreadable on composed console surfaces.
// Sample solid swatches with the text's ink, so font-edge antialiasing cannot skew the WCAG ratio.
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const tokens = readFileSync(new URL('../src/v1/tokens.css', import.meta.url), 'utf8');
const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : 'chromium', viewport: { width: 100, height: 3600 }, deviceScaleFactor: 1 });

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
const agentColors = ['slate', 'indigo', 'sky', 'teal', 'emerald', 'amber', 'rose', 'violet'] as const;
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
// Selected main-agent and sub-lead capsule pending count badges invert the CTA pair (`bg-[var(--cta-fg)] text-[var(--cta-bg)]` on `bg-[var(--cta-bg)]`).
pairs.push({ surface: 'cta-bg', fill: 'cta-fg', ink: 'cta-bg', minimum: 4.5 });
// Semantic quota bar colors and 6-hue OKLCH categorical chart palette must pass WCAG AA graphical contrast (>= 3:1).
for (const surface of ['surface-primary', 'surface-elevated']) {
  for (const ink of ['state-ok', 'state-warn', 'state-danger', 'series-1', 'series-2', 'series-3', 'series-4', 'series-5', 'series-6']) {
    pairs.push({ surface, ink, minimum: 3 });
  }
}
// Agent identity marks must pass WCAG AA text contrast (>= 4.5:1) across all 8 curated hues.
for (const color of agentColors) {
  pairs.push({ surface: `agent-${color}-bg`, ink: `agent-${color}-fg`, minimum: 4.5 });
}

function luminance(rgb: readonly number[]): number {
  const [r, g, b] = rgb.map(byte => {
    const value = byte / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function rgbDistance(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

function rgbSpread(rgb: readonly number[]): number {
  return Math.max(rgb[0]!, rgb[1]!, rgb[2]!) - Math.min(rgb[0]!, rgb[1]!, rgb[2]!);
}

interface SurfaceProbe {
  id: string;
  surface: string;
  overlay?: string;
}

const surfaceProbes: SurfaceProbe[] = [
  { id: 'chrome', surface: 'surface-chrome' },
  { id: 'primary', surface: 'surface-primary' },
  { id: 'subtle', surface: 'surface-subtle' },
  { id: 'elevated', surface: 'surface-elevated' },
  { id: 'muted', surface: 'surface-muted' },
  { id: 'primary+hover', surface: 'surface-primary', overlay: 'bg-hover' },
  { id: 'primary+active', surface: 'surface-primary', overlay: 'accent-soft' },
  { id: 'chrome+hover', surface: 'surface-chrome', overlay: 'bg-hover' },
  { id: 'chrome+active', surface: 'surface-chrome', overlay: 'accent-soft' },
  ...agentColors.map(color => ({ id: `agent-${color}-bg`, surface: `agent-${color}-bg` })),
];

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
    const selectedCapsuleBadge = results.find(item => item.surface === 'cta-bg' && item.fill === 'cta-fg' && item.ink === 'cta-bg');
    expect(selectedCapsuleBadge, `${theme}: selected capsule pending badge pair must be audited`).toBeDefined();
    expect(selectedCapsuleBadge!.ratio, `${theme}: selected main-agent/sub-lead pending badge contrast`).toBeGreaterThanOrEqual(4.5);
  });

  test(`console surface-pair hierarchy and interactive states are visibly layered in ${theme} mode`, async ({ page }) => {
    await page.setContent(`<html data-ui="v1" data-theme="${theme}"><meta name="color-scheme" content="${theme}"><body style="margin:0"></body></html>`);
    await page.addStyleTag({ content: tokens });
    await page.evaluate(probes => {
      for (const probe of probes) {
        const outer = document.body.appendChild(document.createElement('div'));
        outer.style.height = '4px';
        outer.style.width = '8px';
        outer.style.background = `var(--${probe.surface})`;
        if (probe.overlay) {
          const inner = outer.appendChild(document.createElement('div'));
          inner.style.height = '4px';
          inner.style.width = '8px';
          inner.style.background = `var(--${probe.overlay})`;
        }
      }
    }, surfaceProbes);
    const screenshot = await page.screenshot({ clip: { x: 0, y: 0, width: 8, height: surfaceProbes.length * 4 } });
    const samples = await page.evaluate(async base64 => {
      const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + base64)).blob());
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      const at = (x: number, y: number) => [...data.slice((y * bitmap.width + x) * 4, (y * bitmap.width + x) * 4 + 3)];
      return Array.from({ length: bitmap.height / 4 }, (_, row) => at(4, row * 4 + 2));
    }, screenshot.toString('base64'));
    const byId = Object.fromEntries(surfaceProbes.map((p, i) => [p.id, samples[i]!]));
    const lum = (id: string) => luminance(byId[id]!);

    if (theme === 'light') {
      // Crisp light hierarchy: pure white elevated cards > canvas > subtle inset > chrome rail > muted chips.
      expect(lum('elevated'), 'elevated > primary').toBeGreaterThan(lum('primary'));
      expect(lum('primary'), 'primary > subtle').toBeGreaterThan(lum('subtle'));
      expect(lum('subtle'), 'subtle > chrome').toBeGreaterThan(lum('chrome'));
      expect(lum('chrome'), 'chrome > muted').toBeGreaterThan(lum('muted'));
    } else {
      // Layered obsidian dark hierarchy: recessed chrome rail < canvas < subtle < elevated cards < muted chips.
      expect(lum('chrome'), 'chrome < primary').toBeLessThan(lum('primary'));
      expect(lum('primary'), 'primary < subtle').toBeLessThan(lum('subtle'));
      expect(lum('subtle'), 'subtle < elevated').toBeLessThan(lum('elevated'));
      expect(lum('elevated'), 'elevated < muted').toBeLessThan(lum('muted'));
    }

    // Meaningful visual separation between neighboring surface pairs (prevent flat washed-out layers).
    const separationPairs: Array<[string, string, number]> = [
      ['elevated', 'primary', 6],
      ['primary', 'chrome', 6],
      ['elevated', 'chrome', 14],
      ['primary', 'muted', 14],
      ['primary+hover', 'primary', 6],
      ['chrome+hover', 'chrome', 6],
      ['primary+active', 'primary', 12],
      ['primary+active', 'primary+hover', 8],
      ['chrome+active', 'chrome', 12],
      ['chrome+active', 'chrome+hover', 8],
    ];
    for (const [a, b, minDist] of separationPairs) {
      const dist = rgbDistance(byId[a]!, byId[b]!);
      expect(dist, `${theme}: ${a} (${byId[a]}) vs ${b} (${byId[b]}) distance`).toBeGreaterThanOrEqual(minDist);
    }

    // Chromatic agent identity backgrounds must carry perceptible hue tint (not near-gray).
    for (const color of agentColors) {
      if (color === 'slate') continue;
      const rgb = byId[`agent-${color}-bg`]!;
      expect(rgbSpread(rgb), `${theme}: agent-${color}-bg (${rgb}) chroma spread`).toBeGreaterThanOrEqual(14);
    }
  });
}
