import { ChevronDown, ChevronRight, FileText, Folder, Search } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { useWikiCopy } from './wiki-copy';
import { humanizeDisplayPath, V1Button } from '../primitives';
import { inheritedLevel, levelAt, readableAt, type AccessNode, type Level, type Scope } from './access-model';

interface TreeProps {
  nodes: AccessNode[];
  scope: Scope;
  base: Scope;
  effective: Scope;
  policy?: boolean;
  onChange: (prefix: string, level: Level) => void;
}
const levels: Level[] = ['none','read','write'];
export function PermissionTree({ nodes, scope, base, effective, policy, onChange }: TreeProps) {
  const copy = useWikiCopy();
  const id = useId();
  const [search,setSearch] = useState('');
  const [opened,setOpened] = useState<Set<string>>(() => new Set());
  const query = search.trim().toLocaleLowerCase();
  const overridePaths = useMemo(() => [...new Set([...effective.read, ...effective.write])], [effective]);
  const visible = useMemo(() => {
    if (!query) return nodes;
    const filter = (node: AccessNode): AccessNode[] => {
      const labels = node.kind === 'file' ? [node.prefix, ...node.sample_titles] : [node.prefix];
      if (labels.some(s => s.toLocaleLowerCase().includes(query))) return [node];
      const children = node.children.flatMap(filter);
      return children.length ? [{...node, children}] : [];
    };
    return nodes.flatMap(filter);
  }, [nodes,query]);
  function renderNode(node: AccessNode, depth: number) {
    const directory = node.kind === 'dir';
    const expanded = Boolean(query) || opened.has(node.prefix);
    const path = humanizeDisplayPath(node.prefix);
    const floor = inheritedLevel(scope,base,node.prefix);
    const value = levelAt(effective,node.prefix);
    const onlyWrite = value === 'write' && !readableAt(effective,node.prefix);
    const mixed = directory && overridePaths.some(p => p !== node.prefix && p.startsWith(node.prefix) && levelAt(effective,p) !== value);
    const title = humanizeDisplayPath(directory ? node.name : node.sample_titles[0] || node.name);
    const toggle = () => setOpened(previous => {
      const next = new Set(previous);
      if (next.has(node.prefix)) next.delete(node.prefix); else next.add(node.prefix);
      return next;
    });
    return <li key={node.prefix}>
      <div className="permission-row" role="group" aria-label={path}>
        <div className="permission-node" style={{paddingInlineStart: `min(${depth * 0.875}rem, 5.25rem)`}}>
          {directory ? <button type="button" className="permission-fold" aria-expanded={expanded}
            aria-label={copy(expanded ? 'at.collapse' : 'at.expand',{path})} onClick={toggle} disabled={Boolean(query)}>
            {expanded ? <ChevronDown /> : <ChevronRight />}
          </button> : <span className="permission-fold" aria-hidden="true" />}
          {directory ? <Folder className="permission-symbol" aria-hidden="true" /> : <FileText className="permission-symbol" aria-hidden="true" />}
          <div className="min-w-0 flex-1">
            <div className="permission-title" title={title}>{title}</div>
            <div className="permission-meta" title={directory ? undefined : path}>{directory ? copy('at.stats',{pages:node.total_pages,resident:node.resident_pages}) : path}</div>
            {directory && node.sample_titles.length > 0 && <div className="permission-sample">{node.sample_titles.slice(0,2).map(humanizeDisplayPath).join(' · ')}</div>}
          </div>
        </div>
        <div className="permission-options">
          {(policy ? levels.slice(0,2) : levels).map(level => <label key={level}>
            <input type="radio" name={id + node.prefix} value={level} checked={!onlyWrite && !mixed && value === level}
              disabled={levels.indexOf(level) < levels.indexOf(floor)}
              onChange={() => onChange(node.prefix,level)} />
            <span>{copy(`at.${level}`)}</span>
          </label>)}
        </div>
        {mixed && <small className="permission-inherited">{copy('at.mixed')}</small>}
        {onlyWrite ? <small className="permission-inherited">{copy('at.writeOnlyNote')}</small> :
          floor !== 'none' && <small className="permission-inherited">{copy('at.inherit',{level:copy(`at.${floor}`)})}</small>}
      </div>
      {directory && expanded && <ul>{node.children.map(child => renderNode(child,depth+1))}</ul>}
    </li>;
  }
  return <div className="permission-tree-wrap">
    <label className="permission-search"><Search aria-hidden="true" />
      <input type="search" name="directory-search" aria-label={copy('at.search')} placeholder={copy('at.searchPlaceholder')}
        autoComplete="off" value={search} onChange={e => setSearch(e.target.value)} />
    </label>
    {visible.length ? <ul className="permission-tree" data-slot="wiki-access-tree">{visible.map(n => renderNode(n,0))}</ul> :
      <p className="permission-meta py-3">{copy(query ? 'at.noMatches' : 'at.emptyTree')}</p>}
    {query && <V1Button size="xs" className="mt-2 self-start" onClick={() => setSearch('')}>{copy('at.clearSearch')}</V1Button>}
  </div>;
}
