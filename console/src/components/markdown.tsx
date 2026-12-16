import { attachmentReferenceId } from '@/lib/file-reference';
// What the Router or a Worker writes, read as GitHub-flavoured Markdown by react-markdown.
// Raw HTML in it is dropped, never rendered (no rehype-raw): it reaches the page as the
// elements Markdown itself makes and nothing else. Tables, display math and code blocks each
// scroll sideways on their own, so wide content never widens the page.
import { QueryClientContext, useQuery } from '@tanstack/react-query';
import { Download, FileText } from 'lucide-react';
import { createContext, Fragment, isValidElement, lazy, Suspense, useContext, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
  type ExtraProps,
  type UrlTransform,
} from 'react-markdown';
import { Link, useInRouterContext } from 'react-router';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { ArtifactFrame, ConversationImage, FilePlaceholder, MermaidBlock } from '@/components/artifact-preview';
import { useAttachmentPreview } from '@/components/attachment-preview-group';
import { StatusDot } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { projectFileRawUrl } from '@/lib/api';
import { canInlinePreview } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import { projectFilesQuery, tasksQuery } from '@/lib/queries';
import type { ProjectFileSummary, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { wikiTextSegments, type WikiLink } from '@/lib/wiki-link';
import { slugifyWikiHeading } from '@shared/wiki.ts';

import { ProjectFilePreview } from './project-file-preview';
import { remarkHanBold } from './remark-han-bold';
import { remarkTexDelimiters } from './remark-tex-delimiters';

type HastElement = NonNullable<ExtraProps['node']>;

const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkTexDelimiters, remarkHanBold];
const Formula = lazy(() => import('./katex-formula'));

const SAME_ORIGIN_PROJECT_IMAGE = /^\/api\/projects\/[^/]+\/files\/[^/]+\/raw(?:\?|$)/;
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,/i;
const TYCHO_FILE_SCHEME = 'tycho-file://';
const TASK_ULID_PATTERN = /\b([0-9A-HJKMNP-TV-Z]{26})\b/g;
const EXACT_TASK_ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_TASK_PILL_TITLE_CHARS = 24;
const EMPTY_TASK_MAP: ReadonlyMap<string, Task> = new Map();

const InsidePreContext = createContext(false);
const InsideLinkContext = createContext(false);

function truncatePillTitle(title: string): string {
  const chars = [...title];
  if (chars.length <= MAX_TASK_PILL_TITLE_CHARS) return title;
  return `${chars.slice(0, MAX_TASK_PILL_TITLE_CHARS).join('')}…`;
}

function taskPillHref(task: Task): string {
  if (task.project_id) {
    return `/projects/${encodeURIComponent(task.project_id)}?thread=${encodeURIComponent(task.id)}`;
  }
  return `/task/${encodeURIComponent(task.id)}`;
}

function InlineTaskPill({ task }: { task: Task }) {
  const inRouter = useInRouterContext();
  const to = taskPillHref(task);
  const label = truncatePillTitle(task.title || task.id);
  const className = 'mx-0.5 inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted/80 px-2 py-0.5 align-baseline text-xs leading-4 font-medium text-foreground no-underline transition-colors duration-100 hover:border-brand-border hover:bg-brand-soft/60 hover:text-brand-foreground';
  const body = (
    <>
      <StatusDot state={task.summary?.dot ?? task.state} className="size-3" />
      <span className="truncate">{label}</span>
    </>
  );

  if (inRouter) {
    return (
      <Link to={to} data-task-pill={task.id} title={task.title || task.id} className={className}>
        {body}
      </Link>
    );
  }
  return (
    <a href={`#${to}`} data-task-pill={task.id} title={task.title || task.id} className={className}>
      {body}
    </a>
  );
}

// What a `[[wikilink]]` in a page's body turns into. The reader that owns the page answers this:
// markdown.tsx knows a link when it sees one, never which vault or project it belongs to. A
// target the reader cannot open still reads as itself, styled so it is not mistaken for a link.
export interface WikiLinkView {
  label: string;
  // An address that opens it, when the reader has one; otherwise it opens in place.
  to?: string | undefined;
  target?: '_blank';
  onOpen?: (() => void) | undefined;
  tone?: 'deprecated' | 'missing' | undefined;
  hint?: string | undefined;
}

export type WikiLinkResolver = (link: WikiLink) => WikiLinkView;

