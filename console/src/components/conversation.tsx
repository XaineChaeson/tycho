// A conversation with a Router as the rows it is drawn from (lib/conversation.ts): the
// owner's messages on the right, the Router's replies as written text on the left, what
// happened in between as one gray line, the tasks a turn made, and the questions asked.
import { AppWindow, BookOpen, Cpu, Download, FileText, Layers, ListTodo, Loader2, Paperclip, Quote, Sparkles, Waypoints, Zap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { wikiPagePath } from '@/lib/wiki-path';
import { composerReferenceDisplayName, composerReferenceKey } from '@shared/composer-references.ts';
import type { ComposerReference } from '@shared/composer-references.ts';
import type { ProjectMessageOrigin } from '@shared/triggers.ts';
import { ACTION_TEXT, taskLine } from '@shared/labels.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { ApprovalCard } from '@/components/approval-card';
import { ArtifactFrame, ConversationImage, FilePlaceholder } from '@/components/artifact-preview';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Callout, Chevron, PRE, Rows, StateBadge, StatusDot, Time } from '@/components/bits';
import { ProjectFilePreview } from '@/components/file-preview';
import { Markdown } from '@/components/markdown';
import { formatFileSize } from '@/components/project-files';
import { QuotedMessageBody } from '@/components/quote-tray';
import { RouterTrajectory } from '@/components/router-trajectory';
import { TaskIdentityStrip } from '@/components/task-identity-strip';
import { taskPath } from '@/components/work-row';
import { projectFileRawUrl } from '@/lib/api';
import type { Item } from '@/lib/conversation';
import { canInlinePreview } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import { projectPath } from '@/lib/projects';
import type { QuoteSourceKey } from '@/lib/quotes';
import type { ProjectFileSummary, Task } from '@/lib/types';
import { cn } from '@/lib/utils';

// When something was said. It is there for anyone who hovers, focuses or presses it, and
// out of the way otherwise: a wall of clock times makes a conversation harder to read.
function Stamp({ at, className }: { at?: string | undefined; className?: string }) {
  const { t } = useI18n();
  const [shown, setShown] = useState(false);
  if (!at) return null;
  return (
    <button
      type="button"
      aria-label={t('proj.conv.timeAria', { time: fullTime(at) })}
      aria-pressed={shown}
      onClick={() => setShown((visible) => !visible)}
      className={cn(
        'rounded-xs px-1 text-2xs text-faint opacity-0 transition-opacity duration-100 group-hover:opacity-100 focus-visible:opacity-100',
        shown && 'opacity-100',
        className,
      )}
    >
      <time dateTime={at} title={fullTime(at)}>{formatTime(at)}</time>
    </button>
  );
}

function DateLine({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-3 py-1 text-2xs text-faint" role="separator">
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
      {text}
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  );
}

// The Router's side is marked with a small sign and its name, so a long conversation is
// told apart at a glance; the owner's side is the block on the right.
function Speaker() {
  return (
    <span aria-hidden="true" className="mt-0.5 flex size-6 flex-none items-center justify-center rounded-md bg-primary text-primary-foreground">
      <Sparkles className="size-3.5" strokeWidth={2} />
    </span>
  );
}

const MARKDOWN_TYCHO_FILE_LINK = /!?\[[^\]]*\]\(\s*tycho-file:\/\/([A-Za-z0-9_-]{1,64})\s*\)|<tycho-file:\/\/([A-Za-z0-9_-]{1,64})>/g;
const MARKDOWN_PROJECT_FILE_LINK = /!?\[[^\]]*\]\(\s*\/api\/projects\/[^/]+\/files\/([A-Za-z0-9_-]{1,64})\/raw(?:\?[^)\s]*)?\s*\)|<\/api\/projects\/[^/]+\/files\/([A-Za-z0-9_-]{1,64})\/raw(?:\?[^>\s]*)?>/g;
const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;

