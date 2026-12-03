export type Dialect = 'posix' | 'powershell';

// Split POSIX-shell words: '…' literal, "…" with backslash before \ " $ ` and newline, a
// bare backslash escaping the next character. Undefined when a word is left open or the
// line holds an operator, a substitution or a redirect: then it is not a plain command.
function posixWords(text: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    // A line break outside quotes ends a statement; it is blank too, so it is caught first.
    if (char === '\n' || char === '\r') {
      return undefined;
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (char === "'") {
      const close = text.indexOf("'", at + 1);
      if (close < 0) return undefined;
      word = (word ?? '') + text.slice(at + 1, close);
      at = close;
    } else if (char === '"') {
      let piece = '';
      for (at += 1; at < text.length && text[at] !== '"'; at += 1) {
        if (text[at] === '\\' && '\\"$`\n'.includes(text[at + 1] ?? '')) at += 1;
        else if (text[at] === '$' || text[at] === '`') return undefined;
        piece += text[at];
      }
      if (at >= text.length) return undefined;
      word = (word ?? '') + piece;
    } else if (char === '\\') {
      // Before a line break it continues the line: more than one plain line, so not read.
      if (at + 1 >= text.length || '\r\n'.includes(text[at + 1]!)) return undefined;
      word = (word ?? '') + text[at + 1];
      at += 1;
    } else if (';|&<>()$`\n'.includes(char)) {
      return undefined;
    } else {
      word = (word ?? '') + char;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

// PowerShell words for a script simple enough to read: '…' literal with '' for a quote,
// "…" only when nothing in it expands, a backslash an ordinary character (a Windows path).
// Undefined at a pipe, a statement separator, a block, a variable or a subexpression.
function powershellWords(text: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]!;
    // A line break outside quotes ends a statement; it is blank too, so it is caught first.
    if (char === '\n' || char === '\r') {
      return undefined;
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (char === "'") {
      let piece = '';
      for (at += 1; ; at += 1) {
        if (at >= text.length) return undefined;
        if (text[at] === "'") {
          if (text[at + 1] !== "'") break;
          at += 1;
        }
        piece += text[at];
      }
      word = (word ?? '') + piece;
    } else if (char === '"') {
      const close = text.indexOf('"', at + 1);
      if (close < 0) return undefined;
      const piece = text.slice(at + 1, close);
      if (/[$`]/.test(piece)) return undefined;
      word = (word ?? '') + piece;
      at = close;
    } else if (';|&<>(){}$`@,\n'.includes(char)) {
      return undefined;
    } else {
      word = (word ?? '') + char;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

const base = (program: string): string => program.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.exe$/, '');
// Switches PowerShell may carry before -Command without changing what the script is.
const POWERSHELL_FLAGS = new Set(['-noprofile', '-nologo', '-noninteractive']);

// The script inside `powershell.exe -Command "…"` or `bash -lc '…'`, when the line is
// exactly that and nothing else.
export function unwrapShell(command: string): { script: string; dialect: Dialect } | undefined {
  const words = posixWords(command);
  if (!words || words.length < 3) return undefined;
  const program = base(words[0]!);
  if (program === 'powershell' || program === 'pwsh') {
    let at = 1;
    while (at < words.length && POWERSHELL_FLAGS.has(words[at]!.toLowerCase())) at += 1;
    const flag = words[at]?.toLowerCase();
    if ((flag === '-command' || flag === '-c') && at + 2 === words.length) return { script: words[at + 1]!, dialect: 'powershell' };
    return undefined;
  }
  if (['bash', 'sh', 'zsh'].includes(program) && words.length === 3 && ['-c', '-lc'].includes(words[1]!)) {
    return { script: words[2]!, dialect: 'posix' };
  }
  return undefined;
}

export function plainWords(script: string, dialect: Dialect): string[] | undefined {
  return dialect === 'posix' ? posixWords(script) : powershellWords(script);
}
