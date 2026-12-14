// HTTP handlers for Desktop installation binding, in-app local execution opt-in/disable,
// runtime bootstrap package delivery, and desktop shell release downloads.
// Extracted from `service/http.ts` to keep HTTP routing modular and within SLOC limits.
import { createReadStream, existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { requiredNode } from '../cli/paths.ts';
import { NODE_RELEASE_SHA256_HEADER, NODE_RELEASE_VERSION_HEADER } from '../shared/node-protocol.ts';
import { DesktopAuthError, type DesktopDevices } from './desktop-devices.ts';
import { HttpError, sendJson } from './http-response.ts';
import type { Asked, Route, Visitor } from './http.ts';
import type { ConsoleSession } from './ledger.ts';

const APP_ROOT = resolve(import.meta.dirname, '..');

export interface DesktopHttpDeps {
  desktopDevices: DesktopDevices;
  readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  desktopReleasesDir: () => string | null;
  nameIsSafe: (name: string) => boolean;
  hostVersion: () => string;
  hostUpdate?: {
    desktopLatestManifest?: (platformKey?: string) => Promise<unknown | null>;
    resolveDesktopDownload?: (name: string) => Promise<string | null>;
  };
  nodeRelease?: {
    package: () => Promise<{ version: string; sha256: string; bytes: number; file: string } | { why: string }>;
  };
  onDeviceChange?: (installId: string) => void;
  onDeviceRevoked?: (ev: { installId: string; revokedSessionIds: string[]; revokedMachineId: string | null }) => void;
  clearSessionCookie?: (outside: boolean) => string;
}

export interface DesktopAsked {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  params: string[];
  outside: boolean;
}

export interface DesktopAuthedAsked extends DesktopAsked {
  visitor: ConsoleSession;
}

function sendDesktopError(response: ServerResponse, err: unknown): void {
  if (err instanceof DesktopAuthError) {
    sendJson(response, err.status, {
      error: err.message,
      ...(err.code ? { error_code: err.code } : {}),
    });
    return;
  }
  throw err;
}

export function createDesktopDeviceHandlers(deps: DesktopHttpDeps) {
  const { desktopDevices, readJson, desktopReleasesDir, nameIsSafe, hostVersion, hostUpdate, nodeRelease, onDeviceChange, onDeviceRevoked, clearSessionCookie } = deps;

  async function desktopLatest({ response, url }: DesktopAsked): Promise<void> {
    const platform = url.searchParams.get('platform')?.trim() || '';
    const arch = url.searchParams.get('arch')?.trim() || '';
    const key = platform && arch ? `${platform}-${arch}` : platform;
    const dir = desktopReleasesDir();
    const manifestPath = dir ? join(dir, 'latest.json') : null;
    if (dir && manifestPath && existsSync(manifestPath)) {
      try {
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          version?: unknown;
          published_at?: unknown;
          notes?: unknown;
          platforms?: Record<string, { filename?: unknown; sha256?: unknown; size?: unknown; installer_filename?: unknown; installer_sha256?: unknown }>;
        };
        const version = typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : null;
        if (version && raw.platforms && typeof raw.platforms === 'object') {
          const picked = key ? raw.platforms[key] : undefined;
          const safeArtifact = (entry: { filename?: unknown; sha256?: unknown; size?: unknown; installer_filename?: unknown; installer_sha256?: unknown } | undefined) => {
            if (!entry || typeof entry.filename !== 'string' || !nameIsSafe(entry.filename)) return null;
            const sha256 = typeof entry.sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(entry.sha256) ? entry.sha256.toLowerCase() : null;
            if (!sha256 || !existsSync(join(dir, entry.filename))) return null;
            const installerFilename = typeof entry.installer_filename === 'string' && nameIsSafe(entry.installer_filename) && existsSync(join(dir, entry.installer_filename))
              ? entry.installer_filename
              : null;
            const installerSha256 = installerFilename && typeof entry.installer_sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(entry.installer_sha256)
              ? entry.installer_sha256.toLowerCase()
              : null;
            return {
              filename: entry.filename,
              sha256,
              size: typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : statSync(join(dir, entry.filename)).size,
              url: `/api/desktop/download/${encodeURIComponent(entry.filename)}`,
              ...(installerFilename && installerSha256 ? {
                installer_filename: installerFilename,
                installer_sha256: installerSha256,
                installer_url: `/api/desktop/download/${encodeURIComponent(installerFilename)}`,
              } : {}),
            };
          };
          const artifact = key ? safeArtifact(picked) : null;
          const platforms = Object.fromEntries(
            Object.entries(raw.platforms)
              .map(([k, v]) => [k, safeArtifact(v)] as const)
              .filter(([, v]) => v !== null),
          );
          sendJson(response, 200, {
            version,
            published_at: typeof raw.published_at === 'string' ? raw.published_at : null,
            notes: typeof raw.notes === 'string' ? raw.notes : null,
            ...(key ? { artifact } : {}),
            platforms,
          });
          return;
        }
      } catch {
        // Fall through to unified Host release bridge below.
      }
    }
    if (hostUpdate?.desktopLatestManifest) {
      try {
        const bridged = await hostUpdate.desktopLatestManifest(key || undefined);
        if (bridged) {
          sendJson(response, 200, bridged);
          return;
        }
      } catch {
        // Return version: null on transient upstream error.
      }
    }
    sendJson(response, 200, { version: null });
  }

  async function desktopDownload({ response, params }: DesktopAsked): Promise<void> {
    const dir = desktopReleasesDir();
    const rawName = params[0] ?? '';
    let name: string;
    try { name = decodeURIComponent(rawName); } catch { throw new HttpError(400, '无效的文件名'); }
    if (!nameIsSafe(name) || !/\.(exe|dmg|AppImage|deb)$/i.test(name)) {
      throw new HttpError(404, '未找到桌面端安装包');
    }
    let filePath: string | null = null;
    if (dir) {
      const manifestPath = join(dir, 'latest.json');
      if (existsSync(manifestPath)) {
        try {
          const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
            platforms?: Record<string, { filename?: unknown; installer_filename?: unknown }>;
          };
          const registered = new Set<string>();
          for (const entry of Object.values(raw.platforms ?? {})) {
            if (typeof entry?.filename === 'string' && nameIsSafe(entry.filename)) registered.add(entry.filename);
            if (typeof entry?.installer_filename === 'string' && nameIsSafe(entry.installer_filename)) registered.add(entry.installer_filename);
          }
          if (registered.has(name)) filePath = join(dir, name);
        } catch {
          // Fall through to bridged unified release cache.
        }
      }
    }
    if (!filePath && hostUpdate?.resolveDesktopDownload) {
      filePath = await hostUpdate.resolveDesktopDownload(name);
    }
    if (!filePath) throw new HttpError(404, '未找到桌面端安装包');

    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(filePath);
    } catch {
      throw new HttpError(404, '未找到桌面端安装包');
    }
    if (!st.isFile() || st.isSymbolicLink()) throw new HttpError(404, '未找到桌面端安装包');
    const stream = createReadStream(filePath);
    let headersSent = false;
    stream.on('open', () => {
      headersSent = true;
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(st.size),
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'public, max-age=3600',
      });
      stream.pipe(response);
    });
    stream.on('error', () => {
      if (!headersSent && !response.headersSent) {
        sendJson(response, 404, { error: '未找到桌面端安装包' });
      } else {
        response.destroy();
      }
    });
    response.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
  }

  function getDesktopDevice({ response, url, visitor }: DesktopAuthedAsked): void {
    const projectId = url.searchParams.get('project_id')?.trim() || undefined;
    const device = desktopDevices.currentSessionDevice(visitor, projectId);
    sendJson(response, 200, { device });
  }

  function listDesktopDevices({ response, visitor }: DesktopAuthedAsked): void {
    sendJson(response, 200, { devices: desktopDevices.listDesktopClients(visitor.desktop_install_id) });
  }

  function bindChallenge({ response, outside, visitor }: DesktopAuthedAsked): void {
    try {
      const challenge = desktopDevices.createBindChallenge(visitor, outside);
      sendJson(response, 201, challenge);
    } catch (err) {
      sendDesktopError(response, err);
    }
  }

  async function bindComplete({ request, response, outside }: DesktopAsked): Promise<void> {
    const body = await readJson(request);
    try {
      const result = desktopDevices.completeBind(body, outside);
      onDeviceChange?.(result.device.install_id);
      sendJson(response, 200, result);
    } catch (err) {
      sendDesktopError(response, err);
    }
  }

  async function actionTicket({ request, response, outside, visitor }: DesktopAuthedAsked): Promise<void> {
    const body = await readJson(request);
    try {
      const ticket = desktopDevices.createActionTicket(visitor, outside, body.action);
      sendJson(response, 201, ticket);
    } catch (err) {
      sendDesktopError(response, err);
    }
  }

  async function linkExisting({ request, response, outside }: DesktopAsked): Promise<void> {
    const body = await readJson(request);
    try {
      const result = desktopDevices.linkExistingMachine(body, outside);
      onDeviceChange?.(result.device.install_id);
      sendJson(response, 200, result);
    } catch (err) {
      sendDesktopError(response, err);
    }
  }

  function disableExecution({ response, visitor }: DesktopAuthedAsked): void {
    const result = desktopDevices.disableExecutionForSession(visitor, { actor: `console:${visitor.id}` });
    if (result.device) onDeviceChange?.(result.device.install_id);
    sendJson(response, 200, result);
  }

  function revokeDesktopClient({ response, params, outside, visitor }: DesktopAuthedAsked): void {
    try {
      const result = desktopDevices.revokeDesktopClient(params[0] ?? '', { actor: `console:${visitor.id}` });
      onDeviceRevoked?.({
        installId: result.device.install_id,
        revokedSessionIds: result.revokedSessionIds,
        revokedMachineId: result.revokedMachineId,
      });
      onDeviceChange?.(result.device.install_id);
      if (result.revokedSessionIds.includes(visitor.id) && clearSessionCookie) {
        response.setHeader('Set-Cookie', clearSessionCookie(outside));
      }
      sendJson(response, 200, {
        device: result.device,
        revoked_sessions: result.revokedSessionIds.length,
        revoked_machine_id: result.revokedMachineId,
      });
    } catch (err) {
      sendDesktopError(response, err);
    }
  }

  async function runtimeInfo({ request, response, outside }: DesktopAsked): Promise<void> {
    const body = await readJson(request);
    try {
      // Peek (do not consume) so the same runtime_bootstrap ticket authorizes the subsequent
      // single-use tarball download without requiring a second WebView round-trip.
      desktopDevices.peekActionTicket(
        body.ticket,
        outside,
        'runtime_bootstrap',
        body.install_id,
        body.install_secret,
        body.proof,
      );
    } catch (err) {
      sendDesktopError(response, err);
      return;
    }
    const minNode = requiredNode(APP_ROOT);
    const held = nodeRelease === undefined ? { why: '这台主机当前未提供内置节点包' } : await nodeRelease.package();
    if ('why' in held) {
      sendJson(response, 200, {
        version: hostVersion(),
        min_node: minNode,
        package: null,
        why: held.why,
      });
      return;
    }
    sendJson(response, 200, {
      version: held.version,
      min_node: minNode,
      package: { sha256: held.sha256, bytes: held.bytes },
    });
  }

  async function runtimePackage({ request, response, outside }: DesktopAsked): Promise<void> {
    const body = await readJson(request);
    try {
      desktopDevices.consumeActionTicket(
        body.ticket,
        outside,
        'runtime_bootstrap',
        body.install_id,
        body.install_secret,
        body.proof,
      );
    } catch (err) {
      sendDesktopError(response, err);
      return;
    }
    const held = nodeRelease === undefined ? { why: '这台主机当前未提供内置节点包' } : await nodeRelease.package();
    if ('why' in held) throw new HttpError(409, `主机没有可下发的发布包：${held.why}`);
    const payload = await readFile(held.file);
    response.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Length': String(payload.length),
      [NODE_RELEASE_VERSION_HEADER]: held.version,
      [NODE_RELEASE_SHA256_HEADER]: held.sha256,
      'Cache-Control': 'no-store',
    });
    response.end(payload);
  }

  return {
    desktopLatest,
    desktopDownload,
    getDesktopDevice,
    listDesktopDevices,
    bindChallenge,
    bindComplete,
    actionTicket,
    linkExisting,
    disableExecution,
    revokeDesktopClient,
    runtimeInfo,
    runtimePackage,
  };
}

