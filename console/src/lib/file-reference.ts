import { inferMimeFromName } from '@shared/file-catalog.ts';
import { getActiveLocale, t } from '@shared/i18n.ts';
import { FINAL_MESSAGE_REF } from '@shared/report.ts';
import type { ProjectFileCatalogItem } from '@/v1/types';
import { api, post, projectFileRawUrl, uploadProjectFile } from './api';
import { formatFileSize } from './file-size';
import type { DraftAttachment, ProjectFileSummary } from './types';

export function attachmentReferenceId(url: unknown, projectId?: string): string | null {
  if (typeof url !== 'string') return null;
  const tycho = /^tycho-file:\/\/([A-Za-z0-9_-]{1,64})$/.exec(url);
  if (tycho) return tycho[1]!;
  if (!projectId) return null;
  const prefix = '/api/projects/' + encodeURIComponent(projectId) + '/files/';
  if (!url.startsWith(prefix)) return null;
  return /^([A-Za-z0-9_-]{1,64})\/raw(?:\?[^#]*)?$/.exec(url.slice(prefix.length))?.[1] ?? null;
}

export const MAX_ATTACHMENTS = 8;

export function withAttachment(files: readonly DraftAttachment[], file: DraftAttachment) {
  if (files.some(existing => existing.id === file.id || (file.catalogId && existing.catalogId === file.catalogId))) return files;
  return files.length < MAX_ATTACHMENTS ? [...files, file] : null;
}

type FileInfo = Pick<ProjectFileCatalogItem, 'name' | 'created_at'> & Partial<ProjectFileCatalogItem>;

export function cleanFileText(value: string): string {
  return value.replace(/\[(?:task|run):[^\]]+\]/gi, '').replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '').trim();
}

function clock(time: string): string {
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat(getActiveLocale(), { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

export function fileTitle(item: FileInfo): string {
  if (item.ref === FINAL_MESSAGE_REF) return t('v1.files.finalReplyName');
  const name = cleanFileText(item.name);
  if (/^(?:image|screenshot|attachment-\d+)\.(?:png|jpe?g|gif|webp|avif|bmp)$/i.test(name)) {
    return [t(item.task_id || item.origin === 'worker' || item.summary?.includes('[run:') ? 'v1.files.outputImage' : 'v1.files.chatImage'), clock(item.created_at)].filter(Boolean).join(' · ');
  }
  return name || t('proj.composer.kindFile');
}

export function fileSource(item: FileInfo): string {
  const title = cleanFileText(item.task_title ?? '');
  if (title) return t('v1.files.fromTask', { title });
  if (item.summary && /\[(?:task|run):/.test(item.summary)) return cleanFileText(item.summary) || t('v1.files.sourceRunArtifact');
  if (item.origin === 'owner' && (item.message_id || item.is_ephemeral)) return t('v1.files.fromChat');
  if (item.origin === 'worker' || item.source === 'run_artifact') return t('v1.files.sourceRunArtifact');
  if (item.source === 'run_report') return t('v1.files.sourceRunReport');
  return t('v1.files.sourceProjectFile');
}

export function fileDetail(item: FileInfo): string {
  return [fileSource(item), clock(item.created_at), typeof item.size === 'number' ? formatFileSize(item.size) : ''].filter(Boolean).join(' · ');
}

export function imageThumbnail(item: FileInfo): string | undefined {
  if (item.availability && item.availability !== 'local') return;
  if (!item.is_image && !/^image\//i.test(item.mime ?? inferMimeFromName(item.name))) return;
  return item.raw_url ?? (item.project_id ? projectFileRawUrl(item.project_id, item.file_id ?? item.id!) : undefined);
}

// The file desk exposes both storage records. In chat, a registered original
// and its temporary project copy occupy one place in the picker and recent list.
export function recentFiles(items: readonly ProjectFileCatalogItem[]) {
  const originals = new Set(items.filter(item => item.source === 'run_artifact' && item.availability === 'local').map(item => item.id));
  return items.filter(item => {
    if (item.source !== 'project_file' || !item.is_ephemeral) return true;
    const run = /\[run:([A-Za-z0-9_-]+)\]/.exec(item.summary ?? '')?.[1];
    return !run || !originals.has('a:' + run + ':' + item.name);
  });
}

export function canAttachCatalogFile(item: ProjectFileCatalogItem): boolean {
  return item.availability === 'local' || item.availability === 'not_retrieved';
}

export async function findProjectFile(project: string, id: string): Promise<ProjectFileSummary> {
  const { files } = await api<{ files: ProjectFileSummary[] }>('/api/projects/' + encodeURIComponent(project) + '/files');
  const file = files.find(file => file.id === id);
  if (!file) throw new Error(t('v1.chat.fileUnavailable'));
  return file;
}

export async function attachCatalogFile(project: string, item: ProjectFileCatalogItem): Promise<DraftAttachment> {
  if (!canAttachCatalogFile(item)) throw new Error(t('v1.chat.fileUnavailable'));
  if (item.source === 'project_file' && item.file_id) return findProjectFile(project, item.file_id);
  const summary = fileSource(item) + (item.task_id ? '[task:' + item.task_id + ']' : '') + (item.run_id ? '[run:' + item.run_id + ']' : '');
  let file: File;
  if (item.source === 'run_report' && item.report_url) {
    const report = await api<{ text: string }>(item.report_url);
    file = new File([report.text], fileTitle(item).replace(/(?:\.md)?$/i, '.md'), { type: 'text/markdown' });
  } else if (item.source === 'run_artifact' && item.run_id) {
    if (item.availability === 'not_retrieved') {
      const result = await post<{ problem?: string }>(`/api/tasks/${encodeURIComponent(item.task_id!)}/artifacts`, { run_id: item.run_id });
      if (result.problem) throw new Error(result.problem);
    }
    const url = `/api/runs/${encodeURIComponent(item.run_id)}/artifact?name=${encodeURIComponent(item.name)}`;
    const response = await fetch(url, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(t('proj.preview.loadFailed', { reason: String(response.status) }));
    file = new File([await response.blob()], item.name.split(/[\\/]/).pop()!, { type: item.mime ?? inferMimeFromName(item.name) });
  } else {
    throw new Error(t('v1.chat.fileUnavailable'));
  }
  const { file: uploaded } = await uploadProjectFile(project, file, { draft: true, summary });
  return { ...uploaded, catalogId: item.id };
}
