import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'

const ROOT_DIR = join(import.meta.dirname, '..')

export const LOC_GATES = {
  fileWarnLoc: 800,
  newFileMaxLoc: 1000,
  antiMinifyAvgBpl: 95,
  antiMinifyLongLineChars: 160,
  antiMinifyLongLineMax: 20,
} as const

// Shrinking ratchet allowlist for existing oversized src/ code modules (> 800 LOC).
// Entries may only move down as files are decomposed; growing above the cap fails --strict.
export const OVERSIZED_SRC_RATCHET: Record<string, number> = {
  'src/host/hub.ts': 1254,
  'src/drivers/codex.ts': 1161,
  'src/modules/handoff.ts': 1114,
  'src/modules/work.ts': 1041,
  'src/modules/im/index.ts': 985,
  'src/store/store.ts': 981,
  'src/node/node.ts': 943,
  'src/drivers/claude.ts': 935,
  'src/host/server.ts': 921,
  'src/migration/delta.ts': 829,
}

// Flat translation data tables are reported as warnings (> 800 LOC) rather than blocking new i18n keys.
const DATA_TABLE_WARN_ONLY = new Set(['src/web/i18n.ts'])

const AUTHORED_EXTS = new Set([
  '.ts', '.tsx', '.rs', '.css', '.html', '.sh', '.ps1', '.mjs', '.cjs',
  '.json', '.toml', '.svg', '.webmanifest',
])
const ANTI_MINIFY_EXTS = new Set(['.ts', '.tsx', '.css'])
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

function inspectFile(filePath: string): { lines: number; bytes: number; avgBpl: number; linesOver160: number; maxLineChars: number } {
  const text = readFileSync(filePath, 'utf8')
  if (text.length === 0) return { lines: 0, bytes: 0, avgBpl: 0, linesOver160: 0, maxLineChars: 0 }
  const rows = text.replace(/\r?\n$/, '').split(/\r?\n/)
  const lines = rows.length
  const bytes = Buffer.byteLength(text, 'utf8')
  let linesOver160 = 0
  let maxLineChars = 0
  for (const row of rows) {
    if (row.length > LOC_GATES.antiMinifyLongLineChars) linesOver160++
    if (row.length > maxLineChars) maxLineChars = row.length
  }
  return { lines, bytes, avgBpl: +(bytes / lines).toFixed(1), linesOver160, maxLineChars }
}

export type BucketStats = { loc: number; files: number }

export type OversizedEntry = {
  path: string
  loc: number
  cap?: number
  status: 'warn' | 'fail'
}

export type AntiMinifyEntry = {
  path: string
  loc: number
  avgBpl: number
  linesOver160: number
  maxLineChars: number
}

export type LocReport = {
  buckets: {
    prodSrc: BucketStats
    web: BucketStats
    tests: BucketStats
    desktop: BucketStats
    other: BucketStats
  }
  total: BucketStats
  oversized: OversizedEntry[]
  antiMinification: AntiMinifyEntry[]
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
  const buckets = {
    prodSrc: { loc: 0, files: 0 },
    web: { loc: 0, files: 0 },
    tests: { loc: 0, files: 0 },
    desktop: { loc: 0, files: 0 },
    other: { loc: 0, files: 0 },
  }
  const oversized: OversizedEntry[] = []
  const antiMinification: AntiMinifyEntry[] = []
  const warnings: string[] = []
  const failures: string[] = []

  for (const entry of out.split('\0')) {
    if (!entry) continue
    const norm = entry.replaceAll('\\', '/')
    if (seen.has(norm) || !isCounted(norm)) continue
    seen.add(norm)
    const full = join(rootDir, norm)
    if (!existsSync(full) || !statSync(full).isFile()) continue
    const stats = inspectFile(full)

    if (norm.startsWith('src/web/')) {
      buckets.web.loc += stats.lines
      buckets.web.files++
    } else if (norm.startsWith('src/')) {
      buckets.prodSrc.loc += stats.lines
      buckets.prodSrc.files++
    } else if (norm.startsWith('tests/')) {
      buckets.tests.loc += stats.lines
      buckets.tests.files++
    } else if (norm.startsWith('desktop/src-tauri/')) {
      buckets.desktop.loc += stats.lines
      buckets.desktop.files++
    } else {
      buckets.other.loc += stats.lines
      buckets.other.files++
    }

    if (norm.startsWith('src/')) {
      const cap = OVERSIZED_SRC_RATCHET[norm]
      if (DATA_TABLE_WARN_ONLY.has(norm)) {
        if (stats.lines > LOC_GATES.fileWarnLoc) {
          oversized.push({ path: norm, loc: stats.lines, status: 'warn' })
          warnings.push(`${norm}: ${stats.lines} LOC (data table; warn > ${LOC_GATES.fileWarnLoc})`)
        }
      } else if (cap !== undefined) {
        if (stats.lines > cap) {
          oversized.push({ path: norm, loc: stats.lines, cap, status: 'fail' })
          failures.push(`${norm} grew to ${stats.lines} LOC (ratchet cap <= ${cap}; oversized src/ files may only shrink)`)
        } else if (stats.lines > LOC_GATES.fileWarnLoc) {
          oversized.push({ path: norm, loc: stats.lines, cap, status: 'warn' })
          warnings.push(`${norm}: ${stats.lines} LOC (warn > ${LOC_GATES.fileWarnLoc}, ratchet <= ${cap})`)
        }
      } else if (stats.lines > LOC_GATES.newFileMaxLoc) {
        oversized.push({ path: norm, loc: stats.lines, cap: LOC_GATES.newFileMaxLoc, status: 'fail' })
        failures.push(`${norm} is ${stats.lines} LOC (new src/ file exceeds hard cap ${LOC_GATES.newFileMaxLoc})`)
      } else if (stats.lines > LOC_GATES.fileWarnLoc) {
        oversized.push({ path: norm, loc: stats.lines, status: 'warn' })
        warnings.push(`${norm}: ${stats.lines} LOC (exceeds file bloat warning threshold ${LOC_GATES.fileWarnLoc})`)
      }

      const ext = extname(norm).toLowerCase()
      if (ANTI_MINIFY_EXTS.has(ext) && stats.lines > 0) {
        if (stats.avgBpl > LOC_GATES.antiMinifyAvgBpl || stats.linesOver160 > LOC_GATES.antiMinifyLongLineMax) {
          antiMinification.push({
            path: norm,
            loc: stats.lines,
            avgBpl: stats.avgBpl,
            linesOver160: stats.linesOver160,
            maxLineChars: stats.maxLineChars,
          })
        }
      }
    }
  }

  oversized.sort((a, b) => b.loc - a.loc)
  antiMinification.sort((a, b) => b.avgBpl - a.avgBpl || b.linesOver160 - a.linesOver160)
  if (antiMinification.length > 0) {
    warnings.push(
      `anti-minification: ${antiMinification.length} src/ file(s) exceed ${LOC_GATES.antiMinifyAvgBpl} avg BPL or >${LOC_GATES.antiMinifyLongLineMax} lines over ${LOC_GATES.antiMinifyLongLineChars} chars`,
    )
  }

  const total: BucketStats = {
    loc: buckets.prodSrc.loc + buckets.web.loc + buckets.tests.loc + buckets.desktop.loc + buckets.other.loc,
    files: buckets.prodSrc.files + buckets.web.files + buckets.tests.files + buckets.desktop.files + buckets.other.files,
  }
  return { buckets, total, oversized, antiMinification, warnings, failures }
}

