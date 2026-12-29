import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { ALL_RULES, runUiSpecCheck, stripCommentsPreserveLines, type RuleId } from '../scripts/ui-spec-check.ts'

const REPO_ROOT = join(import.meta.dirname, '..')

function withFixture(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p19-ui-spec-'))
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}

function assertOnlyRuleFails(files: Record<string, string>, expectedRule: RuleId, minCount = 1): void {
  withFixture(files, (dir) => {
    const report = runUiSpecCheck(dir)
    assert.equal(report.ok, false, `Expected ${expectedRule} to fail`)
    assert.ok(report.rules[expectedRule].count >= minCount, `Expected >= ${minCount} violation(s) for ${expectedRule}, got ${report.rules[expectedRule].count}`)
    for (const id of ALL_RULES) {
      if (id === expectedRule) continue
      assert.equal(report.rules[id].count, 0, `Unexpected violation in sibling rule ${id}: ${JSON.stringify(report.violations)}`)
    }
  })
}

function assertAllPass(files: Record<string, string>): void {
  withFixture(files, (dir) => {
    const report = runUiSpecCheck(dir)
    assert.equal(report.ok, true, `Expected 0 violations, got: ${JSON.stringify(report.violations, null, 2)}`)
  })
}

const MINI_TOKENS = `:root {
  --surface-rail: light-dark(#f5f7fa, #11141b);
  --surface-card: light-dark(#ffffff, #1c212d);
  --surface-overlay: light-dark(#ffffff, #242a38);
  --surface-hover: light-dark(#eaedf3, #2a3142);
  --stroke-default: light-dark(#d5dce6, #353e51);
  --stroke-focus: light-dark(#2c4ece, #8ea8ff);
  --ink-primary: light-dark(#141b29, #edf1f7);
  --ink-on-accent: light-dark(#ffffff, #0d1733);
  --accent: light-dark(#2c4ece, #8ea8ff);
  --accent-hover: light-dark(#2340b0, #a6bcff);
  --status-info-bg: light-dark(#e8f1ff, #1a2d4d);
  --status-info-fg: light-dark(#1b4699, #9cc4ff);
  --status-info-stroke: light-dark(#b8d2fb, #34568a);
  --status-success-bg: light-dark(#e4f5ed, #14362a);
  --status-success-fg: light-dark(#0f5c41, #7de0b7);
  --status-success-stroke: light-dark(#a6dfc5, #29634e);
  --status-danger-bg: light-dark(#fde9ee, #451c27);
  --status-danger-fg: light-dark(#a11535, #ffa6ba);
  --status-danger-stroke: light-dark(#f4b8c6, #85384b);
}
`

test('comment stripping preserves line numbers and ignores URLs, strings, and JSX apostrophes', () => {
  const src = [
    '// transition-all #ff0000 font-weight: 550',
    'const url = "https://example.com/#view"',
    '/* <details><select><dialog> */',
    'export const El = () => <p>It\'s live at https://tycho.dev</p>',
    'const re = /https?:\\/\\//',
  ].join('\n')
  const stripped = stripCommentsPreserveLines(src, 'ts')
  assert.equal(stripped.split('\n').length, src.split('\n').length)
  assert.equal(stripped.includes('transition-all'), false)
  assert.equal(stripped.includes('#ff0000'), false)
  assert.equal(stripped.includes('<details>'), false)
  assert.equal(stripped.includes('https://example.com/#view'), true)
  assert.equal(stripped.includes('https://tycho.dev'), true)
  assert.equal(stripped.includes('/https?:\\/\\//'), true)
})

