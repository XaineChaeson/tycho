import { parseStrictJson } from '../shared/lead-route.ts';
import type { ServerResponse } from 'node:http';

export class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function sendJson(response: ServerResponse, status: number, body: unknown, indent?: number): void {
  const bytes = Buffer.from(JSON.stringify(body, null, indent) ?? '', 'utf8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(bytes.byteLength),
  });
  response.end(bytes);
}

export function parseObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是对象');
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, '请求体不是 JSON 对象');
  }
}

export function parseNodePoll(text: string, maxBytes: number): Record<string, unknown> {
  const parsed = parseStrictJson(text, { maxBytes, maxDepth: 128 });
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value))
    throw new HttpError(400, '机器轮询正文无效');
  return parsed.value as Record<string, unknown>;
}
