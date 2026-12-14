// Native fetch follows redirects below the global wrapper. Stop the connection before DNS,
// including for clients which captured fetch early or call http, https or net directly.
import { Socket } from 'node:net';

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost']);
const denied = () => Object.assign(new Error('测试进程禁止外部请求'), { code: 'ERR_TEST_EGRESS' });

const protectedSocket = Symbol.for('tycho.test.loopback');
if (!Object.hasOwn(Socket.prototype, protectedSocket)) install();
function install(): void {
  const original = Socket.prototype.connect;
  type Options = { host?: string; port?: unknown; path?: string; lookup?: unknown; family?: number };
  Socket.prototype.connect = function (this: Socket, ...input: unknown[]) {
    // net.connect and tls.connect may pass an already normalized options/callback pair.
    const args = Array.isArray(input[0]) ? input[0] : input;
    const [first, second] = args;
    const config = typeof first === 'object' && first !== null ? first as Options : undefined;
    const path = config?.port === undefined && (config?.path ?? (typeof first === 'string' && !(Number(first) >= 0) ? first : undefined));
    const host = config?.host ?? (typeof second === 'string' ? second : 'localhost');
    if (path ? /^(?:\\\\|\/\/)/.test(path) && !/^\\\\\.\\pipe\\/i.test(path) : !loopback.has(host)) {
      process.nextTick(() => this.destroy(denied()));
      return this;
    }
    if (!path && host === 'localhost') {
      const ip = config?.family === 6 ? '::1' : '127.0.0.1';
      if (config) args[0] = { ...config, host: ip, lookup: undefined };
      else if (typeof second === 'string') args[1] = ip;
      else args.splice(1, 0, ip);
    }
    return Reflect.apply(original, this, input);
  } as typeof original;

  const localFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (['https:', 'http:'].includes(url.protocol) && url.hostname !== '[::1]' && !loopback.has(url.hostname)) throw denied();
    return localFetch(input, init);
  };
  Object.defineProperty(Socket.prototype, protectedSocket, { value: true });
}