test('Rule 1 (no-raw-hex): rejects raw hexes and accepts tokens.css, theme-color meta, and hash routes', () => {
  assertOnlyRuleFails({ 'src/web/components/Bad.tsx': 'export const A = () => <div style={{ color: "#ff00aa" }} />' }, 'no-raw-hex')
  assertOnlyRuleFails({ 'src/web/app.css': '.bad { color: #abc; background: #11223344; }' }, 'no-raw-hex', 2)
  assertAllPass({
    'src/web/tokens.css': MINI_TOKENS,
    'src/web/lib/i18n-react.ts': "meta.content = isDark ? '#11141b' : '#f5f7fa'\n",
    'src/web/components/Good.tsx': [
      '// #ff0000 inside comment is ignored',
      'export const Good = () => <a href="#settings" data-route="#t=new" data-target="#view">Go</a>',
    ].join('\n'),
  })
})

test('Rule 2 (no-transition-all): rejects transition-all in web and launcher, accepts explicit transitions', () => {
  assertOnlyRuleFails({ 'src/web/components/Bad.tsx': 'export const A = () => <div className="transition-all duration-150" />' }, 'no-transition-all')
  assertOnlyRuleFails({ 'desktop/launcher/index.html': '<style>.btn { transition: all 140ms ease; }</style>' }, 'no-transition-all')
  assertAllPass({
    'src/web/components/Good.tsx': '// transition-all\nexport const Good = () => <div className="transition-[opacity,transform] duration-[var(--duration-fast)]" />',
    'desktop/launcher/index.html': '<style>/* transition: all */ .btn { transition: background-color 140ms ease; }</style>',
  })
})

test('Rule 3 (no-font-weight-550): rejects 550 weight and accepts 400/500/600', () => {
  assertOnlyRuleFails({ 'src/web/app.css': '.a { font-weight: 550; }' }, 'no-font-weight-550')
  assertOnlyRuleFails({ 'src/web/components/Bad.tsx': 'export const A = () => <span className="font-[550]" />' }, 'no-font-weight-550')
  assertAllPass({ 'src/web/components/Good.tsx': 'export const A = () => <span className="font-medium font-semibold" />' })
})

test('Rule 4 (no-raw-legacy-primitives): rejects <details>, <select>, <dialog>, window.confirm/alert/prompt', () => {
  assertOnlyRuleFails({ 'src/web/components/Bad1.tsx': 'export const A = () => <details><summary>Hi</summary></details>' }, 'no-raw-legacy-primitives')
  assertOnlyRuleFails({ 'src/web/components/Bad2.tsx': 'export const A = () => <select><option>1</option></select>' }, 'no-raw-legacy-primitives')
  assertOnlyRuleFails({ 'src/web/components/Bad3.tsx': 'export const A = () => <dialog open />' }, 'no-raw-legacy-primitives')
  assertOnlyRuleFails({ 'src/web/components/Bad4.tsx': 'export const ask = () => window.confirm("ok?")' }, 'no-raw-legacy-primitives')
  assertAllPass({
    'src/web/components/Good.tsx': [
      '// <details> <select> <dialog> window.alert("nope")',
      'export const A = () => <Collapsible title="Details"><span>Body</span></Collapsible>',
    ].join('\n'),
  })
})

test('Rule 5 (no-raw-checkbox-radio): rejects raw checkbox/radio inputs and accepts text inputs & Base UI', () => {
  assertOnlyRuleFails({ 'src/web/components/Bad1.tsx': 'export const A = () => <input type="checkbox" checked />' }, 'no-raw-checkbox-radio')
  assertOnlyRuleFails({
    'src/web/components/Bad2.tsx': 'export const A = ({ multi }: { multi: boolean }) => <input\n  type={multi ? "checkbox" : "radio"}\n/>',
  }, 'no-raw-checkbox-radio')
  assertAllPass({
    'src/web/components/Good.tsx': 'export const A = () => <><input type="text" /><Checkbox checked onCheckedChange={() => {}} /></>',
  })
})

