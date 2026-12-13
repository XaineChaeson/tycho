import { MESSAGE_REQUEST_HEADER } from '@shared/contracts/messages.ts';
import { t } from '@shared/i18n.ts';
import type { ProjectFileKind, ProjectFileSummary } from './types.ts';

export function operationKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

// The answer goes with the error: a refusal can say more than its sentence, such as
// that it only wants to be asked again with consent.
export class ApiError extends Error {
  status: number;
  body: Record<string, unknown>;

  constructor(message: string, status: number, body: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// Where an expired login sends the page. A member, so a test can stand in for it.
export const session = {
  toLogin(): void {
    window.location.assign('/login');
  },
};

// A request the browser stopped — the read behind it was cancelled, or the owner left the
// page — is not an answer from the service and must never be shown as one. `AbortSignal`
// reaches `fetch` through the `init` below; whoever cancels a read tells the two apart
// with this.
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

export async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (response.status === 401) {
    session.toLogin();
    throw new ApiError(t('core.api.loginRequired'), 401, {});
  }
  // Empty command acknowledgements are valid; every other successful API response
  // must really be JSON. A proxy page or truncated body is an error, not cached data.
  if (response.status === 204) return {} as T;
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    // A body aborted midway is the cancellation, never an unreadable response.
    if (isAbortError(error)) throw error;
    if (response.ok) throw new ApiError(t('core.api.unreadableResponse'), response.status, {});
    if (response.status === 413) throw new ApiError(t('core.api.requestBodyTooLarge'), response.status, {});
  }
  if (!response.ok) {
    const detail = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
    throw new ApiError(typeof detail.error === 'string' ? detail.error : t('core.api.requestFailed', { status: response.status }), response.status, detail);
  }
  return body as T;
}

export function privateApi<T>(path: string, init?: RequestInit): Promise<T> {
  return api<T>(path, {...init, cache:'no-store'});
}

export function privatePost<T = unknown>(path: string, body: unknown = {}, signal?: AbortSignal): Promise<T> {
  return privateApi<T>(path, {signal, method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
}

const json = (method: string) => <T = unknown>(path: string, body: unknown = {}): Promise<T> =>
  api<T>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const MESSAGE_TIMEOUT_MS = 15_000;

export async function postMessage(body: unknown, externalId: string): Promise<{ id: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MESSAGE_TIMEOUT_MS);
  try {
    const response = await api<{ id?: unknown } | null>('/api/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', [MESSAGE_REQUEST_HEADER]: externalId },
      body: JSON.stringify(body), signal: controller.signal,
    });
    if (typeof response?.id !== 'string' || response.id === '') throw new Error(t('core.api.unreadableResponse'));
    return { id: response.id };
  } catch (error) {
    if (controller.signal.aborted) throw new Error(t('core.api.messageTimeout'));
    if (error instanceof TypeError) throw new Error(t('core.api.messageNetworkError'));
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export const post = json('POST');
export const put = json('PUT');
export const patch = json('PATCH');
export const del = <T = unknown>(path: string, body?: unknown): Promise<T> =>
  api<T>(path, body === undefined
    ? { method: 'DELETE' }
    : { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function uploadProjectFile(
  projectId: string,
  file: File,
  options?: { kind?: ProjectFileKind; summary?: string; draft?: boolean },
): Promise<{ file: ProjectFileSummary }> {
  return api<{ file: ProjectFileSummary }>(`/api/projects/${encodeURIComponent(projectId)}/files`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
      ...(file.type ? { 'X-File-Mime': file.type } : {}),
      ...(options?.kind ? { 'X-File-Kind': options.kind } : {}),
      ...(options?.draft ? { 'X-File-Draft': '1' } : {}),
      ...(options?.summary ? { 'X-File-Summary': encodeURIComponent(options.summary) } : {}),
    },
    body: file,
  });
}

export function projectFileRawUrl(projectId: string, fileId: string, download = false): string {
  const base = `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/raw`;
  return download ? `${base}?download=1` : base;
}
