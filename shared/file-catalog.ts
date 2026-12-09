export type FilesCategoryTab = 'all' | 'artifact' | 'report' | 'image' | 'data' | 'upload' | 'ephemeral';

const DATA_EXT_RE = /\.(?:csv|tsv|json|jsonl|ndjson|yaml|yml|toml|sql|parquet|xml)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;


interface CatalogFile {
  name: string;
  kind: string;
  source: string;
  mime?: string;
  is_image?: boolean;
  previewable?: boolean;
  is_ephemeral: boolean;
}

export function isFilesCategory(value: string): value is FilesCategoryTab {
  return ['all', 'artifact', 'report', 'image', 'data', 'upload', 'ephemeral'].includes(value);
}

export function inferMimeFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.mdx')) return 'text/markdown';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.tsv')) return 'text/tab-separated-values';
  if (lower.endsWith('.json') || lower.endsWith('.jsonl')) return 'application/json';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'text/plain';
  return 'application/octet-stream';
}

export function isCatalogImage(item: CatalogFile): boolean {
  if (item.source === 'run_report') return false;
  const mime = item.mime ?? inferMimeFromName(item.name);
  if (item.previewable && (!item.is_image || /svg/i.test(mime))) {
    return false;
  }
  return Boolean(item.is_image) || IMAGE_EXT_RE.test(item.name) || /^image\/(?!svg)/i.test(mime);
}

export function isCatalogInteractiveArtifact(item: CatalogFile): boolean {
  if (item.source === 'run_report') return false;
  const mime = item.mime ?? inferMimeFromName(item.name);
  if (item.previewable && (!item.is_image || /svg/i.test(mime))) return true;
  if (item.kind === 'artifact' && /\.(?:html?|svg)$/i.test(item.name)) return true;
  return item.kind === 'artifact' && item.source === 'project_file';
}

export function isCatalogData(item: CatalogFile): boolean {
  if (item.source === 'run_report') return false;
  const mime = (item.mime ?? '').toLowerCase();
  return DATA_EXT_RE.test(item.name) || mime === 'text/csv' || mime === 'application/json' || mime === 'text/tab-separated-values';
}

export function matchesCatalogCategory(item: CatalogFile, category: FilesCategoryTab): boolean {
  if (category === 'ephemeral') return item.is_ephemeral;
  if (item.is_ephemeral) return false;
  switch (category) {
    case 'all':
      return true;
    case 'artifact':
      return isCatalogInteractiveArtifact(item) || item.source === 'run_artifact';
    case 'report':
      return item.source === 'run_report' || item.kind === 'report';
    case 'image':
      return isCatalogImage(item);
    case 'data':
      return isCatalogData(item);
    case 'upload':
      return item.source === 'project_file' && item.kind === 'upload' && !isCatalogImage(item) && !isCatalogData(item);
  }
}