export function WikiLinkPill({ link, resolve }: { link: WikiLink; resolve: WikiLinkResolver }) {
  const inRouter = useInRouterContext();
  const view = resolve(link);
  const className = cn(
    'mx-0.5 inline wrap-anywhere rounded px-0.5 align-baseline font-medium no-underline transition-colors duration-100',
    view.tone === 'missing'
      ? 'cursor-help border border-dashed border-border text-muted-foreground'
      : view.tone === 'deprecated'
        ? 'bg-muted/70 text-muted-foreground hover:text-foreground'
        : 'text-link hover:bg-brand-soft/60 hover:text-brand-foreground',
  );
  const title = view.hint;
  if (view.to !== undefined && inRouter) {
    return <Link to={view.to} target={view.target} rel={view.target && 'noopener'} title={title} data-wiki-link={link.target} className={className}>{view.label}</Link>;
  }
  if (view.onOpen !== undefined) {
    return <button type="button" title={title} data-wiki-link={link.target} className={className} onClick={view.onOpen}>{view.label}</button>;
  }
  return <span title={title} data-wiki-link={link.target} className={className}>{view.label}</span>;
}

// Task ULIDs named by a round, inside one run of plain text: the reader turns the ones it knows
// into pills and leaves the rest of the sentence alone.
function linkifyTasks(text: string, taskMap: ReadonlyMap<string, Task>): ReactNode {
  TASK_ULID_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null = null;
  let lastIndex = 0;
  let parts: ReactNode[] | null = null;

  while ((match = TASK_ULID_PATTERN.exec(text)) !== null) {
    const ulid = match[1]!;
    const task = taskMap.get(ulid);
    if (!task) continue;
    if (!parts) parts = [];
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    parts.push(<InlineTaskPill key={`${ulid}:${match.index}`} task={task} />);
    lastIndex = match.index + ulid.length;
  }

  if (!parts) return text;
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts;
}

// A run of plain text: every `[[wikilink]]` and every task pill it names, in the order they were
// written. Only text nodes come through here, so brackets and ULIDs inside a code fence or an
// inline code span reach the page exactly as typed.
function linkifyText(text: string, taskMap: ReadonlyMap<string, Task>, resolve: WikiLinkResolver | undefined): ReactNode {
  const segments = resolve ? wikiTextSegments(text) : [{ text }];
  const parts: ReactNode[] = [];
  segments.forEach((segment, index) => {
    if ('text' in segment) {
      const linked = taskMap.size > 0 ? linkifyTasks(segment.text, taskMap) : segment.text;
      if (typeof linked === 'string') { if (linked !== '') parts.push(linked); return; }
      parts.push(<Fragment key={`t${index}`}>{linked}</Fragment>);
      return;
    }
    parts.push(<WikiLinkPill key={`w${index}`} link={segment} resolve={resolve!} />);
  });
  if (parts.length === 1 && typeof parts[0] === 'string') return parts[0];
  if (parts.length === 0) return text;
  return parts;
}

function linkifyChildren(children: ReactNode, taskMap: ReadonlyMap<string, Task>, resolve: WikiLinkResolver | undefined): ReactNode {
  if (typeof children === 'string') return linkifyText(children, taskMap, resolve);
  if (Array.isArray(children)) {
    return children.map((child, index) => (
      typeof child === 'string'
        ? <Fragment key={index}>{linkifyText(child, taskMap, resolve)}</Fragment>
        : child
    ));
  }
  return children;
}

function InlineCode({
  children,
  taskMap,
  ...props
}: ComponentProps<'code'> & { taskMap: ReadonlyMap<string, Task> }) {
  const insidePre = useContext(InsidePreContext);
  const insideLink = useContext(InsideLinkContext);
  if (!insidePre && !insideLink && taskMap.size > 0) {
    const raw = extractText(children).trim();
    if (EXACT_TASK_ULID_PATTERN.test(raw)) {
      const task = taskMap.get(raw);
      if (task) return <InlineTaskPill task={task} />;
    }
  }
  return <code {...props}>{children}</code>;
}

export function isSafeInlineImage(src: string | undefined): boolean {
  if (!src) return false;
  if (SAME_ORIGIN_PROJECT_IMAGE.test(src) && !/\/\.\.(?:\/|$)/.test(src)) return true;
  if (SAFE_DATA_IMAGE.test(src) || src.startsWith('blob:')) return true;
  return false;
}

