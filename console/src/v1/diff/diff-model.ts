// Pure TypeScript data model for Orca-style side-by-side Code Diff (`console/src/v1/diff/**`):
// - Unified & Split side-by-side patch parsing
// - Compact path-compressed folder tree builder (zero wrapping of long paths)
// - Strict per-(taskId, runId, revision) annotation scope key so identical file paths across
//   different runs or revisions never leak draft annotations.
import { t as translate } from '@shared/i18n.ts';
import type { FileChange, TaskDiffFile } from '@/lib/types';

export interface ParsedDiffLine {
  key: string;
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  prefix: string;
  content: string;
}

export interface SplitDiffRow {
  key: string;
  kind: 'hunk' | 'meta' | 'pair';
  headerText?: string;
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

export interface V1LineAnnotation {
  id: string;
  scopeKey: string;
  runId: string | null;
  revision: number | null;
  path: string;
  line: number;
  code: string;
  comment: string;
  commit: string | null;
}

export interface DiffTreeDirNode {
  kind: 'dir';
  id: string;
  name: string;
  fullPath: string;
  children: DiffTreeNode[];
  fileCount: number;
}

export interface DiffTreeFileNode {
  kind: 'file';
  id: string;
  name: string;
  dirPath: string;
  file: TaskDiffFile;
}

export type DiffTreeNode = DiffTreeDirNode | DiffTreeFileNode;

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Canonical isolation key for line annotations: separates identical file paths across
 * different tasks, runs, and task revisions.
 */
export function annotationScopeKey(
  taskId: string,
  runId?: string | null,
  revision?: number | null,
): string {
  return `${taskId}::run=${runId || 'latest'}::rev=${revision ?? 0}`;
}

export function parseUnifiedPatch(patch: string): ParsedDiffLine[] {
  if (!patch) return [];
  const rawLines = patch.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > 1 && rawLines.at(-1) === '') rawLines.pop();
  const result: ParsedDiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  let seenHunk = false;

  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index]!;
    const hunkMatch = HUNK_RE.exec(raw);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      seenHunk = true;
      result.push({ key: `h-${index}`, kind: 'hunk', oldLine: null, newLine: null, prefix: '', content: raw });
      continue;
    }
    if (
      !seenHunk && (
        raw.startsWith('diff --git ')
        || raw.startsWith('index ')
        || raw.startsWith('--- ')
        || raw.startsWith('+++ ')
        || raw.startsWith('new file mode ')
        || raw.startsWith('deleted file mode ')
        || raw.startsWith('rename from ')
        || raw.startsWith('rename to ')
      )
    ) {
      result.push({ key: `m-${index}`, kind: 'meta', oldLine: null, newLine: null, prefix: '', content: raw });
      continue;
    }
    if (raw.startsWith('\\')) {
      result.push({ key: `m-${index}`, kind: 'meta', oldLine: null, newLine: null, prefix: '', content: raw });
      continue;
    }
    if (raw.startsWith('+')) {
      result.push({
        key: `a-${index}-${newLine}`,
        kind: 'add',
        oldLine: null,
        newLine,
        prefix: '+',
        content: raw.slice(1),
      });
      newLine += 1;
      continue;
    }
    if (raw.startsWith('-')) {
      result.push({
        key: `d-${index}-${oldLine}`,
        kind: 'del',
        oldLine,
        newLine: null,
        prefix: '-',
        content: raw.slice(1),
      });
      oldLine += 1;
      continue;
    }
    const content = raw.startsWith(' ') ? raw.slice(1) : raw;
    result.push({
      key: `c-${index}-${newLine}`,
      kind: 'context',
      oldLine,
      newLine,
      prefix: ' ',
      content,
    });
    oldLine += 1;
    newLine += 1;
  }

  return result;
}

/** Pairs contiguous `-` and `+` blocks into side-by-side rows for Split Diff mode. */
export function buildSplitRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === 'hunk' || line.kind === 'meta') {
      rows.push({
        key: `split-${line.key}`,
        kind: line.kind,
        headerText: line.content,
        left: null,
        right: null,
      });
      i += 1;
      continue;
    }
    if (line.kind === 'context') {
      rows.push({ key: `split-${line.key}`, kind: 'pair', left: line, right: line });
      i += 1;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === 'del') {
      dels.push(lines[i]!);
      i += 1;
    }
    while (i < lines.length && lines[i]!.kind === 'add') {
      adds.push(lines[i]!);
      i += 1;
    }
    const pairCount = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairCount; k += 1) {
      const left = dels[k] ?? null;
      const right = adds[k] ?? null;
      rows.push({
        key: `split-${left?.key ?? 'e'}-${right?.key ?? 'e'}-${k}`,
        kind: 'pair',
        left,
        right,
      });
    }
  }
  return rows;
}

