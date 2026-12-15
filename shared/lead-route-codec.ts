// Low-level pure codec primitives for `shared/lead-route.ts`:
// - ES2023-compatible well-formed UTF-16 check, UTF-8 byte counter, and Unicode code-point comparator.
// - Pure-TypeScript FIPS 180-4 SHA-256 (works identically on Node 24 and Vite/browser without `node:*`).
// - Strict RFC 8259 JSON parser rejecting duplicate keys (including `\uXXXX`-escaped collisions),
//   unpaired surrogates, excess depth, trailing garbage, and oversized UTF-8 payloads during parse.

export type StrictJsonErrorCode =
  | 'invalid_json'
  | 'duplicate_key'
  | 'payload_too_large'
  | 'invalid_structure'
  | 'invalid_unicode';

export type StrictJsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: StrictJsonErrorCode };

// FIPS 180-4 SHA-256 round constants (first 32 bits of fractional parts of cube roots of first 64 primes).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// ES2023-compatible well-formed UTF-16 check (rejects lone high or low surrogates so UTF-8
// encoding can never silently substitute U+FFFD and collapse distinct strings).
export function isWellFormedUnicode(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) return false;
      const next = text.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function utf8ByteLength(wellFormedText: string): number {
  let bytes = 0;
  for (let i = 0; i < wellFormedText.length; i += 1) {
    const code = wellFormedText.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

// Code-point ascending comparison: identical to ASCII ascending on ASCII keys and identical
// to Python `sort_keys=True` / UTF-8 byte order on arbitrary well-formed Unicode keys.
export function compareCodePoints(a: string, b: string): number {
  let ia = 0;
  let ib = 0;
  while (ia < a.length && ib < b.length) {
    const ca = a.codePointAt(ia)!;
    const cb = b.codePointAt(ib)!;
    if (ca !== cb) return ca - cb;
    ia += ca > 0xffff ? 2 : 1;
    ib += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

export function sha256Hex(bytes: Uint8Array): string {
  const len = bytes.length;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  const bitHi = Math.floor(len / 0x20000000);
  const bitLo = (len << 3) >>> 0;
  view.setUint32(paddedLen - 8, bitHi, false);
  view.setUint32(paddedLen - 4, bitLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export function parseStrictJsonRaw(
  raw: string,
  limits: { readonly maxBytes: number; readonly maxDepth: number },
): StrictJsonParseResult {
  if (typeof raw !== 'string') return { ok: false, code: 'invalid_json' };
  if (!isWellFormedUnicode(raw)) return { ok: false, code: 'invalid_unicode' };
  if (utf8ByteLength(raw) > limits.maxBytes) return { ok: false, code: 'payload_too_large' };

  let pos = 0;
  const len = raw.length;
  const err = (code: StrictJsonErrorCode): StrictJsonParseResult => ({ ok: false, code });

  function skipWs(): void {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) pos += 1;
      else break;
    }
  }

  function hex4(): number {
    if (pos + 4 > len) return -1;
    let acc = 0;
    for (let i = 0; i < 4; i += 1) {
      const ch = raw.charCodeAt(pos + i);
      let digit = -1;
      if (ch >= 0x30 && ch <= 0x39) digit = ch - 0x30;
      else if (ch >= 0x61 && ch <= 0x66) digit = ch - 0x61 + 10;
      else if (ch >= 0x41 && ch <= 0x46) digit = ch - 0x41 + 10;
      if (digit < 0) return -1;
      acc = (acc << 4) | digit;
    }
    pos += 4;
    return acc;
  }

  function parseString(): { ok: true; value: string } | { ok: false; code: StrictJsonErrorCode } {
    if (raw.charCodeAt(pos) !== 0x22) return { ok: false, code: 'invalid_json' };
    pos += 1;
    let out = '';
    let chunkStart = pos;
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x22) {
        out += raw.slice(chunkStart, pos);
        pos += 1;
        return { ok: true, value: out };
      }
      if (ch < 0x20) return { ok: false, code: 'invalid_json' };
      if (ch === 0x5c) {
        out += raw.slice(chunkStart, pos);
        pos += 1;
        if (pos >= len) return { ok: false, code: 'invalid_json' };
        const esc = raw.charCodeAt(pos);
        pos += 1;
        switch (esc) {
          case 0x22: out += '"'; break;
          case 0x5c: out += '\\'; break;
          case 0x2f: out += '/'; break;
          case 0x62: out += '\b'; break;
          case 0x66: out += '\f'; break;
          case 0x6e: out += '\n'; break;
          case 0x72: out += '\r'; break;
          case 0x74: out += '\t'; break;
          case 0x75: {
            const code = hex4();
            if (code < 0) return { ok: false, code: 'invalid_json' };
            if (code >= 0xd800 && code <= 0xdbff) {
              if (pos + 2 > len || raw.charCodeAt(pos) !== 0x5c || raw.charCodeAt(pos + 1) !== 0x75) {
                return { ok: false, code: 'invalid_unicode' };
              }
              pos += 2;
              const low = hex4();
              if (low < 0) return { ok: false, code: 'invalid_json' };
              if (low < 0xdc00 || low > 0xdfff) return { ok: false, code: 'invalid_unicode' };
              out += String.fromCharCode(code, low);
            } else if (code >= 0xdc00 && code <= 0xdfff) {
              return { ok: false, code: 'invalid_unicode' };
            } else {
              out += String.fromCharCode(code);
            }
            break;
          }
          default:
            return { ok: false, code: 'invalid_json' };
        }
        chunkStart = pos;
      } else {
        pos += 1;
      }
    }
    return { ok: false, code: 'invalid_json' };
  }

  function parseNumber(): StrictJsonParseResult {
    const start = pos;
    if (raw.charCodeAt(pos) === 0x2d) pos += 1;
    if (pos >= len) return err('invalid_json');
    const first = raw.charCodeAt(pos);
    if (first === 0x30) {
      pos += 1;
    } else if (first >= 0x31 && first <= 0x39) {
      pos += 1;
      while (pos < len) {
        const d = raw.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos += 1;
        else break;
      }
    } else {
      return err('invalid_json');
    }
    if (pos < len && raw.charCodeAt(pos) === 0x2e) {
      pos += 1;
      const fracStart = pos;
      while (pos < len) {
        const d = raw.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos += 1;
        else break;
      }
      if (pos === fracStart) return err('invalid_json');
    }
    if (pos < len && (raw.charCodeAt(pos) === 0x65 || raw.charCodeAt(pos) === 0x45)) {
      pos += 1;
      if (pos < len && (raw.charCodeAt(pos) === 0x2b || raw.charCodeAt(pos) === 0x2d)) pos += 1;
      const expStart = pos;
      while (pos < len) {
        const d = raw.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos += 1;
        else break;
      }
      if (pos === expStart) return err('invalid_json');
    }
    const num = Number(raw.slice(start, pos));
    return Number.isFinite(num) ? { ok: true, value: num } : err('invalid_json');
  }

  function parseValue(depth: number): StrictJsonParseResult {
    skipWs();
    if (pos >= len) return err('invalid_json');
    const ch = raw.charCodeAt(pos);
    if (ch === 0x22) return parseString();
    if (ch === 0x7b) return parseObject(depth + 1);
    if (ch === 0x5b) return parseArray(depth + 1);
    if (ch === 0x74 && raw.startsWith('true', pos)) { pos += 4; return { ok: true, value: true }; }
    if (ch === 0x66 && raw.startsWith('false', pos)) { pos += 5; return { ok: true, value: false }; }
    if (ch === 0x6e && raw.startsWith('null', pos)) { pos += 4; return { ok: true, value: null }; }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return parseNumber();
    return err('invalid_json');
  }

  function parseArray(depth: number): StrictJsonParseResult {
    if (depth > limits.maxDepth) return err('invalid_structure');
    pos += 1;
    skipWs();
    const arr: unknown[] = [];
    if (pos < len && raw.charCodeAt(pos) === 0x5d) { pos += 1; return { ok: true, value: arr }; }
    while (true) {
      const elem = parseValue(depth);
      if (!elem.ok) return elem;
      arr.push(elem.value);
      skipWs();
      if (pos >= len) return err('invalid_json');
      const sep = raw.charCodeAt(pos);
      if (sep === 0x5d) { pos += 1; return { ok: true, value: arr }; }
      if (sep !== 0x2c) return err('invalid_json');
      pos += 1;
    }
  }

  function parseObject(depth: number): StrictJsonParseResult {
    if (depth > limits.maxDepth) return err('invalid_structure');
    pos += 1;
    skipWs();
    const obj: Record<string, unknown> = {};
    if (pos < len && raw.charCodeAt(pos) === 0x7d) { pos += 1; return { ok: true, value: obj }; }
    const seen = new Set<string>();
    while (true) {
      skipWs();
      const keyRes = parseString();
      if (!keyRes.ok) return keyRes;
      if (seen.has(keyRes.value)) return err('duplicate_key');
      seen.add(keyRes.value);
      skipWs();
      if (pos >= len || raw.charCodeAt(pos) !== 0x3a) return err('invalid_json');
      pos += 1;
      const valRes = parseValue(depth);
      if (!valRes.ok) return valRes;
      // Define as own data property so a wire `"__proto__"` key never mutates prototypes before validation rejects it.
      Object.defineProperty(obj, keyRes.value, {
        value: valRes.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      skipWs();
      if (pos >= len) return err('invalid_json');
      const sep = raw.charCodeAt(pos);
      if (sep === 0x7d) { pos += 1; return { ok: true, value: obj }; }
      if (sep !== 0x2c) return err('invalid_json');
      pos += 1;
    }
  }

  const parsed = parseValue(0);
  if (!parsed.ok) return parsed;
  skipWs();
  return pos === len ? parsed : err('invalid_json');
}