const safeUrlTransform: UrlTransform = (url, key, node) => {
  if (url.startsWith(TYCHO_FILE_SCHEME) && ((key === 'href' && node.tagName === 'a') || (key === 'src' && node.tagName === 'img'))) {
    return url;
  }
  if (key === 'src' && node.tagName === 'img' && (SAFE_DATA_IMAGE.test(url) || url.startsWith('blob:'))) {
    return url;
  }
  return defaultUrlTransform(url);
};

function extractText(children: ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(children)) return extractText(children.props.children);
  return '';
}

function fencedSource(node: HastElement | undefined, language: string): string | null {
  if (!node || node.children.length !== 1) return null;
  const child = node.children[0];
  if (!child || child.type !== 'element' || child.tagName !== 'code') return null;
  const rawClass: unknown = child.properties?.className;
  const classes = Array.isArray(rawClass)
    ? rawClass.map(String)
    : typeof rawClass === 'string'
      ? rawClass.split(/\s+/)
      : [];
  if (!classes.includes('language-' + language)) return null;

  let text = '';
  for (const part of child.children) {
    if (part.type === 'text') text += part.value;
  }
  return text.replace(/\n$/, '');
}

function hasRenderableArtifactLink(node: HastElement | undefined, projectId: string | undefined): boolean {
  if (!node || !projectId) return false;
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if ((child.tagName === 'a' && attachmentReferenceId(child.properties?.href, projectId))
      || (child.tagName === 'img' && attachmentReferenceId(child.properties?.src, projectId))) {
      return true;
    }
    if (hasRenderableArtifactLink(child, projectId)) return true;
  }
  return false;
}

function InlineImage({ src, alt, fileName, onPreview }: {
  src: string; alt?: string; fileName?: string; onPreview?: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  return (
    <ConversationImage key={src} src={src} alt={alt} fileName={fileName} onPreview={onPreview}
      ariaLabel={alt ? t('core.markdown.zoomImageAlt', { alt }) : t('core.markdown.zoomImage')}
      projectFile={SAME_ORIGIN_PROJECT_IMAGE.test(src)} imageClass="my-2 max-h-80 max-w-full rounded-lg border border-border object-contain" />
  );
}

function isPreviewableArtifactMime(mime: string | null | undefined): boolean {
  if (!mime) return false;
  const base = mime.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return base === 'text/html' || base === 'image/svg+xml';
}

function ProjectFileLinkView({
  projectId,
  fileId,
  label,
  cached,
}: {
  projectId: string;
  fileId: string;
  label: string;
  cached: ProjectFileSummary | undefined;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const open = useAttachmentPreview(projectId, fileId);
  const trigger = useRef<HTMLButtonElement>(null);
  const { t } = useI18n();

  if (cached?.unavailable) return <FilePlaceholder name={cached.name || label} />;
  if (cached && isPreviewableArtifactMime(cached.mime)) {
    return (
      <ArtifactFrame
        projectId={projectId}
        fileId={fileId}
        onPreview={open}
        title={label || cached.name || undefined}
        mime={cached.mime}
        mode="inline"
      />
    );
  }

  if (cached && (cached.is_image || /^image\//i.test(cached.mime))) {
    return <InlineImage src={projectFileRawUrl(projectId, fileId)} alt={label || cached.name} fileName={cached.name} onPreview={open} />;
  }

  const displayName = label || cached?.name || fileId;
  if (cached && canInlinePreview(cached)) {
    return (
      <>
        <span className="my-1 inline-flex max-w-full items-center gap-1 rounded-lg border border-border bg-muted/50 px-2 py-1 text-xs font-medium text-foreground">
          <button
            type="button"
            ref={trigger}
            onClick={event => { if (open) open(event.currentTarget); else setPreviewOpen(true); }}
            className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-foreground hover:text-link focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <FileText className="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
            <span className="max-w-[260px] truncate">{displayName}</span>
          </button>
          <a
            href={projectFileRawUrl(projectId, fileId, true)}
            download={cached.name || true}
            aria-label={t('proj.files.downloadNamed', { name: cached.name || displayName })}
            className="inline-flex size-5 flex-none items-center justify-center rounded-xs text-muted-foreground no-underline hover:bg-hover hover:text-foreground"
          >
            <Download className="size-3" aria-hidden="true" />
          </a>
        </span>
        {previewOpen ? (
          <ProjectFilePreview
            projectId={projectId}
            file={cached}
            footer={<a className="text-xs text-[var(--fg-secondary)] underline" href={`#/agents/${encodeURIComponent(projectId)}/files?file=${encodeURIComponent(fileId)}`}>{t('v1.chat.artifactOpenFiles')}</a>}
            onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus({ preventScroll: true }); }}
            onOpenChange={(next) => { if (!next) setPreviewOpen(false); }}
          />
        ) : null}
      </>
    );
  }
  return (
    <a
      href={projectFileRawUrl(projectId, fileId, true)}
      download={cached?.name || true}
      className="my-1 inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/50 px-2.5 py-1 text-xs font-medium text-foreground no-underline transition-colors hover:bg-muted"
    >
      <FileText className="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
      <span className="max-w-[260px] truncate">{displayName}</span>
      <Download className="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
    </a>
  );
}

function ProjectFileLinkWithQuery({
  projectId,
  fileId,
  label,
  knownFile,
}: {
  projectId: string;
  fileId: string;
  label: string;
  knownFile: ProjectFileSummary | undefined;
}) {
  const { t } = useI18n();
  const { data, error } = useQuery({
    ...projectFilesQuery(projectId),
    enabled: Boolean(projectId) && !knownFile,
  });
  const cached = knownFile ?? data?.files.find((file) => file.id === fileId);
  if (!cached) {
    if (data) return <FilePlaceholder name={label} />;
    return <span className="text-muted-foreground">{label} {error ? t('proj.preview.loadFailed', { reason: error.message }) : t('common.loading')}</span>;
  }
  return <ProjectFileLinkView projectId={projectId} fileId={fileId} label={label} cached={cached} />;
}

function ProjectFileLink({
  projectId,
  fileId,
  label,
  files,
}: {
  projectId: string;
  fileId: string;
  label: string;
  files?: readonly ProjectFileSummary[];
}) {
  const knownFile = files?.find((file) => file.id === fileId);
  const client = useContext(QueryClientContext);
  if (client) {
    return (
      <ProjectFileLinkWithQuery
        projectId={projectId}
        fileId={fileId}
        label={label}
        knownFile={knownFile}
      />
    );
  }
  return <ProjectFileLinkView projectId={projectId} fileId={fileId} label={label} cached={knownFile} />;
}

interface MarkdownRenderContextValue {
  projectId: string | undefined;
  files: readonly ProjectFileSummary[] | undefined;
  taskMap: ReadonlyMap<string, Task>;
  headingAnchorPrefix: string | undefined;
  wikiLink: WikiLinkResolver | undefined;
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  projectId: undefined,
  files: undefined,
  taskMap: EMPTY_TASK_MAP,
  headingAnchorPrefix: undefined,
  wikiLink: undefined,
});