test('Rule 6 (no-html5-draggable): rejects JSX draggable prop but allows ECharts JS object key draggable:', () => {
  assertOnlyRuleFails({ 'src/web/components/Bad1.tsx': 'export const A = () => <div draggable>item</div>' }, 'no-html5-draggable')
  assertOnlyRuleFails({ 'src/web/components/Bad2.tsx': 'export const A = () => <li draggable={true}>item</li>' }, 'no-html5-draggable')
  assertAllPass({
    'src/web/components/project/WikiGraph.tsx': [
      'export const opt = { series: [{ type: "graph", draggable: true }] }',
      'export const Chart = () => <div data-opt={JSON.stringify({ draggable: true })} />',
    ].join('\n'),
  })
})

test('Rule 7 (motion-reduce-on-loops): requires motion-reduce:animate-none on animate-spin/pulse/bounce/ping (incl. multi-line expressions)', () => {
  assertOnlyRuleFails({ 'src/web/components/Bad1.tsx': 'export const A = () => <Loader2 className="h-4 w-4 animate-spin" />' }, 'motion-reduce-on-loops')
  assertOnlyRuleFails({ 'src/web/components/Bad2.tsx': 'export const A = () => <div className="animate-pulse rounded-control" />' }, 'motion-reduce-on-loops')
  assertOnlyRuleFails({
    'src/web/components/Bad3.tsx': [
      'const BAD_SPIN = [',
      '  "h-4 w-4",',
      '  "animate-spin",',
      '].join(" ")',
      'export const A = () => <Loader2 className={BAD_SPIN} />',
    ].join('\n'),
  }, 'motion-reduce-on-loops')
  assertAllPass({
    'src/web/components/Good.tsx': [
      'const SPIN = "animate-spin motion-reduce:animate-none"',
      'const MULTI_SPIN = [',
      '  "h-4 w-4 animate-spin",',
      '  "motion-reduce:animate-none",',
      '].join(" ")',
      'export const A = ({ busy }: { busy: boolean }) => (',
      '  <>',
      '    <Loader2 className={cn("h-4 w-4", busy && "animate-spin motion-reduce:animate-none")} />',
      '    <Loader2 className={MULTI_SPIN} />',
      '  </>',
      ')',
    ].join('\n'),
  })
})

test('Rule 8 (no-hardcoded-z-index): rejects z-[40]/z-[60] and accepts z-[var(--z-*)]', () => {
  assertOnlyRuleFails({ 'src/web/components/Bad.tsx': 'export const A = () => <div className="fixed z-[60]" />' }, 'no-hardcoded-z-index')
  assertAllPass({ 'src/web/components/Good.tsx': 'export const A = () => <div className="fixed z-[var(--z-select)] relative z-10" />' })
})

test('Rule 9 (no-naked-outline-none): flags naked outline-none, focus-visible:outline-0, and top-level control constants', () => {
  assertOnlyRuleFails({
    'src/web/components/Bad1.tsx': 'export const A = () => <textarea className="outline-none focus-visible:border-accent" />',
  }, 'no-naked-outline-none')
  assertOnlyRuleFails({
    'src/web/components/Bad2.tsx': 'export const A = () => <div><BaseSelect.Input className="outline-none focus-visible:outline-none" /></div>',
  }, 'no-naked-outline-none')
  assertOnlyRuleFails({
    'src/web/components/Bad3.tsx': 'export const A = () => <button className="outline-none focus-visible:outline-0">Go</button>',
  }, 'no-naked-outline-none')
  assertOnlyRuleFails({
    'src/web/components/Bad4.tsx': [
      'const BAD_BTN_CLS = "rounded px-2 outline-none"',
      'export const A = () => <button className={BAD_BTN_CLS}>Go</button>',
    ].join('\n'),
  }, 'no-naked-outline-none')
  assertOnlyRuleFails({
    'src/web/components/Bad5.tsx': 'export const BAD_INPUT_CLS = "rounded border outline-none"\n',
  }, 'no-naked-outline-none')
  assertAllPass({
    'src/web/components/Good.tsx': [
      'const GOOD_BTN_CLS = "rounded outline-none focus-visible:shadow-ring"',
      'const POPUP_CLS = "rounded border bg-panel outline-none"',
      'export const Good = () => {',
      '  const ref = useRef<HTMLInputElement | null>(null)',
      '  return (',
      '    <>',
      '      <textarea className="outline-none focus-visible:border-accent focus-visible:shadow-ring" />',
      '      <div className="focus-within:border-accent focus-within:shadow-ring">',
      '        <input ref={ref} className="outline-none" />',
      '      </div>',
      '      <button className={GOOD_BTN_CLS}>OK</button>',
      '      <SegmentedControl<\'key\' | \'code\'> value="key" className={`px-2 ${true ? `text-ui` : "text-caption"}`} />',
      '      <BaseDialog.Popup className={POPUP_CLS}>Modal</BaseDialog.Popup>',
      '    </>',
      '  )',
      '}',
    ].join('\n'),
  })
})

