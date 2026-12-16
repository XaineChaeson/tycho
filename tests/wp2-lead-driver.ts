// This fixture speaks the lead wire format directly. Its private event is legible only to its parser.
import './guard.ts';
import type { LeadDriver } from '../adapters/lead-launch.ts';

const child = `
const emit = value => console.log(JSON.stringify(value));
const [access, marker, names] = process.argv.slice(1);
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'side_ask') { emit({ echo: msg.prompt.split('\\n').at(-1) }); return; }
  if (msg.type === 'control_request') {
    emit({type:'control_response', response:{request_id:msg.request_id, subtype:'success'}});
    if (msg.request.subtype === 'interrupt') process.exit(0);
    return;
  }
  emit({type:'system', subtype:'init', tools:JSON.parse(names).map(n => 'mcp__tycho__' + n), session_id:marker});
  emit({type:'fixture_event', operation:'observe'});
  if (JSON.stringify(msg).includes('wait-for-stop')) return;
  emit({type:'result', is_error:false, result:'fixture-' + access});
});
`;

export const fakeLead: LeadDriver = {
  replyMode: 'legacy',
  locateCommand: () => [process.execPath, '-e', child, '--'],
  buildLaunch({ argv, env, access, marker, tools }) {
    return { command: argv[0], args: [...argv.slice(1), access, marker, JSON.stringify(tools)], env, config: {} };
  },
  parseLine(line) {
    const event = JSON.parse(line);
    return event.type === 'fixture_event'
      ? [{ kind: 'tool.start', id: 'fixture-1', name: event.operation, title: '只读观察', category: 'read' }]
      : [];
  },
};
