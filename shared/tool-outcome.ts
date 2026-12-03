import type { ToolCall } from './adapter-types.ts';
import { plainWords, unwrapShell } from './shell-words.ts';

// Only the actual input to a shell call is evidence. A title can be a description,
// and a native search tool can take a search pattern that looks like a command.
export function expectedExitOne(call: ToolCall | undefined): boolean {
  if (!call?.input || !['run', 'search'].includes(call.category)) return false;
  if (call.category === 'search' && !['command_execution', 'run_command'].includes(call.name)) return false;
  const inner = unwrapShell(call.input);
  const script = inner?.script ?? call.input;
  // Do not guess the status of a compound command or an ambiguous shell expansion.
  if (/[;&|<>(){}$\x60\r\n]/.test(script)) return false;
  const words = plainWords(script, inner?.dialect ?? 'posix');
  if (!words?.length) return false;
  const [program, ...args] = words;
  if (program === 'git' && args[0] === 'diff') {
    const end = args.indexOf('--');
    return args.slice(1, end < 0 ? undefined : end).includes('--quiet');
  }
  if (program === 'rg' && args.some(arg => /^--(?:pre|hostname-bin)(?:=|$)/.test(arg))) return false;
  return ['rg', 'grep', 'diff', 'test'].includes(program!) || program?.toLowerCase() === 'select-string';
}

export function toolOutcome(isError: boolean, exitCode: number | undefined, routineExitOne: boolean) {
  if (isError) return 'failed';
  if (exitCode === 1 && routineExitOne) return 'negative';
  return exitCode === undefined || exitCode === 0 ? 'completed' : 'failed';
}