if (import.meta.main) {
  const strict = process.argv.includes('--strict')
  const report = measureLoc()
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    const { buckets, total } = report
    console.log('Tycho Architectural LOC & Hygiene Check')
    console.log(`  prodSrc: ${buckets.prodSrc.loc} LOC (${buckets.prodSrc.files} files)  [src/ excl. src/web/]`)
    console.log(`  web:     ${buckets.web.loc} LOC (${buckets.web.files} files)  [src/web/]`)
    console.log(`  tests:   ${buckets.tests.loc} LOC (${buckets.tests.files} files)  [tests/, informational]`)
    console.log(`  desktop: ${buckets.desktop.loc} LOC (${buckets.desktop.files} files)  [desktop/src-tauri/]`)
    console.log(`  other:   ${buckets.other.loc} LOC (${buckets.other.files} files)  [configs, scripts, install, launcher]`)
    console.log(`  total:   ${total.loc} LOC (${total.files} files)`)
    console.log(`  guards:  src/ file warn > ${LOC_GATES.fileWarnLoc}, new file cap <= ${LOC_GATES.newFileMaxLoc}, anti-minify > ${LOC_GATES.antiMinifyAvgBpl} BPL or > ${LOC_GATES.antiMinifyLongLineMax} lines > ${LOC_GATES.antiMinifyLongLineChars}c`)

    if (report.oversized.length > 0) {
      console.log(`  [BLOAT] ${report.oversized.length} oversized src/ file(s) (> ${LOC_GATES.fileWarnLoc} LOC):`)
      for (const item of report.oversized) {
        const tag = item.status === 'fail' ? (strict ? 'FAIL' : 'OVER-CAP') : 'WARN'
        const capText = item.cap !== undefined ? ` (cap <= ${item.cap})` : ''
        console.log(`    [${tag}] ${item.path}: ${item.loc} LOC${capText}`)
      }
    }

    if (report.antiMinification.length > 0) {
      console.log(`  [ANTI-MINIFY] ${report.antiMinification.length} horizontally packed src/ file(s) (top 10 shown):`)
      for (const item of report.antiMinification.slice(0, 10)) {
        console.log(`    [WARN] ${item.path}: ${item.avgBpl} BPL, ${item.linesOver160} lines >${LOC_GATES.antiMinifyLongLineChars}c (max ${item.maxLineChars}c, ${item.loc} LOC)`)
      }
      if (report.antiMinification.length > 10) {
        console.log(`    ... and ${report.antiMinification.length - 10} more (use --json for full list)`)
      }
    }

    for (const f of report.failures) (strict ? console.error : console.log)(`  [${strict ? 'FAIL' : 'INFO/NON-STRICT'}] ${f}`)
    if (report.failures.length === 0) console.log('  [PASS] All architectural LOC guardrails satisfied.')
  }
  if (strict && report.failures.length > 0) process.exitCode = 1
}