function ContextualHeading({
  level,
  children,
  ...props
}: ComponentProps<'h2'> & { level: 1 | 2 | 3 | 4 | 5 | 6 }) {
  const { headingAnchorPrefix } = useContext(MarkdownRenderContext);
  const slug = headingAnchorPrefix && (level === 2 || level === 3)
    ? `${headingAnchorPrefix}-${slugifyWikiHeading(extractText(children))}`
    : undefined;
  const Tag = `h${level}` as const;
  return (
    <Tag {...props} id={props.id ?? slug}>
      <ContextualTaskLinkified>{children}</ContextualTaskLinkified>
    </Tag>
  );
}

function ContextualTaskLinkified({ children }: { children: ReactNode }) {
  const { taskMap, wikiLink } = useContext(MarkdownRenderContext);
  const insideLink = useContext(InsideLinkContext);
  if (insideLink || (taskMap.size === 0 && wikiLink === undefined)) return <>{children}</>;
  return <>{linkifyChildren(children, taskMap, wikiLink)}</>;
}

function ContextualInlineCode({ children, ...props }: ComponentProps<'code'>) {
  const { taskMap } = useContext(MarkdownRenderContext);
  const classes = props.className?.split(/\s+/);
  const display = classes?.includes('math-display');
  if (display || classes?.includes('math-inline')) {
    const source = extractText(children);
    return <Suspense fallback={<code>{source}</code>}><Formula source={source} display={display} /></Suspense>;
  }
  return <InlineCode taskMap={taskMap} {...props}>{children}</InlineCode>;
}

