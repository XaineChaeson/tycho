// Pure classification and parsing helpers for inline project file previews.
// Kept dependency-free so Markdown, Conversation, Task, and ProjectFiles can share it without cycles.
import type { ProjectFileSummary } from '@/lib/types';

export type FilePreviewKind = 'artifact' | 'image' | 'markdown' | 'csv' | 'json' | 'pdf' | 'text';

const RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/toml',
  'application/x-sh',
  'application/sql',
]);

const TEXT_EXTENSIONS = new Set([
  '.txt', '.log', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.properties', '.env',
  '.xml', '.css', '.scss', '.less', '.sql', '.graphql', '.gql',
  '.rs', '.go', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php',
  '.vue', '.svelte', '.astro', '.diff', '.patch',
]);

const TEXT_BASENAMES = new Set([
  'dockerfile', 'makefile', 'readme', 'license', 'changelog',
  '.gitignore', '.gitattributes', '.dockerignore', '.editorconfig', '.env', '.env.example',
]);

function fileExtension(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function fileBasename(name: string): string {
  return (name.split(/[/\\]/).pop() ?? name).toLowerCase();
}

export function isArtifactPreview(file: Pick<ProjectFileSummary, 'previewable' | 'is_image' | 'mime'>): boolean {
  return file.previewable && (!file.is_image || /svg/i.test(file.mime));
}

export function filePreviewKind(
  file: Pick<ProjectFileSummary, 'name' | 'mime' | 'previewable' | 'is_image'>,
): FilePreviewKind | null {
  if (isArtifactPreview(file)) return 'artifact';
  const mime = (file.mime ?? '').split(';')[0]!.trim().toLowerCase();
  if (file.is_image || RASTER_IMAGE_MIMES.has(mime)) return 'image';

  const ext = fileExtension(file.name);
  const base = fileBasename(file.name);

  if (mime === 'application/pdf' || ext === '.pdf') return 'pdf';
  if (mime === 'text/markdown' || ext === '.md' || ext === '.markdown' || ext === '.mdx') return 'markdown';
  if (mime === 'text/csv' || mime === 'text/tab-separated-values' || ext === '.csv' || ext === '.tsv') return 'csv';
  if (mime === 'application/json' || ext === '.json' || ext === '.jsonl') return 'json';
  if (mime.startsWith('text/') || TEXT_MIMES.has(mime) || TEXT_EXTENSIONS.has(ext) || TEXT_BASENAMES.has(base)) {
    return 'text';
  }
  return null;
}

export function canInlinePreview(
  file: Pick<ProjectFileSummary, 'name' | 'mime' | 'previewable' | 'is_image'>,
): boolean {
  return filePreviewKind(file) !== null;
}

export function isTsvFile(file: Pick<ProjectFileSummary, 'name' | 'mime'>): boolean {
  const mime = (file.mime ?? '').split(';')[0]!.trim().toLowerCase();
  return mime === 'text/tab-separated-values' || fileExtension(file.name) === '.tsv';
}

// RFC-4180 aware CSV/TSV parser bounded to `maxRows` for responsive inline table preview.
export function parseDelimitedRows(
  input: string,
  delimiter: ',' | '\t' = ',',
  maxRows = 500,
): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let truncated = false;

  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') {
        if (rows.length >= maxRows) {
          truncated = true;
          break;
        }
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (!truncated && (field !== '' || row.length > 0)) {
    row.push(field);
    if (rows.length >= maxRows) {
      truncated = true;
    } else {
      rows.push(row);
    }
  }

  return { rows, truncated };
}