// Only suppress fallback attachment cards when Markdown actually renders a clickable link
// or inline image for that file — never when its ID is merely mentioned inside code.
function citedFileIds(text: string): Set<string> {
  const outsideCode = text.replace(FENCED_CODE_RE, ' ').replace(INLINE_CODE_RE, ' ');
  const ids = new Set<string>();
  for (const match of outsideCode.matchAll(MARKDOWN_TYCHO_FILE_LINK)) {
    const id = match[1] ?? match[2];
    if (id) ids.add(id);
  }
  for (const match of outsideCode.matchAll(MARKDOWN_PROJECT_FILE_LINK)) {
    const id = match[1] ?? match[2];
    if (id) ids.add(id);
  }
  return ids;
}

function isArtifactAttachment(file: ProjectFileSummary): boolean {
  return file.previewable && (!file.is_image || /svg/i.test(file.mime));
}

function ImageAttachmentThumb({
  projectId,
  file,
}: {
  projectId: string;
  file: ProjectFileSummary;
}) {
  const { t } = useI18n();
  const src = projectFileRawUrl(projectId, file.id);
  return (
    <ConversationImage key={src} src={src} alt={file.name} ariaLabel={t('proj.conv.viewImage', { name: file.name })}
      projectFile imageClass="h-28 max-w-[220px] rounded-lg border border-border/60 object-cover" />
  );
}

function FileAttachmentChip({
  projectId,
  file,
  onPreviewFile,
}: {
  projectId: string;
  file: ProjectFileSummary;
  onPreviewFile?: (file: ProjectFileSummary) => void;
}) {
  const { t } = useI18n();
  const downloadUrl = projectFileRawUrl(projectId, file.id, true);
  const isArtifact = isArtifactAttachment(file);
  const previewable = canInlinePreview(file);
  const Icon = isArtifact ? AppWindow : previewable ? FileText : Paperclip;

  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-background/80 px-2.5 py-1 text-xs text-foreground">
      {previewable && onPreviewFile ? (
        <button
          type="button"
          onClick={() => onPreviewFile(file)}
          className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-foreground hover:text-brand-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <Icon className={cn('size-3.5 flex-none', isArtifact ? 'text-brand-foreground' : 'text-muted-foreground')} aria-hidden="true" />
          <span className="max-w-[180px] truncate font-medium">{file.name}</span>
          <span className="flex-none text-2xs text-muted-foreground tabular-nums">{formatFileSize(file.size)}</span>
        </button>
      ) : (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Icon className="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
          <span className="max-w-[180px] truncate font-medium">{file.name}</span>
          <span className="flex-none text-2xs text-muted-foreground tabular-nums">{formatFileSize(file.size)}</span>
        </span>
      )}
      <a
        href={downloadUrl}
        download={file.name}
        aria-label={t('proj.files.downloadNamed', { name: file.name })}
        className="inline-flex size-5 flex-none items-center justify-center rounded-xs text-muted-foreground no-underline hover:bg-hover hover:text-foreground"
      >
        <Download className="size-3" aria-hidden="true" />
      </a>
    </span>
  );
}

function MineAttachments({
  attachments,
  expiredIds,
  projectId,
}: {
  attachments: readonly ProjectFileSummary[];
  expiredIds?: readonly string[];
  projectId?: string;
}) {
  const [previewFile, setPreviewFile] = useState<ProjectFileSummary | null>(null);
  const available = attachments.filter((file) => !file.unavailable);
  const images = available.filter((file) => file.is_image && !isArtifactAttachment(file));
  const files = available.filter((file) => !file.is_image || isArtifactAttachment(file));

  return (
    <>
      <div className="flex flex-col items-end gap-2">
        {expiredIds?.map((id) => <FilePlaceholder key={id} />)}
        {attachments.filter((file) => file.unavailable).map((file) => <FilePlaceholder key={file.id} name={file.name} />)}
        {images.length > 0 ? (
          <div className="flex flex-wrap justify-end gap-2">
            {images.map((file) => (
              <ImageAttachmentThumb
                key={file.id}
                projectId={projectId ?? file.project_id}
                file={file}
              />
            ))}
          </div>
        ) : null}
        {files.length > 0 ? (
          <div className="flex flex-wrap justify-end gap-1.5">
            {files.map((file) => (
              <FileAttachmentChip
                key={file.id}
                projectId={projectId ?? file.project_id}
                file={file}
                onPreviewFile={setPreviewFile}
              />
            ))}
          </div>
        ) : null}
      </div>

      <ProjectFilePreview
        projectId={projectId ?? previewFile?.project_id ?? ''}
        file={previewFile}
        onOpenChange={(next) => { if (!next) setPreviewFile(null); }}
      />
    </>
  );
}

