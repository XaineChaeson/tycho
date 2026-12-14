// Exercise the real child lifecycle with a test-only, tool-free protocol.
import './guard.ts';
import type { SideAskDriver } from '../adapters/side-ask.ts';

export const fakeSideAsk: SideAskDriver = {
  buildLaunch({ prompt }) {
    return {
      args: [],
      env: {},
      stdin: JSON.stringify({ type: 'side_ask', prompt }),
    };
  },
  parseOutput(stdout) {
    return JSON.parse(stdout).echo;
  },
};
