import { useWikiCopy } from './wiki-copy';
import { normalizeWikiPathPrefixes } from '@shared/wiki.ts';
import { messageOf } from '@/lib/api';
import { includeWritableReads, noScope, type Scope } from './access-model';

export function ScopeFields({title, value, onChange}: {title: string; value: string; onChange: (value: string) => void}) {
  return <label className="permission-field">{title}
    <input value={value} onChange={e => onChange(e.target.value)} autoComplete="off" spellCheck={false} />
  </label>;
}

export function AllShared({all,onChange}: {all:boolean; onChange:(next:boolean) => void}) {
  const copy = useWikiCopy();
  return <label className="permission-inline"><input type="checkbox" checked={all} onChange={e => onChange(e.target.checked)} />
    {copy('at.allScope')}</label>;
}

export function parseDraft(all: boolean, read: string, write = '', original = noScope): { scope: Scope; error?: never } | { scope?: never; error: string } {
  try {
    const paths = normalizeWikiPathPrefixes(read);
    // A nonblank prefix expression normalized to [] is the server's all-paths spelling.
    const wildcard = paths.length === 0 && /[^\s,;/\\]/.test(read);
    return {scope: includeWritableReads({all:all || wildcard, read:paths, write:normalizeWikiPathPrefixes(write)}, original)};
  } catch (error) { return {error:messageOf(error)}; }
}
