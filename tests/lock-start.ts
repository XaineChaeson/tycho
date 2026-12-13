// PID reuse fixtures need a valid, comparable timestamp, not arbitrary text.
import './guard.ts';

export const earlierStart = process.platform === 'linux' ? 'ce15a213-2042-4bb8-a38b-b858f2a1ab60:123'
  : process.platform === 'win32' ? '125911584000000000' : (process.platform === 'darwin' ? 'UTC:' : '') + 'Sat Jan  1 00:00:00 2000';
