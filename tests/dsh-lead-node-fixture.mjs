// The real node client runs separately from the temporary Host and exits with its input pipe.
import './guard.ts';
import { createInterface } from 'node:readline';
import { enableCandidate } from './dsh-candidate.ts';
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
  const { lines, ...options } = JSON.parse(line);
  enableCandidate(lines);
  const node = createClient({
    ...options,
    lookupEnv: async () => ({ env: process.env }),
    homeProjection: 'none',
  });
  await node.run(stop.signal);
}
input.close();