function ReplyAttachments({
  attachments,
  expiredIds,
  text,
  projectId,
}: {
  attachments: readonly ProjectFileSummary[];
  expiredIds?: readonly string[];
  text: string;
  projectId?: string;
}) {
  const [previewFile, setPreviewFile] = useState<ProjectFileSummary | null>(null);
  const cited = citedFileIds(text);
  const remaining = attachments.filter((file) => !cited.has(file.id));
  const expired = expiredIds?.filter((id) => !cited.has(id)) ?? [];
  if (remaining.length === 0 && expired.length === 0) return null;

  const available = remaining.filter((file) => !file.unavailable);
  const artifacts = available.filter(isArtifactAttachment);
  const images = available.filter((file) => file.is_image && !isArtifactAttachment(file));
  const others = available.filter((file) => !file.is_image && !isArtifactAttachment(file));

  return (
    <>
      <div className="mt-2 flex flex-col gap-2">
        {expired.map((id) => <FilePlaceholder key={id} />)}
        {remaining.filter((file) => file.unavailable).map((file) => <FilePlaceholder key={file.id} name={file.name} />)}
        {artifacts.map((file) => (
          <ArtifactFrame
            key={file.id}
            projectId={projectId ?? file.project_id}
            fileId={file.id}
            title={file.name}
            mime={file.mime}
            mode="inline"
          />
        ))}
        {images.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {images.map((file) => (
              <ImageAttachmentThumb
                key={file.id}
                projectId={projectId ?? file.project_id}
                file={file}
              />
            ))}
          </div>
        ) : null}
        {others.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {others.map((file) => (
              <FileAttachmentChip
                key={file.id}
                projectId={projectId ?? file.project_id}
                file={file}
                onPreviewFile={setPreviewFile}
              />
            ))}
          </div>
        ) : null}
      </div>

      <ProjectFilePreview
        projectId={projectId ?? previewFile?.project_id ?? ''}
        file={previewFile}
        onOpenChange={(next) => { if (!next) setPreviewFile(null); }}
      />
    </>
  );
}

function isTaskResumable(task: Task): boolean {
  return task.resumable === true;
}

// Where a reference badge leads: the page that holds the thing named, and inside it the thing
// itself. A Wiki page is read in the knowledge base's reader, so its vault, its page and the
// commit this project reads it at ride in the address; a machine and a pool are rows of the
// machines page, named the same way. A host directory skill is managed on the skills page, which
// the address asks for it by slug. There is no ledger entry page any more, and a skill that lives
// only in one machine's own directory has no page of its own: those badges stay text.
export function referencePath(reference: ComposerReference): string | null {
  switch (reference.kind) {
    case 'skill':
      return reference.origin === 'directory' && reference.slug !== null
        ? `/skills?skill=${encodeURIComponent(reference.slug)}`
        : null;
    // A reference persisted while the ledger held knowledge: the store it named is gone, so
    // there is nothing to open. The badge is shown as text rather than sent nowhere.
    case 'knowledge': return null;
    // The vault, the page and the commit this project reads it at all ride along: the reader opens
    // the page the badge names, and reads the version the Lead was given rather than the current
    // index. A page with no fixed commit (nothing pinned, nothing published) leaves it out.
    case 'wiki': return wikiPagePath(reference.vault_id, reference.page_id, reference.commit);
    case 'task': return `/task/${reference.id}`;
    case 'machine': return `/machines?machine=${encodeURIComponent(reference.id)}`;
    case 'pool': return `/machines?pool=${encodeURIComponent(reference.id)}`;
  }
}

// The precise identifier, for the badge's tooltip: what the Lead was given, so a reader can
// check that the two agree.
function referenceIdentifiers(reference: ComposerReference): string {
  switch (reference.kind) {
    case 'skill': {
      // Where the skill comes from decides what identifies it: a ledger entry is named by the
      // `ref_id` a Task takes, a host directory skill by its `dir-<slug>`, and a machine-local one
      // by the machine and the slug only that machine knows.
      if (reference.machine_id !== null) {
        return `skill ${reference.slug ?? reference.id} · machine ${reference.machine_id}`;
      }
      return `skill ${reference.ref_id ?? reference.id}`;
    }
    case 'knowledge': return `${reference.id}@${reference.revision}`;
    case 'wiki': return `wiki:${reference.vault_id}/${reference.path}`;
    case 'task': return reference.id;
    case 'machine': return reference.id;
    case 'pool': return reference.id;
  }
}