export type DesktopDeviceHandlers = ReturnType<typeof createDesktopDeviceHandlers>;
type ConsoleSessionHandler = (asked: Asked & { visitor: Visitor }) => void;

// WP0 unified route module mounted by `service/http.ts` and statically checked by `check-architecture.ts`.
export function desktopDeviceRoutes(
  listConsoleSessions: ConsoleSessionHandler,
  revokeConsoleSession: ConsoleSessionHandler,
  revokeOtherConsoleSessions: ConsoleSessionHandler,
  desktopHttp?: DesktopDeviceHandlers,
): Route[] {
  const routes: Route[] = [
    { method: 'GET', path: '/api/console-sessions', outside: true, handle: listConsoleSessions },
    { method: 'POST', path: '/api/console-sessions/:id/revoke', outside: true, handle: revokeConsoleSession },
    { method: 'POST', path: '/api/console-sessions/revoke-others', outside: true, handle: revokeOtherConsoleSessions },
    { method: 'GET', path: '/api/desktop/device', outside: true, handle: (asked) => desktopHttp?.getDesktopDevice(asked) },
    { method: 'GET', path: '/api/desktop/devices', outside: true, handle: (asked) => desktopHttp?.listDesktopDevices(asked) },
    { method: 'POST', path: '/api/desktop/bind/challenge', outside: true, handle: (asked) => desktopHttp?.bindChallenge(asked) },
    { method: 'POST', path: '/api/desktop/bind/complete', anonymous: true, outside: true, handle: (asked) => desktopHttp?.bindComplete(asked) },
    { method: 'POST', path: '/api/desktop/device/action-ticket', outside: true, handle: (asked) => desktopHttp?.actionTicket(asked) },
    { method: 'POST', path: '/api/desktop/device/link-existing', anonymous: true, outside: true, handle: (asked) => desktopHttp?.linkExisting(asked) },
    { method: 'POST', path: '/api/desktop/device/disable', outside: true, handle: (asked) => desktopHttp?.disableExecution(asked) },
    { method: 'POST', path: '/api/desktop/devices/:id/revoke', outside: true, handle: (asked) => desktopHttp?.revokeDesktopClient(asked) },
    { method: 'POST', path: '/api/desktop/runtime/info', anonymous: true, outside: true, handle: (asked) => desktopHttp?.runtimeInfo(asked) },
    { method: 'POST', path: '/api/desktop/runtime/package', anonymous: true, outside: true, handle: (asked) => desktopHttp?.runtimePackage(asked) },
  ];
  return routes;
}