function ContextualTable({ node: _node, ...props }: ComponentProps<'table'> & ExtraProps) {
  const { t } = useI18n();
  return (
    <div className="prose-table" role="region" aria-label={t('core.markdown.table')} tabIndex={0}>
      <table {...props} />
    </div>
  );
}

function ContextualParagraph({ node, children, ...props }: ComponentProps<'p'> & ExtraProps) {
  const { projectId } = useContext(MarkdownRenderContext);
  const body = <ContextualTaskLinkified>{children}</ContextualTaskLinkified>;
  if (hasRenderableArtifactLink(node, projectId)) {
    return <div className="mb-2.5" {...props}>{body}</div>;
  }
  return <p {...props}>{body}</p>;
}

function ContextualAnchor({ node: _node, href, children, ...props }: ComponentProps<'a'> & ExtraProps) {
  const { projectId, files } = useContext(MarkdownRenderContext);
  const { t } = useI18n();
  const id = attachmentReferenceId(href, projectId);
  const open = useAttachmentPreview(projectId, id);
  const tychoLink = typeof href === 'string' && href.startsWith(TYCHO_FILE_SCHEME);
  const label = extractText(children).trim();
  if (id && projectId && (tychoLink || open)) {
    return <ProjectFileLink projectId={projectId} fileId={id} label={label} files={files} />;
  }
  if (tychoLink) {
    return (
      <Badge tone="plain" className="align-middle">
        {label || href.slice(TYCHO_FILE_SCHEME.length).trim() || t('core.markdown.artifact')}
      </Badge>
    );
  }
  return (
    <InsideLinkContext value={true}>
      <a {...props} href={href} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    </InsideLinkContext>
  );
}

function ContextualPre({ node, children, ...props }: ComponentProps<'pre'> & ExtraProps) {
  const math = fencedSource(node, 'math');
  if (math !== null) return <Suspense fallback={<pre>{math}</pre>}><Formula source={math} display /></Suspense>;
  const mermaidSource = fencedSource(node, 'mermaid');
  if (mermaidSource !== null) {
    return <MermaidBlock code={mermaidSource} />;
  }
  return (
    <InsidePreContext value={true}>
      <pre {...props}>{children}</pre>
    </InsidePreContext>
  );
}

function ContextualImage({ src, alt }: ComponentProps<'img'> & ExtraProps) {
  const { projectId, files } = useContext(MarkdownRenderContext);
  const open = useAttachmentPreview(projectId, attachmentReferenceId(src, projectId));
  if (typeof src === 'string' && src.startsWith(TYCHO_FILE_SCHEME)) {
    const fileId = attachmentReferenceId(src);
    return projectId && fileId ? <ProjectFileLink projectId={projectId} fileId={fileId} label={alt ?? ''} files={files} /> : <>{alt}</>;
  }
  if (typeof src === 'string' && isSafeInlineImage(src)) {
    return <InlineImage src={src} alt={alt} onPreview={open} />;
  }
  return typeof src === 'string' && src
    ? <a href={src} target="_blank" rel="noreferrer noopener">{alt || src}</a>
    : <>{alt}</>;
}

// Stable module-scope renderer components so task/file query updates never remount
// stateful descendants like open `<ImageLightbox>` dialogs or `<ArtifactFrame>` iframes.
const MARKDOWN_COMPONENTS: Components = {
  table: ContextualTable,
  p: ContextualParagraph,
  li: ({ node: _node, children, ...props }) => <li {...props}><ContextualTaskLinkified>{children}</ContextualTaskLinkified></li>,
  td: ({ node: _node, children, ...props }) => <td {...props}><ContextualTaskLinkified>{children}</ContextualTaskLinkified></td>,
  th: ({ node: _node, children, ...props }) => <th {...props}><ContextualTaskLinkified>{children}</ContextualTaskLinkified></th>,
  blockquote: ({ node: _node, children, ...props }) => <blockquote {...props}><ContextualTaskLinkified>{children}</ContextualTaskLinkified></blockquote>,
  strong: ({ node: _node, children, ...props }) => <strong {...props}><ContextualTaskLinkified>{children}</ContextualTaskLinkified></strong>,
  em: ({ node: _node, children, ...props }) => <em {...props}><ContextualTaskLinkified>{children}</ContextualTaskLinkified></em>,
  del: ({ node: _node, children, ...props }) => <del {...props}><ContextualTaskLinkified>{children}</ContextualTaskLinkified></del>,
  h1: ({ node, children, ...props }) => <ContextualHeading data-source-line={node?.position?.start.line} level={1} {...props}>{children}</ContextualHeading>,
  h2: ({ node, children, ...props }) => <ContextualHeading data-source-line={node?.position?.start.line} level={2} {...props}>{children}</ContextualHeading>,
  h3: ({ node, children, ...props }) => <ContextualHeading data-source-line={node?.position?.start.line} level={3} {...props}>{children}</ContextualHeading>,
  h4: ({ node, children, ...props }) => <ContextualHeading data-source-line={node?.position?.start.line} level={4} {...props}>{children}</ContextualHeading>,
  h5: ({ node: _node, children, ...props }) => <ContextualHeading level={5} {...props}>{children}</ContextualHeading>,
  h6: ({ node: _node, children, ...props }) => <ContextualHeading level={6} {...props}>{children}</ContextualHeading>,
  code: ({ node: _node, children, ...props }) => <ContextualInlineCode {...props}>{children}</ContextualInlineCode>,
  pre: ContextualPre,
  a: ContextualAnchor,
  // Same-origin project file images, raster data:image/ and blob: render inline with lightbox;
  // external URLs stay plain links so third-party images are never auto-fetched.
  img: ContextualImage,
};

