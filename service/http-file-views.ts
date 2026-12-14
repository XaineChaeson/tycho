import { routerMessageEvidence } from './router-model-store.ts';
import { statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { countComposerReferences, groupComposerReferences, parseMessageReferences, type ComposerReferences } from '../shared/composer-references.ts';
import type { Ledger } from './ledger.ts';
import type { MessageRow } from './messages.ts';
import { buildSandboxedPreviewHtml, isPreviewableArtifactMime, parseAttachmentIds, projectFilePath, readProjectFileBytes, toProjectFileSummary, type ProjectFileRow, type ProjectFileSummary } from './project-files.ts';
import { artifactNameIsUsable } from './releases.ts';
import type { ResolvedMessageOrigin } from '../shared/client-device.ts';
import { fallbackOriginForRow, resolveOriginForProject } from './message-origin.ts';
import { HttpError, sendJson } from './http-response.ts';

const ARTIFACT_PREVIEW_POLICY = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
const RAW_FILE_POLICY = "default-src 'none'; sandbox";
const SAFE_INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain']);

function fileBytesMissing(dataDir: string, row: ProjectFileRow): boolean {
  return statSync(projectFilePath(dataDir, row.project_id, row.id), { throwIfNoEntry: false }) === undefined;
}

export function fileSummaryWithAvailability(row: ProjectFileRow, dataDir?: string): ProjectFileSummary {
  const summary = toProjectFileSummary(row);
  if (dataDir && fileBytesMissing(dataDir, row)) summary.unavailable = true;
  return summary;
}

function messageAttachments(ids: readonly string[], byId?: ReadonlyMap<string, ProjectFileSummary>) {
  const attachments: ProjectFileSummary[] = [];
  const expired: string[] = [];
  for (const id of ids) {
    const file = byId?.get(id);
    if (file) attachments.push(file);
    else expired.push(id);
  }
  return {
    ...(attachments.length ? { attachments } : {}),
    ...(expired.length ? { expired_attachment_ids: expired } : {}),
  };
}

// What a message's stored `attachments_json` adds to an answer: the ids it names, the files the
// reader still has (when the caller looked them up) with the ones it no longer does, and the
// grouped citation references. One conversion serves the single live event and a whole page.
function messagePayloadOf(
  raw: string | null,
  files?: ReadonlyMap<string, ProjectFileSummary>,
): { ids: string[]; payload: Record<string, unknown> } {
  const ids = parseAttachmentIds(raw);
  const references = groupComposerReferences(parseMessageReferences(raw));
  return {
    ids,
    payload: {
      ...(files === undefined ? {} : messageAttachments(ids, files)),
      ...(countComposerReferences(references) > 0 ? { references } : {}),
    },
  };
}

// Best effort by design: a client that missed something reads the snapshot again.
export function hydrateMessageEvent(
  ledger: Pick<Ledger, 'listProjectFilesByIds' | 'confirmedTurnMessageIds' | 'readMessageOrigins' | 'listMachines' | 'machineRange' | 'machineAllowedInRange' | 'getDesktopClient'>,
  payload: unknown,
  dataDir?: string,
  isMachineConnected?: (machineId: string) => boolean,
): unknown {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  const messageId = typeof record.id === 'string' ? record.id : null;
  const needsTurn = record.direction === 'in'
    && messageId !== null
    && !Object.hasOwn(record, 'turn_message_id');
  const turnPatch = needsTurn
    ? {
        turn_message_id: ledger.confirmedTurnMessageIds([
          record as unknown as Pick<MessageRow, 'id' | 'direction' | 'state' | 'project_id' | 'segment_id' | 'lead_id'>,
        ]).get(messageId) ?? null,
      }
    : undefined;
  const needsOrigin = record.direction === 'in'
    && messageId !== null
    && !Object.hasOwn(record, 'sender_origin');
  const originPatch = needsOrigin
    ? (() => {
        const stored = ledger.readMessageOrigins([messageId]).get(messageId);
        const snap = stored ?? fallbackOriginForRow(record as unknown as MessageRow);
        const proj = typeof record.project_id === 'string' ? record.project_id : null;
        return { sender_origin: resolveOriginForProject(snap, proj, { ledger, isMachineConnected }) };
      })()
    : undefined;
  if (Array.isArray(record.attachments)) {
    return turnPatch || originPatch ? { ...record, ...(turnPatch ?? {}), ...(originPatch ?? {}) } : payload;
  }
  const raw = typeof record.attachments_json === 'string' ? record.attachments_json : null;
  const ids = parseAttachmentIds(raw);
  const files = typeof record.project_id === 'string' && ids.length > 0
    ? new Map(ledger.listProjectFilesByIds(record.project_id, ids).map((row) => [row.id, fileSummaryWithAvailability(row, dataDir)]))
    : undefined;
  const { payload: extra } = messagePayloadOf(raw, files);
  return Object.keys(extra).length > 0 || turnPatch || originPatch
    ? { ...record, ...(turnPatch ?? {}), ...(originPatch ?? {}), ...extra }
    : payload;
}

export function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^A-Za-z0-9._ -]+/g, '_');
  const fallback = artifactNameIsUsable(ascii) ? ascii : 'download';
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function createFileViews(
  ledger: Pick<Ledger, 'getProject' | 'listProjectFiles' | 'getProjectFile' | 'confirmedTurnMessageIds' | 'routerReceipts' | 'listProjectFilesByIds' | 'readMessageOrigins' | 'listMachines' | 'machineRange' | 'machineAllowedInRange'>,
  requireDataDir: () => string,
  isMachineConnected?: (machineId: string) => boolean,
) {
  function hydrateMessages(messages: readonly MessageRow[]): (MessageRow & { turn_message_id?: string | null; attachments?: ProjectFileSummary[]; references?: ComposerReferences; sender_origin?: ResolvedMessageOrigin })[] {
    const evidence = routerMessageEvidence(ledger, messages);
    const inboundIds = messages.filter((msg) => msg.direction === 'in').map((msg) => msg.id);
    const originsById = ledger.readMessageOrigins(inboundIds);
    const byProject = new Map<string, Set<string>>();
    const parsed = messages.map((msg) => {
      const ids = parseAttachmentIds(msg.attachments_json);
      if (ids.length > 0 && msg.project_id !== null) {
        let set = byProject.get(msg.project_id);
        if (!set) {
          set = new Set();
          byProject.set(msg.project_id, set);
        }
        for (const id of ids) set.add(id);
      }
      return { msg, ids };
    });
    const filesByProject = new Map<string, Map<string, ProjectFileSummary>>();
    for (const [projectId, idSet] of byProject) {
      const rows = ledger.listProjectFilesByIds(projectId, [...idSet]);
      filesByProject.set(projectId, new Map(rows.map((row) => [row.id, fileSummaryWithAvailability(row, requireDataDir())])));
    }
    return parsed.map(({ msg, ids }) => {
      const files = ids.length > 0 && msg.project_id !== null
        ? filesByProject.get(msg.project_id)
        : undefined;
      const { payload: extra } = messagePayloadOf(msg.attachments_json, files);
      const isInbound = msg.direction === 'in';
      if (!isInbound && Object.keys(extra).length === 0) return msg;
      const snapshot = isInbound ? (originsById.get(msg.id) ?? fallbackOriginForRow(msg)) : undefined;
      const senderOrigin = snapshot
        ? resolveOriginForProject(snapshot, msg.project_id, { ledger: ledger as Ledger, isMachineConnected })
        : undefined;
      return {
        ...msg,
        ...(isInbound ? evidence(msg) : {}),
        ...(senderOrigin ? { sender_origin: senderOrigin } : {}),
        ...extra,
      };
    });
  }

  function listProjectFiles(response: ServerResponse, projectId: string): void {
    ledger.getProject(projectId);
    const files = ledger.listProjectFiles(projectId).map(row => fileSummaryWithAvailability(row, requireDataDir()));
    sendJson(response, 200, { files });
  }

  function getProjectFileRaw(request: IncomingMessage, response: ServerResponse, projectId: string, fileId: string, url: URL): void {
    ledger.getProject(projectId);
    const file = ledger.getProjectFile(projectId, fileId);
    if (!file) throw new HttpError(404, '项目文件不存在');
    const dataDir = requireDataDir();
    const etag = `"${file.sha256}"`;
    const ifNoneMatch = request.headers['if-none-match'];
    const matchesEtag = typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some((tag) => tag.trim() === etag || tag.trim() === `W/${etag}`);
    if (matchesEtag) {
      if (fileBytesMissing(dataDir, file)) throw new HttpError(404, '项目文件内容缺失');
      response.writeHead(304, {
        'Content-Security-Policy': RAW_FILE_POLICY,
        'Cache-Control': 'private, no-cache',
        ETag: etag,
      });
      response.end();
      return;
    }
    const bytes = readProjectFileBytes(dataDir, projectId, file.id);
    if (bytes === null) throw new HttpError(404, '项目文件内容缺失');
    const forceDownload = url.searchParams.get('download') === '1';
    const headers: Record<string, string> = {
      'Content-Type': file.mime,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': RAW_FILE_POLICY,
      'Cache-Control': 'private, no-cache',
      ETag: etag,
    };
    if (forceDownload || !SAFE_INLINE_MIMES.has(file.mime)) {
      headers['Content-Disposition'] = attachmentDisposition(file.name);
    }
    response.writeHead(200, headers);
    response.end(bytes);
  }

  function getProjectFilePreview(response: ServerResponse, projectId: string, fileId: string, url: URL): void {
    ledger.getProject(projectId);
    const file = ledger.getProjectFile(projectId, fileId);
    if (!file) throw new HttpError(404, '项目文件不存在');
    if (!isPreviewableArtifactMime(file.mime)) throw new HttpError(400, '该文件类型不支持沙箱预览');
    const bytes = readProjectFileBytes(requireDataDir(), projectId, file.id);
    if (bytes === null) throw new HttpError(404, '项目文件内容缺失');
    const themeParam = url.searchParams.get('theme');
    const themeHint = themeParam === 'light' || themeParam === 'dark' ? themeParam : undefined;
    const html = buildSandboxedPreviewHtml(bytes.toString('utf8'), file.mime, file.name, themeHint);
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': ARTIFACT_PREVIEW_POLICY,
    });
    response.end(html);
  }

  return { hydrateMessages, listProjectFiles, getProjectFileRaw, getProjectFilePreview };
}
