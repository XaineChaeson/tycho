// Compressed static bodies for the console's own build. The same bytes have one compressed
// form in memory per resource, keyed by the resource's content hash, and each response picks
// one the browser said it takes. Fonts and anything already compressed are left exactly as
// they are: the type decides, not the file name.
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

export type StaticEncoding = 'br' | 'gzip';

// Below this a compressed form is not worth the bytes that describe it.
const MIN_COMPRESS_BYTES = 1024;

// Brotli's own highest setting compresses the biggest bundle of the console a few percent smaller
// and takes seconds on this thread while it does, stalling every other request and heartbeat for
// that long; the default setting reaches the same ratio in a fraction of the time. Measured on the
// 2.79 MB entry bundle: quality 11 is 2.67 s and 605 KB, quality 9 is 0.11 s and 661 KB.
const BROTLI_QUALITY = 9;

// The type's own essence, without its parameters: a body is text when the type says so, whatever
// charset it carries. The service's own `CONTENT_TYPES` spells a script as `text/javascript`, so
// matching the whole string would leave the biggest bundle uncompressed.
const COMPRESSIBLE_TYPES = new Set([
  'text/html',
  'text/css',
  'text/plain',
  'text/javascript',
  'application/javascript',
  'application/json',
  'application/manifest+json',
  'image/svg+xml',
]);

export function isCompressibleType(contentType: string | undefined): boolean {
  if (contentType === undefined) return false;
  return COMPRESSIBLE_TYPES.has(contentType.split(';')[0]!.trim().toLowerCase());
}

// What the request says it takes, in preference order, `q=0` excluded and `*` honoured.
export function acceptedEncodings(header: string | undefined): StaticEncoding[] {
  if (!header) return [];
  const weights = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*(\d+(?:\.\d+)?)\s*$/.exec(param);
      if (match) q = Number(match[1]);
    }
    weights.set(name.trim(), q);
  }
  const effective = (encoding: StaticEncoding): number =>
    weights.get(encoding) ?? weights.get('*') ?? 0;
  return (['br', 'gzip'] as const)
    .filter((encoding) => effective(encoding) > 0)
    .sort((a, b) => effective(b) - effective(a));
}

// A bounded, content-keyed cache: a build that replaces a file under the same name has another
// hash, so nothing stale is ever served, and old forms fall out once the bound is reached.
export class StaticCompressionCache {
  #entries = new Map<string, { br?: Buffer; gzip?: Buffer }>();
  #limit: number;

  constructor(limit = 96) {
    this.#limit = limit;
  }

  get size(): number {
    return this.#entries.size;
  }

  #hash(body: Buffer): string {
    return createHash('sha256').update(body).digest('hex');
  }

  // The body in the requested form, compressed once and kept. Null when the request takes no
  // form this cache can offer, or the type/size should be served as it is.
  negotiate(request: IncomingMessage, body: Buffer, contentType: string | undefined): { body: Buffer; encoding: StaticEncoding | null } {
    if (!isCompressibleType(contentType) || body.length < MIN_COMPRESS_BYTES) return { body, encoding: null };
    const wanted = acceptedEncodings(request.headers['accept-encoding']);
    if (wanted.length === 0) return { body, encoding: null };
    const key = this.#hash(body);
    let held = this.#entries.get(key);
    if (!held) {
      held = {};
      this.#entries.set(key, held);
      if (this.#entries.size > this.#limit) {
        const oldest = this.#entries.keys().next().value;
        if (oldest !== undefined) this.#entries.delete(oldest);
      }
    }
    for (const encoding of wanted) {
      let compressed = held[encoding];
      if (compressed === undefined) {
        compressed = encoding === 'br'
          ? brotliCompressSync(body, {
            params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: body.length },
          })
          : gzipSync(body, { level: 9 });
        held[encoding] = compressed;
      }
      if (compressed.length < body.length) return { body: compressed, encoding };
    }
    return { body, encoding: null };
  }
}