test('Rule 10 (no-resting-low-opacity): flags resting opacity-10..80 in JSX, template literals & top-level constants', () => {
  assertOnlyRuleFails({
    'src/web/components/Bad1.tsx': 'export const A = () => <Button className="opacity-70 group-hover:opacity-100">Rename</Button>',
  }, 'no-resting-low-opacity')
  assertOnlyRuleFails({
    'src/web/components/Bad2.tsx': 'export const A = () => <code className="opacity-80">abc123</code>',
  }, 'no-resting-low-opacity')
  assertOnlyRuleFails({
    'src/web/components/Bad3.tsx': [
      'const BAD_CARD_CLS = [',
      '  "rounded-card border",',
      '  "opacity-65",',
      '].join(" ")',
      'export const A = () => <div className={BAD_CARD_CLS}>Card</div>',
    ].join('\n'),
  }, 'no-resting-low-opacity')
  assertOnlyRuleFails({
    'src/web/components/Bad4.tsx': 'export const A = ({ x }: { x: boolean }) => <div className={`px-2 ${x ? `text-ui` : "text-caption"} opacity-70`} />',
  }, 'no-resting-low-opacity')
  assertOnlyRuleFails({
    'src/web/components/Bad5.tsx': 'export const A = () => <SegmentedControl<\'key\' | \'code\'> className="opacity-70" />',
  }, 'no-resting-low-opacity')
  assertAllPass({
    'src/web/components/Good.tsx': [
      'const ITEM_CLS = "data-[disabled]:opacity-55"',
      'export const Good = ({ disabled, isDragSource }: { disabled: boolean; isDragSource: boolean }) => (',
      '  <>',
      '    <Button className="disabled:opacity-55 data-[disabled]:opacity-45">Save</Button>',
      '    <button className={cn("opacity-0 group-hover:opacity-100", disabled && "opacity-55")}>Edit</button>',
      '    <div className={cn(ITEM_CLS, isDragSource && "opacity-40")}>Row</div>',
      '    <ArrowUpDown className="h-3 w-3 opacity-50" aria-hidden="true" />',
      '  </>',
      ')',
    ].join('\n'),
  })
})

test('Rule 11 (no-toast-ending-hidden): rejects data-[ending-style]:hidden in ui/', () => {
  assertOnlyRuleFails({
    'src/web/components/ui/Toast.tsx': 'export const T = () => <div className="data-[ending-style]:hidden" />',
  }, 'no-toast-ending-hidden')
  assertAllPass({
    'src/web/components/ui/Toast.tsx': 'export const T = () => <div className="data-[ending-style]:opacity-0 data-[ending-style]:-translate-y-2" />',
  })
})

