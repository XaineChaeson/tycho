// The real node client runs separately from the temporary Host and exits with its input pipe.
import './guard.ts';
import { createInterface } from 'node:readline';
import { dshAdapter } from '../adapters/dsh.ts';
import { createClient } from '../node/client.ts';

const input = createInterface({ input: process.stdin });
const stop = new AbortController();
input.once('close', () => stop.abort());
process.once('SIGTERM', () => stop.abort());
const line = await new Promise(resolve => {
  input.once('line', resolve);
  input.once('close', () => resolve(undefined));
});
if (line !== undefined) {
  dshAdapter.canRoute = true;
  const node = createClient({
    ...JSON.parse(line),
    lookupEnv: async () => ({ env: process.env }),
    homeProjection: 'none',
  });
  await node.run(stop.signal);
}
input.close();
