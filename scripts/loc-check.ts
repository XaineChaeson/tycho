import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'

const ROOT_DIR = join(import.meta.dirname, '..')

// Baseline at 8020d693 (Phase 12): 57,602 total = 50,515 nonWeb + 7,087 web
export const LOC_BASELINE = { commit: '8020d693', web: 7087, nonWeb: 50515, total: 57602 } as const
export const LOC_GATES = { webWarn: 7500, webMax: 7800, nonWebDeltaMax: 1200, totalMax: 59500 } as const

const AUTHORED_EXTS = new Set([
  '.ts', '.tsx', '.rs', '.css', '.html', '.sh', '.ps1', '.mjs', '.cjs',
  '.json', '.toml', '.svg', '.webmanifest',
])
const EXCLUDED_PREFIXES = ['dist/', 'node_modules/', 'target/', 'desktop/src-tauri/target/', 'evidence/', '.local/']
const EXCLUDED_BASENAMES = new Set(['package-lock.json', 'Cargo.lock', 'yarn.lock', 'pnpm-lock.yaml'])

function isCounted(relPath: string): boolean {
  const norm = relPath.replaceAll('\\', '/')
  if (EXCLUDED_PREFIXES.some((p) => norm.startsWith(p))) return false
  const base = norm.slice(norm.lastIndexOf('/') + 1)
  if (EXCLUDED_BASENAMES.has(base) || base.endsWith('.lock')) return false
  const ext = extname(base).toLowerCase()
  return ext !== '.md' && AUTHORED_EXTS.has(ext)
}

function countLines(filePath: string): number {
  const text = readFileSync(filePath, 'utf8')
  return text.length === 0 ? 0 : text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0)
}

export type LocReport = {
  web: number
  nonWeb: number
  nonWebDelta: number
  total: number
  webFiles: number
  nonWebFiles: number
  warnings: string[]
  failures: string[]
}

export function measureLoc(rootDir: string = ROOT_DIR): LocReport {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const seen = new Set<string>()
  let web = 0, nonWeb = 0, webFiles = 0, nonWebFiles = 0

  for (const entry of out.split('\0')) {
    if (!entry) continue
    const norm = entry.replaceAll('\\', '/')
    if (seen.has(norm) || !isCounted(norm)) continue
    seen.add(norm)
    const full = join(rootDir, norm)
    if (!existsSync(full) || !statSync(full).isFile()) continue
    const lines = countLines(full)
    if (norm.startsWith('src/web/')) { web += lines; webFiles++ }
    else { nonWeb += lines; nonWebFiles++ }
  }

  const nonWebDelta = nonWeb - LOC_BASELINE.nonWeb
  const total = web + nonWeb
  const warnings: string[] = []
  const failures: string[] = []
  if (web > LOC_GATES.webWarn) warnings.push(`web LOC ${web} exceeds review warning threshold (${LOC_GATES.webWarn})`)
  if (web > LOC_GATES.webMax) failures.push(`web LOC ${web} exceeds hard cap (${LOC_GATES.webMax})`)
  if (nonWebDelta > LOC_GATES.nonWebDeltaMax) {
    failures.push(`nonWeb delta +${nonWebDelta} (${nonWeb} vs ${LOC_BASELINE.nonWeb}) exceeds hard cap (+${LOC_GATES.nonWebDeltaMax})`)
  }
  if (total > LOC_GATES.totalMax) failures.push(`total LOC ${total} exceeds hard release cap (${LOC_GATES.totalMax})`)
  return { web, nonWeb, nonWebDelta, total, webFiles, nonWebFiles, warnings, failures }
}

if (import.meta.main) {
  const strict = process.argv.includes('--strict')
  const report = measureLoc()
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    const sign = report.nonWebDelta >= 0 ? '+' : ''
    console.log(`Tycho LOC Check (baseline ${LOC_BASELINE.commit}: nonWeb=${LOC_BASELINE.nonWeb}, web=${LOC_BASELINE.web}, total=${LOC_BASELINE.total})`)
    console.log(`  web:         ${report.web} (${report.webFiles} files; warn > ${LOC_GATES.webWarn}, cap <= ${LOC_GATES.webMax})`)
    console.log(`  nonWeb:      ${report.nonWeb} (${report.nonWebFiles} files)`)
    console.log(`  nonWebDelta: ${sign}${report.nonWebDelta} (cap <= +${LOC_GATES.nonWebDeltaMax})`)
    console.log(`  total:       ${report.total} (cap <= ${LOC_GATES.totalMax})`)
    for (const w of report.warnings) console.warn(`  [WARN] ${w}`)
    for (const f of report.failures) (strict ? console.error : console.log)(`  [${strict ? 'FAIL' : 'INFO/NON-STRICT'}] ${f}`)
    if (report.failures.length === 0) console.log('  [PASS] All LOC gates satisfied.')
  }
  if (strict && report.failures.length > 0) process.exitCode = 1
}