const REFERENCE_KIND_KEY: Record<ComposerReference['kind'], string> = {
  skill: 'proj.composer.kindSkill',
  knowledge: 'proj.composer.kindKnowledge',
  wiki: 'proj.composer.kindWiki',
  task: 'proj.composer.kindTask',
  machine: 'proj.composer.kindMachine',
  pool: 'proj.composer.kindPool',
};

// What a message references, as badges under it: the owner picked these, the service derived
// their identifiers from the ledger, and the Lead was told the same ones.
function MineReferences({ references }: { references: readonly ComposerReference[] }) {
  const { t } = useI18n();
  if (references.length === 0) return null;
  return (
    <div role="list" aria-label={t('proj.composer.refBadgesLabel')} className="flex max-w-[82%] flex-wrap items-center justify-end gap-1">
      {references.map((reference) => {
        const Icon = reference.kind === 'skill' ? Sparkles
          : reference.kind === 'knowledge' ? BookOpen
            : reference.kind === 'wiki' ? Waypoints
              : reference.kind === 'task' ? ListTodo
                : reference.kind === 'pool' ? Layers
                  : Cpu;
        const className = 'inline-flex max-w-[220px] items-center gap-1 rounded-lg border border-border bg-muted/60 px-1.5 py-0.5 text-2xs text-muted-foreground';
        const body = (
          <>
            <Icon className="size-3 flex-none" aria-hidden="true" />
            {/* The badge names the thing as the menu did: a machine-local skill says which machine,
                so the transcript separates two machines' skills of one name as the pick did. */}
            <span className="min-w-0 truncate font-medium text-foreground">{composerReferenceDisplayName(reference)}</span>
            <span className="flex-none text-faint">{t(REFERENCE_KIND_KEY[reference.kind])}</span>
          </>
        );
        const path = referencePath(reference);
        return path === null
          ? <span key={composerReferenceKey(reference)} title={referenceIdentifiers(reference)} className={className}>{body}</span>
          : <Link key={composerReferenceKey(reference)} to={path} title={referenceIdentifiers(reference)} className={cn(className, 'hover:bg-hover hover:text-foreground')}>{body}</Link>;
      })}
    </div>
  );
}

// Who really set a cross-project thread going (shared/triggers.ts ProjectMessageOrigin), as the
// service read it out of the ledger: never guessed from the wording.
const ORIGIN_LABEL_KEYS: Readonly<Record<ProjectMessageOrigin, string>> = {
  owner: 'proj.msg.origin.owner',
  internal: 'proj.msg.origin.internal',
  external: 'proj.msg.origin.external',
};

// How the turn working a cross-project message stands, read off the message row.
const MESSAGE_STATUS_KEYS: Readonly<Record<string, string>> = {
  processing: 'proj.msg.statusProcessing',
  processed: 'proj.msg.statusProcessed',
  unverified: 'proj.msg.statusUnverified',
};

