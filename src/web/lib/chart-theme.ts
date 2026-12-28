const TOKEN_MAP = {
  canvas: 'surface-canvas',
  ground: 'surface-ground',
  rail: 'surface-rail',
  subtle: 'surface-subtle',
  card: 'surface-card',
  panel: 'surface-overlay',
  code: 'surface-code',
  borderSubtle: 'stroke-subtle',
  border: 'stroke-default',
  borderStrong: 'stroke-strong',
  ink: 'ink-primary',
  inkSecondary: 'ink-secondary',
  inkTertiary: 'ink-tertiary',
  onAccent: 'ink-on-accent',
  accent: 'accent',
  accentSoft: 'accent-soft',
  accentStroke: 'accent-stroke',
  success: 'status-success-fg',
  successBg: 'status-success-bg',
  info: 'status-info-fg',
  infoBg: 'status-info-bg',
  warning: 'status-warning-fg',
  warningBg: 'status-warning-bg',
  danger: 'status-danger-fg',
  dangerBg: 'status-danger-bg',
  muted: 'status-neutral-fg',
  neutralBg: 'status-neutral-bg',
  chart1: 'chart-1',
  chart2: 'chart-2',
  chart3: 'chart-3',
  chart4: 'chart-4',
  chart5: 'chart-5',
  chartGrid: 'chart-grid',
  dotOk: 'dot-ok',
  dotWarn: 'dot-warn',
  dotDanger: 'dot-danger',
  dotInfo: 'dot-info',
  dotMuted: 'dot-muted',
} as const

type TokenKey = keyof typeof TOKEN_MAP

export type ChartTokens = Record<TokenKey, string> & {
  palette: readonly [string, string, string, string, string]
}

/**
 * Resolves light-dark() design tokens from tokens.css into concrete computed sRGB/OKLCH strings
 * safe for Apache ECharts SVG/Canvas renderers without leaking raw light-dark() syntax or using cssText.
 */
export function resolveChartTokens(host?: HTMLElement | null): ChartTokens {
  const parent = host ?? (typeof document !== 'undefined' ? document.body : null)
  if (!parent || typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    const empty = Object.fromEntries(Object.keys(TOKEN_MAP).map((k) => [k, ''])) as Record<TokenKey, string>
    return { ...empty, palette: ['', '', '', '', ''] }
  }
  const probe = document.createElement('span')
  probe.className = 'sr-only pointer-events-none'
  probe.setAttribute('aria-hidden', 'true')
  parent.appendChild(probe)
  const resolved = {} as Record<TokenKey, string>
  try {
    for (const [key, cssVar] of Object.entries(TOKEN_MAP) as Array<[TokenKey, string]>) {
      probe.style.color = `var(--${cssVar})`
      resolved[key] = getComputedStyle(probe).color
    }
  } finally {
    probe.remove()
  }
  return {
    ...resolved,
    palette: [resolved.chart1, resolved.chart2, resolved.chart3, resolved.chart4, resolved.chart5],
  }
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}
