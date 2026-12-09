import type { AssembledContext } from '@/lib/context-preview';
import { humanizeDisplayPath, isBareUlid } from '../primitives';

interface Span {start:number; end:number}
interface Piece {rawStart:number; rawEnd:number; shown:string; opaque:boolean}
const literal = (text:string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function matches(text:string, query:string): Span[] {
  if (!query) return [];
  return Array.from(text.matchAll(new RegExp(literal(query),'giu')), m => ({start:m.index, end:m.index + m[0].length}));
}

export function searchPrompt(raw: string, sections: AssembledContext['sections'], query: string) {
  // The API counts code points; regex matches and JS string slicing use UTF-16 offsets.
  const points = Array.from(raw);
  let rawOffset = 0;
  let shownOffset = 0;
  const index = sections.map(section => {
    const source = points.slice(section.start_char, section.end_char).join('');
    const pieces: Piece[] = [];
    let pos = 0;
    function add(start:number, end:number, opaque:boolean) {
      if (end <= start) return;
      const value = source.slice(start,end);
      pieces.push({rawStart:rawOffset + start, rawEnd:rawOffset + end, shown:opaque ? humanizeDisplayPath(value) : value, opaque});
    }
    for (const m of source.matchAll(/\b[A-Za-z0-9]{26}\b/g)) {
      if (!isBareUlid(m[0])) continue;
      add(pos,m.index,false);
      pos = m.index + m[0].length;
      add(m.index,pos,true);
    }
    add(pos,source.length,false);
    rawOffset += source.length;
    return {section, pieces};
  });
  const display = index.flatMap(s => s.pieces.map(p => p.shown)).join('');
  const rawHits = matches(raw,query);
  const shortHits = display !== raw ? matches(display,query) : [];
  let rawIndex = 0;
  let shortIndex = 0;
  return index.flatMap(({section, pieces}) => {
    const words: {text:string; hit:boolean}[] = [];
    for (const p of pieces) {
      const spans: Span[] = [];
      while (rawHits[rawIndex] && rawHits[rawIndex]!.end <= p.rawStart) rawIndex++;
      for (let i = rawIndex; i < rawHits.length && rawHits[i]!.start < p.rawEnd; i++) {
        const hit = rawHits[i]!;
        spans.push(p.opaque ? {start:0, end:p.shown.length} :
          {start:Math.max(0, hit.start - p.rawStart), end:Math.min(p.shown.length, hit.end - p.rawStart)});
      }
      while (shortHits[shortIndex] && shortHits[shortIndex]!.end <= shownOffset) shortIndex++;
      for (let i = shortIndex; i < shortHits.length && shortHits[i]!.start < shownOffset + p.shown.length; i++) {
        const hit = shortHits[i]!;
        spans.push({start:Math.max(0,hit.start - shownOffset), end:Math.min(p.shown.length,hit.end - shownOffset)});
      }
      let pos = 0;
      for (const span of spans.sort((a,b) => a.start - b.start)) {
        if (span.end <= pos) continue;
        if (span.start > pos) words.push({text:p.shown.slice(pos,span.start), hit:false});
        words.push({text:p.shown.slice(Math.max(pos,span.start),span.end), hit:true});
        pos = span.end;
      }
      if (pos < p.shown.length) words.push({text:p.shown.slice(pos), hit:false});
      shownOffset += p.shown.length;
    }
    return !query || words.some(w => w.hit) ? [{...section, words}] : [];
  });
}
