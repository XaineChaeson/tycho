// The reader needs the alias and fragment independently of the page-level reference graph.
export interface WikiLink {
  target: string;
  alias?: string;
  section?: string;
}

export function wikiTextSegments(text: string): (WikiLink | {text:string})[] {
  const segments: (WikiLink | {text:string})[] = [];
  let offset = 0;
  for (const match of text.matchAll(/\[\[([^\]#|]+)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/g)) {
    const target = match[1]!.trim();
    if (!target) continue;
    if (offset < match.index) segments.push({text:text.slice(offset, match.index)});
    segments.push({target, alias:match[3]?.trim(), section:match[2]?.trim()});
    offset = match.index + match[0].length;
  }
  if (offset < text.length) segments.push({text:text.slice(offset)});
  return segments;
}
