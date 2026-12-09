import { describe, expect, test } from 'vitest';
import { canInlinePreview, filePreviewKind, isTsvFile, parseDelimitedRows } from '@/lib/file-preview';
import type { ProjectFileSummary } from '@/lib/types';

function makeFile(overrides: Partial<ProjectFileSummary> & { name: string; mime: string }): ProjectFileSummary {
  return {
    id: 'f1',
    project_id: 'p1',
    size: 512,
    kind: 'doc',
    origin: 'router',
    summary: null,
    message_id: null,
    created_at: '2026-11-30T00:00:00Z',
    updated_at: '2026-11-30T00:00:00Z',
    previewable: false,
    is_image: false,
    is_ephemeral: false,
    ...overrides,
  };
}

describe('filePreviewKind & canInlinePreview', () => {
  test('classifies artifacts, images, markdown, csv/tsv, json, pdf, code/text, and rejects binaries', () => {
    expect(filePreviewKind(makeFile({ name: 'demo.html', mime: 'text/html', previewable: true }))).toBe('artifact');
    expect(filePreviewKind(makeFile({ name: 'graph.svg', mime: 'image/svg+xml', previewable: true, is_image: true }))).toBe('artifact');
    expect(filePreviewKind(makeFile({ name: 'shot.png', mime: 'image/png', is_image: true }))).toBe('image');
    expect(filePreviewKind(makeFile({ name: 'README.md', mime: 'text/markdown' }))).toBe('markdown');
    expect(filePreviewKind(makeFile({ name: 'notes.mdx', mime: 'application/octet-stream' }))).toBe('markdown');
    expect(filePreviewKind(makeFile({ name: 'report.csv', mime: 'text/csv' }))).toBe('csv');
    expect(filePreviewKind(makeFile({ name: 'table.tsv', mime: 'text/tab-separated-values' }))).toBe('csv');
    expect(isTsvFile(makeFile({ name: 'table.tsv', mime: 'text/tab-separated-values' }))).toBe(true);
    expect(filePreviewKind(makeFile({ name: 'data.json', mime: 'application/json' }))).toBe('json');
    expect(filePreviewKind(makeFile({ name: 'spec.pdf', mime: 'application/pdf' }))).toBe('pdf');
    expect(filePreviewKind(makeFile({ name: 'main.rs', mime: 'application/octet-stream' }))).toBe('text');
    expect(filePreviewKind(makeFile({ name: 'Dockerfile', mime: 'application/octet-stream' }))).toBe('text');
    expect(filePreviewKind(makeFile({ name: 'capture.avif', mime: 'image/avif', is_image: false, previewable: false }))).toBe('image');
    expect(filePreviewKind(makeFile({ name: 'capture.bmp', mime: 'image/bmp', is_image: false, previewable: true }))).toBe('image');
    expect(filePreviewKind(makeFile({ name: 'archive.zip', mime: 'application/zip' }))).toBeNull();
    expect(canInlinePreview(makeFile({ name: 'archive.zip', mime: 'application/zip' }))).toBe(false);
    expect(canInlinePreview(makeFile({ name: 'README.md', mime: 'text/markdown' }))).toBe(true);
  });
});

describe('parseDelimitedRows', () => {
  test('parses quoted fields, escaped quotes, embedded newlines, and enforces row limit', () => {
    const csv = 'a,b,c\n"hello, world","say ""hi""","line1\nline2"\n1,2,3\n4,5,6\n';
    const full = parseDelimitedRows(csv, ',', 10);
    expect(full.truncated).toBe(false);
    expect(full.rows).toEqual([
      ['a', 'b', 'c'],
      ['hello, world', 'say "hi"', 'line1\nline2'],
      ['1', '2', '3'],
      ['4', '5', '6'],
    ]);

    const capped = parseDelimitedRows(csv, ',', 2);
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toHaveLength(2);
  });
});