// A cross-project message another project's Router sent here (docs/design/project-sessions.md
// §4): the words are the service's and the sending project's, never the owner's, so it is a card
// of its own rather than a bubble. The header says where it came from, who set the thread going,
// how far it has come, whether it may write here and how the turn stands; the body is folded away.
function ProjectMessageCard({ item }: { item: Extract<Item, { kind: 'project_message' }> }) {
  const { t } = useI18n();
  const { meta } = item;
  const readOnly = meta.read_only || meta.origin !== 'owner';
  const originKey = ORIGIN_LABEL_KEYS[meta.origin];
  const statusKey = MESSAGE_STATUS_KEYS[item.state ?? ''];
  return (
    <div className="group ml-9 flex flex-col gap-1" data-kind="project-message">
      <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm wrap-anywhere">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge tone="running">{t('proj.msg.badge', { name: meta.from_project_name })}</Badge>
          <span className="text-xs text-muted-foreground">{t('proj.msg.toThisProject')}</span>
          {originKey ? <Badge tone="plain">{t(originKey)}</Badge> : null}
          {typeof meta.hop === 'number' && typeof meta.max_hops === 'number'
            ? <Badge tone="plain">{t('proj.msg.hop', { hop: meta.hop, maxHops: meta.max_hops })}</Badge>
            : null}
          {readOnly ? <Badge tone="waiting">{t('proj.msg.readOnly')}</Badge> : null}
          {statusKey ? (
            <Badge tone={item.state === 'processed' ? 'success' : item.state === 'processing' ? 'running' : 'waiting'}>
              {t(statusKey)}
            </Badge>
          ) : null}
          {meta.verified_decision_id ? <Badge tone="success">{t('proj.msg.verifiedDecision', { id: meta.verified_decision_id })}</Badge> : null}
          <Link to={projectPath(meta.from_project_id)} className="text-xs text-link hover:underline">{t('proj.msg.openProject')}</Link>
        </div>
        {(meta.summary ?? '').trim() ? <p className="mt-1 text-muted-foreground">{meta.summary}</p> : null}
        <details className="mt-1">
          <summary className="inline-flex min-h-6 cursor-pointer list-none items-center text-xs text-faint underline decoration-border-strong underline-offset-3 hover:text-foreground [&::-webkit-details-marker]:hidden">{t('proj.msg.reveal')}</summary>
          <pre className={cn(PRE, 'mt-1')}>{item.body}</pre>
        </details>
      </div>
      <div className="flex items-center gap-2">
        {item.messageId ? <RouterTrajectory messageId={item.messageId} /> : null}
        <Stamp at={item.at} />
      </div>
    </div>
  );
}

// How a cross-project message ended, as the receipt says it (shared/triggers.ts
// ProjectMessageReplyStatus): the service's three outcomes, in the owner's words.
const REPLY_STATUS_KEYS: Readonly<Record<string, string>> = {
  processed: 'proj.msgReply.statusProcessed',
  rejected: 'proj.msgReply.statusRejected',
  unverified: 'proj.msgReply.statusUnverified',
};

// The receipt of a cross-project message this project sent, back in its own inbox: compact,
// because the owner is reading their own project's conversation; how it ended and where the whole
// answer is are the two things it must say at a glance. It is read here, in the project that sent
// the message, so its direction is always back to that source — `from_project_name` is the
// project that answered.
function ProjectMessageReplyCard({ item }: { item: Extract<Item, { kind: 'project_message_reply' }> }) {
  const { t } = useI18n();
  const { meta } = item;
  const status = meta.status === 'processed' || meta.status === 'rejected' ? meta.status : 'unverified';
  const statusKey = REPLY_STATUS_KEYS[status]!;
  const tone = status === 'processed' ? 'success' : status === 'rejected' ? 'failed' : 'waiting';
  return (
    <div className="group ml-9 flex flex-col gap-1" data-kind="project-message-reply">
      <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm wrap-anywhere">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium">{t('proj.msgReply.title', { name: meta.from_project_name })}</span>
          <span className="text-xs text-muted-foreground">{t('proj.msgReply.toSource')}</span>
          <Badge tone={tone}>{t(statusKey)}</Badge>
          <Link to={projectPath(meta.from_project_id)} className="text-xs text-link hover:underline">{t('proj.msg.openProject')}</Link>
        </div>
        {status !== 'processed' && meta.reason ? <p className="mt-1 text-waiting-foreground">{t('proj.msgReply.reason', { reason: meta.reason })}</p> : null}
        {meta.truncated ? <p className="mt-1 text-waiting-foreground">{t('proj.msgReply.truncated')}</p> : null}
        <details className="mt-1">
          <summary className="inline-flex min-h-6 cursor-pointer list-none items-center text-xs text-faint underline decoration-border-strong underline-offset-3 hover:text-foreground [&::-webkit-details-marker]:hidden">{t('proj.msgReply.reveal')}</summary>
          <pre className={cn(PRE, 'mt-1')}>{item.body}</pre>
        </details>
      </div>
      <Stamp at={item.at} />
    </div>
  );
}