function MarkdownView({
  text,
  className,
  projectId,
  files,
  taskMap,
  headingAnchorPrefix,
  wikiLink,
}: {
  text: string | null | undefined;
  className?: string;
  projectId?: string;
  files?: readonly ProjectFileSummary[];
  taskMap: ReadonlyMap<string, Task>;
  headingAnchorPrefix?: string;
  wikiLink?: WikiLinkResolver | undefined;
}) {
  const renderCtx = useMemo<MarkdownRenderContextValue>(
    () => ({ projectId, files, taskMap, headingAnchorPrefix, wikiLink }),
    [projectId, files, taskMap, headingAnchorPrefix, wikiLink],
  );

  return (
    <MarkdownRenderContext value={renderCtx}>
      <div className={cn('prose', className)}>
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          components={MARKDOWN_COMPONENTS}
          urlTransform={safeUrlTransform}
          skipHtml
        >
          {String(text ?? '')}
        </ReactMarkdown>
      </div>
    </MarkdownRenderContext>
  );
}

function MarkdownWithTasks({
  text,
  className,
  projectId,
  files,
  headingAnchorPrefix,
  wikiLink,
}: {
  text: string | null | undefined;
  className?: string;
  projectId?: string;
  files?: readonly ProjectFileSummary[];
  headingAnchorPrefix?: string;
  wikiLink?: WikiLinkResolver | undefined;
}) {
  // Subscribe passively to the tasks cache populated by Shell without issuing new requests.
  const { data } = useQuery({
    ...tasksQuery,
    enabled: false,
    retry: false,
  });

  const taskMap = useMemo<ReadonlyMap<string, Task>>(() => {
    const tasks = data?.tasks ?? [];
    const children = data?.children ?? [];
    if (tasks.length === 0 && children.length === 0) return EMPTY_TASK_MAP;
    const map = new Map<string, Task>();
    for (const task of tasks) map.set(task.id, task);
    for (const child of children) map.set(child.id, child);
    return map;
  }, [data?.tasks, data?.children]);

  return <MarkdownView text={text} className={className} projectId={projectId} files={files} taskMap={taskMap} headingAnchorPrefix={headingAnchorPrefix} wikiLink={wikiLink} />;
}

export function Markdown({
  text,
  className,
  projectId,
  files,
  headingAnchorPrefix,
  wikiLink,
}: {
  text: string | null | undefined;
  className?: string;
  projectId?: string;
  files?: readonly ProjectFileSummary[];
  headingAnchorPrefix?: string;
  // How this reader opens a `[[wikilink]]` it meets in the body. Left out, the body keeps its
  // brackets as written (every other surface that shows Markdown).
  wikiLink?: WikiLinkResolver | undefined;
}) {
  const client = useContext(QueryClientContext);
  if (client) {
    return <MarkdownWithTasks text={text} className={className} projectId={projectId} files={files} headingAnchorPrefix={headingAnchorPrefix} wikiLink={wikiLink} />;
  }
  return <MarkdownView text={text} className={className} projectId={projectId} files={files} taskMap={EMPTY_TASK_MAP} headingAnchorPrefix={headingAnchorPrefix} wikiLink={wikiLink} />;
}