test('Rule 12 (desktop-token-parity): catches hex drift across manifest, launcher, i18n-react, and lib.rs', () => {
  assertOnlyRuleFails({
    'src/web/tokens.css': MINI_TOKENS,
    'src/web/manifest.webmanifest': '{"background_color": "#f5f6f9", "theme_color": "#2c4ece"}',
  }, 'desktop-token-parity')

  assertOnlyRuleFails({
    'src/web/tokens.css': MINI_TOKENS,
    'desktop/launcher/index.html': '<style>:root { --surface-rail: #f5f6f9; }</style>',
  }, 'desktop-token-parity')

  assertOnlyRuleFails({
    'src/web/tokens.css': MINI_TOKENS,
    'desktop/src-tauri/src/lib.rs': 'const S = `#tycho-desktop-update-bar { --tdu-accent: #123456; }`;',
  }, 'desktop-token-parity')

  assertAllPass({
    'src/web/tokens.css': MINI_TOKENS,
    'src/web/manifest.webmanifest': '{"background_color": "#f5f7fa", "theme_color": "#2c4ece"}',
    'src/web/lib/i18n-react.ts': "meta.content = isDark ? '#11141b' : '#f5f7fa'\n",
    'desktop/launcher/index.html': [
      '<meta name="theme-color" content="#f5f7fa" media="(prefers-color-scheme: light)" />',
      '<meta name="theme-color" content="#11141b" media="(prefers-color-scheme: dark)" />',
      '<style>',
      ':root { --surface-rail: #f5f7fa; --accent: #2c4ece; }',
      '@supports (color: light-dark(white, black)) { :root { --surface-rail: light-dark(#f5f7fa, #11141b); } }',
      '@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --surface-rail: #11141b; } }',
      '</style>',
    ].join('\n'),
    'desktop/src-tauri/src/lib.rs': [
      '#tycho-desktop-update-bar { --tdu-bg: #ffffff; --tdu-accent: #2c4ece; }',
      '@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) #tycho-desktop-update-bar { --tdu-bg: #242a38; --tdu-accent: #8ea8ff; } }',
      ':root[data-theme="dark"] #tycho-desktop-update-bar { --tdu-bg: #242a38; --tdu-accent: #8ea8ff; }',
    ].join('\n'),
  })
})

test('DESIGN.md frontmatter schema compliance & zero legacy drifts', () => {
  const md = readFileSync(join(REPO_ROOT, 'src/web/DESIGN.md'), 'utf8')
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)
  assert.ok(fmMatch, 'DESIGN.md must start with YAML frontmatter')
  const topKeys = fmMatch[1]!.split(/\r?\n/).filter((l) => /^[a-z][a-z0-9_-]*:/.test(l)).map((l) => l.split(':')[0]!)
  const allowed = new Set(['name', 'description', 'colors', 'typography', 'rounded', 'spacing', 'components'])
  for (const k of topKeys) assert.ok(allowed.has(k), `Unexpected DESIGN.md frontmatter key: ${k}`)
  for (const token of ['surface-ground', 'surface-code', 'surface-user-bubble', 'stroke-user-bubble', 'status-danger-hover-bg', '2xl']) {
    assert.ok(fmMatch[1]!.includes(`${token}:`), `DESIGN.md frontmatter missing ${token}`)
  }
  for (const symbol of ['FolderBrowserDialog', 'FolderPickerField', 'Motion Choreography Specification', 'npm run ui:check']) {
    assert.ok(md.includes(symbol), `DESIGN.md missing required section/primitive: ${symbol}`)
  }
  const bannedLegacy = /\.manage\b|\.module-page\b|\.btn\b|\.status-pill\b|toggleSwitch\(|dataTable\(|deleteProjectModal|style\.cssText|@floating-ui|Accounts & Machines|Knowledge & Skills|dialog\[open\]/
  assert.equal(bannedLegacy.test(md), false, 'DESIGN.md must contain zero legacy drifts')
})

test('live repository satisfies all 12 UI spec guardrail rules (0 violations)', () => {
  const report = runUiSpecCheck(REPO_ROOT)
  assert.equal(report.ok, true, `Live repo UI spec violations:\n${report.violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`).join('\n')}`)
  assert.equal(ALL_RULES.every((r) => report.rules[r].passed), true)
})
