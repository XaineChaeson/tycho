// The attachment block is part of the stored task scope, including on older ledgers.
const HEADER = '[项目参考文件]'; // i18n-ignore

export function formatTaskProjectFilesScope(scope: string | undefined, files: readonly {id: string; name: string}[]): string | undefined {
  if (!files.length) return scope;
  const block = [HEADER, ...files.map(file => `- ${file.name} (tycho-file://${file.id})`)].join('\n');
  return scope?.trim() ? `${scope.trim()}\n\n${block}` : block;
}

export function splitTaskFileScope(value: string | undefined | null) {
  const files: {id: string; name: string}[] = [];
  const body: string[] = [];
  let inFiles = false;
  const lines = (value ?? '').split(/\r?\n/);
  const attachment = /^- (.+) \(tycho-file:\/\/([\w-]{1,64})\)$/;
  for (const [index, line] of lines.entries()) {
    if (line === HEADER && attachment.test(lines[index + 1] ?? '')) { inFiles = true; continue; }
    const ref = inFiles && attachment.exec(line);
    if (ref) files.push({ id: ref[2]!, name: ref[1]! });
    else { inFiles = false; body.push(line); }
  }
  return { scope: body.join('\n').trim(), files };
}