/** Splits a path into directory prefix and basename so the filename stays visible under truncation. */
export function splitFilePath(rawPath: string): { dir: string; base: string } {
  const normalized = rawPath.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return { dir: '', base: normalized };
  return { dir: normalized.slice(0, slash), base: normalized.slice(slash + 1) };
}

interface MutableDir {
  name: string;
  fullPath: string;
  dirs: Map<string, MutableDir>;
  files: TaskDiffFile[];
}

function compressAndSortDir(dir: MutableDir): DiffTreeNode[] {
  const nodes: DiffTreeNode[] = [];
  const subdirs = [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const sub of subdirs) {
    // Path-compress single-child directories (`console/src/v1`) to keep tree shallow and readable.
    let cur = sub;
    let label = sub.name;
    let fullPath = sub.fullPath;
    while (cur.dirs.size === 1 && cur.files.length === 0) {
      const onlyChild = cur.dirs.values().next().value!;
      label = `${label}/${onlyChild.name}`;
      fullPath = onlyChild.fullPath;
      cur = onlyChild;
    }
    const children = compressAndSortDir(cur);
    const fileCount = children.reduce(
      (sum, child) => sum + (child.kind === 'file' ? 1 : child.fileCount),
      0,
    );
    nodes.push({
      kind: 'dir',
      id: `dir:${fullPath}`,
      name: label,
      fullPath,
      children,
      fileCount,
    });
  }

  const sortedFiles = [...dir.files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sortedFiles) {
    const { dir: dirPath, base } = splitFilePath(file.path);
    nodes.push({
      kind: 'file',
      id: `file:${file.path}`,
      name: base,
      dirPath,
      file,
    });
  }

  return nodes;
}

export function buildDiffTree(files: readonly TaskDiffFile[]): DiffTreeNode[] {
  const root: MutableDir = { name: '', fullPath: '', dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length <= 1) {
      root.files.push(file);
      continue;
    }
    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      const nextPath = cur.fullPath ? `${cur.fullPath}/${seg}` : seg;
      let child = cur.dirs.get(seg);
      if (!child) {
        child = { name: seg, fullPath: nextPath, dirs: new Map(), files: [] };
        cur.dirs.set(seg, child);
      }
      cur = child;
    }
    cur.files.push(file);
  }
  return compressAndSortDir(root);
}

export function fallbackChangesToDiffFiles(changes: readonly FileChange[]): TaskDiffFile[] {
  return changes.map((ch) => {
    const patch = ch.patch ?? '';
    const parsed = parseUnifiedPatch(patch);
    let additions = 0;
    let deletions = 0;
    for (const line of parsed) {
      if (line.kind === 'add') additions += 1;
      else if (line.kind === 'del') deletions += 1;
    }
    const status: TaskDiffFile['status'] = ch.op === 'add'
      ? 'added'
      : ch.op === 'delete'
        ? 'deleted'
        : 'modified';
    return {
      path: ch.path,
      status,
      additions,
      deletions,
      patch,
    };
  });
}

export function formatV1AnnotationsMarkdown(
  annotations: readonly V1LineAnnotation[],
  commit: string | null,
): string {
  const header = commit
    ? translate('tsk.diff.annotationHeaderWithCommit', { commit: commit.slice(0, 10) })
    : translate('tsk.diff.annotationHeader');
  const items = annotations.map((ann, idx) => {
    const codeSnippet = ann.code.trimEnd();
    const quoted = codeSnippet ? `\n   \`\`\`\n   ${codeSnippet}\n   \`\`\`` : '';
    const commentLines = ann.comment
      .trim()
      .split('\n')
      .map((line) => `   > ${line}`)
      .join('\n');
    return `${idx + 1}. \`${ann.path}:L${ann.line}\`${quoted}\n${commentLines}`;
  });
  return `${header}\n\n${items.join('\n\n')}`;
}