export function ItemView({ item, empty, projectId, onSelectTask, liveTasks, onQuote, onRetry, retryingMessageId }: {
  item: Item;
  empty?: ReactNode;
  projectId?: string;
  onSelectTask?: (taskId: string) => void;
  liveTasks?: ReadonlyMap<string, Task>;
  onQuote?: (quote: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }) => void;
  onRetry?: (messageId: string) => void;
  retryingMessageId?: string | null;
}) {
  const { t } = useI18n();
  switch (item.kind) {
    case 'date':
      return <DateLine text={item.text} />;
    case 'mine':
      return (
        <div className="group flex flex-col items-end gap-0.5">
          {item.references?.length ? <MineReferences references={item.references} /> : null}
          {item.attachments?.length || item.expiredAttachmentIds?.length ? (
            <div className="flex max-w-[82%] flex-col items-end gap-1.5">
              <MineAttachments attachments={item.attachments ?? []} expiredIds={item.expiredAttachmentIds} projectId={projectId} />
              {item.text ? (
                <div
                  data-quotable
                  data-quote-source={t('project.ownerSpeaker')}
                  data-quote-source-key="owner"
                  className="rounded-2xl rounded-br-md bg-bubble px-3.5 py-2 wrap-anywhere whitespace-pre-wrap"
                >
                  <QuotedMessageBody text={item.text} />
                </div>
              ) : null}
            </div>
          ) : (
            <div
              data-quotable
              data-quote-source={t('project.ownerSpeaker')}
              data-quote-source-key="owner"
              className="max-w-[82%] rounded-2xl rounded-br-md bg-bubble px-3.5 py-2 wrap-anywhere whitespace-pre-wrap"
            >
              <QuotedMessageBody text={item.text} />
            </div>
          )}
          <div className="flex items-center gap-2">
            {onQuote && item.text.trim() ? (
              <button
                type="button"
                aria-label={t('quote.quoteMessage')}
                title={t('quote.action')}
                onClick={() => onQuote({ source: t('project.ownerSpeaker'), sourceKey: 'owner', excerpt: item.text })}
                className="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-1 text-2xs text-faint opacity-0 transition-opacity duration-100 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100"
              >
                <Quote className="size-3" aria-hidden="true" />
                {t('quote.action')}
              </button>
            ) : null}
            <Stamp at={item.at} />
            {item.messageId ? <RouterTrajectory messageId={item.messageId} /> : null}
          </div>
        </div>
      );
    case 'note':
      return (
        <div className="group flex items-start gap-2 pl-0.5 text-xs text-muted-foreground wrap-anywhere">
          <Zap className="mt-[3px] size-3 flex-none text-faint" aria-hidden="true" />
          <span className="min-w-0">{item.text}</span>
          {item.messageId ? <RouterTrajectory messageId={item.messageId} /> : null}
          <Stamp at={item.at} className="flex-none" />
        </div>
      );
    case 'reply':
      return (
        <div id={`reply-${item.id}`} className="group flex gap-3">
          <Speaker />
          <div className="min-w-0 flex-1">
            <div className="flex min-h-7 items-center gap-1 text-xs font-medium text-muted-foreground">
              <span>{t('project.routerSpeaker')}</span>
              <Stamp at={item.at} className="font-normal" />
            </div>
            <div data-quotable data-quote-source={t('project.routerSpeaker')} data-quote-source-key="router">
              <Markdown text={item.text} projectId={projectId} files={item.attachments} />
            </div>
            {item.attachments?.length || item.expiredAttachmentIds?.length ? (
              <ReplyAttachments attachments={item.attachments ?? []} expiredIds={item.expiredAttachmentIds} text={item.text} projectId={projectId} />
            ) : null}
            {item.incomplete ? <p className="mt-1 text-sm text-muted-foreground">{t('proj.conv.replyIncomplete')}</p> : null}
            {onQuote && item.text.trim() ? (
              <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity duration-100 group-hover:opacity-100 focus-within:opacity-100">
                <button
                  type="button"
                  aria-label={t('quote.quoteMessage')}
                  title={t('quote.action')}
                  onClick={() => onQuote({ source: t('project.routerSpeaker'), sourceKey: 'router', excerpt: item.text })}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-2xs font-normal text-faint hover:bg-hover hover:text-foreground"
                >
                  <Quote className="size-3" aria-hidden="true" />
                  {t('quote.action')}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      );
    case 'unverified': {
      // Only a turn that committed nothing but the reply can be replayed: a blind retry of
      // side effects is forbidden, and an unread change list cannot say either way.
      const retry = onRetry !== undefined && item.changes !== null && item.changes.length === 0 ? onRetry : undefined;
      const retrying = retryingMessageId === item.messageId;
      return (
        <Callout
          tone="plain"
          title={t('proj.conv.unverifiedTitle')}
          className="group"
          action={(
            <div className="flex items-center gap-2">
              {retry ? (
                <Button
                  size="sm"
                  disabled={retrying}
                  data-testid={`unverified-retry:${item.messageId}`}
                  onClick={() => retry?.(item.messageId)}
                >
                  {retrying ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  {t(retrying ? 'proj.conv.retrying' : 'proj.conv.retryAction')}
                </Button>
              ) : null}
              <Stamp at={item.at} />
            </div>
          )}
        >
          {item.changes === null ? (
            <p className="mt-1 text-muted-foreground">{t('proj.conv.unverifiedUnread')}</p>
          ) : item.changes.length ? (
            <ul className="mt-1 list-disc pl-[18px] text-muted-foreground">
              {item.changes.map((change, index) => <li key={index}><Time at={change.at} />{` ${ACTION_TEXT[change.action] ?? change.action}`}</li>)}
            </ul>
          ) : <p className="mt-1 text-muted-foreground">{t('proj.conv.unverifiedNone')}</p>}
        </Callout>
      );
    }
    case 'capsules':
      return (
        <Rows className="ml-9">
          {item.tasks.map((task) => {
            const live = liveTasks?.get(task.id);
            const state = live?.state ?? task.state;
            const dotState = live?.summary?.dot ?? state;
            const title = live?.title || task.title;
            const line = live ? taskLine(live) : '';
            const resumable = live?.state === 'done' && isTaskResumable(live);
            const toneBorder = dotState === 'held' || dotState === 'failed'
              ? 'border-l-failed'
              : dotState === 'waiting_person' || dotState === 'ready'
                ? 'border-l-waiting'
                : dotState === 'running' || dotState === 'stopping'
                  ? 'border-l-running'
                  : dotState === 'done'
                    ? 'border-l-success'
                    : 'border-l-border-strong';
            const cardClassName = cn(
              'group/card flex w-full flex-col gap-0.5 border-l-2 px-3 py-2 text-left text-sm no-underline transition-colors duration-100 hover:bg-muted focus-visible:-outline-offset-2',
              toneBorder,
            );
            const content = (
              <>
                <span className="flex min-h-6 w-full items-center gap-2.5">
                  <StatusDot state={dotState} />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
                  <StateBadge state={state} />
                  {resumable ? (
                    <span className="inline-flex flex-none items-center rounded-full border border-brand-border bg-brand-soft px-1.5 py-px text-2xs leading-4 font-medium text-brand-foreground">
                      {t('project.resumable')}
                    </span>
                  ) : null}
                  <Chevron className="transition-transform duration-100 group-hover/card:translate-x-0.5" />
                </span>
                {live?.assignment ? (
                  <TaskIdentityStrip
                    assignment={live.assignment}
                    compact
                    showLiveLabel
                    className="pl-[26px]"
                  />
                ) : null}
                {line ? (
                  <span className="block truncate pl-[26px] text-xs text-muted-foreground" title={line}>
                    {line}
                  </span>
                ) : null}
              </>
            );
            if (onSelectTask) {
              return (
                <button
                  key={task.id}
                  type="button"
                  onClick={() => onSelectTask(task.id)}
                  className={cn(cardClassName, 'cursor-pointer')}
                >
                  {content}
                </button>
              );
            }
            return (
              <Link key={task.id} to={taskPath(task.id)} className={cardClassName}>
                {content}
              </Link>
            );
          })}
        </Rows>
      );
    case 'card':
      return (
        <div className="group ml-9">
          <ApprovalCard card={item.card} />
          <Stamp at={item.at} />
        </div>
      );
    case 'project_message':
      return <ProjectMessageCard item={item} />;
    case 'project_message_reply':
      return <ProjectMessageReplyCard item={item} />;
    case 'empty':
      return <>{empty}</>;
  }
}
