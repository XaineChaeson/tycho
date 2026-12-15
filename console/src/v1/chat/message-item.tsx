import { NodeWaitOptions } from '../work/node-wait-options';
import { nodeWaitTargets, outputWait } from '../work/task-wait';
import { useWorkCopy } from '../work/work-copy';
import { RouterReceipt } from './router-receipt';
import { useFileDeskUrl } from '@/hooks/use-file-desk-url';
import { attachmentReferenceId } from '@/lib/file-reference';
import { imageThumbnail } from '@/lib/file-reference';
// Editorial Message Renderer for Console v1 Agent Chat (`#/v1/agents/:id/chat`).
// Craft contract:
// - Agent replies flow directly on `--surface-primary` canvas (zero heavy outer frame).
// - Owner messages sit in a clean right-aligned `--surface-muted` light block.
// - Interactive artifacts render embedded preview cards with inline toggle + one-click
//   navigation to `#/v1/agents/:id/files?file=...`.
// - Task capsules show structured receipt cards with live state, executor/machine metadata,
//   and receipt summary.
// - Cross-agent / external messages display an explicit `外部 · 只读` badge, fold the raw body
//   in `<details>`, use pure `智能体` vocabulary, and link to `#/v1/agents/:fromId/chat`.
import {
  AppWindow,
  ArrowUpRight,
  BookOpen,
  Cpu,
  Download,
  ExternalLink,
  Layers,
  ListTodo,
  Loader2,
  Quote,
  Sparkles,
  Waypoints,
  Zap,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { composerReferenceDisplayName, composerReferenceKey, type ComposerReference } from '@shared/composer-references.ts';
import { ACTION_TEXT, taskStateLabel } from '@shared/labels.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { ApprovalCard } from '@/components/approval-card';
import { ArtifactFrame, FilePlaceholder } from '@/components/artifact-preview';
import { Details, Time } from '@/components/bits';
import { Markdown } from '@/components/markdown';
import { formatFileSize } from '@/lib/file-size';
import { stripMarkdownToPreview } from '@/lib/markdown-preview';
import { QuotedMessageBody } from '@/components/quote-tray';
import { RouterTrajectory } from '@/components/router-trajectory';
import { projectFileRawUrl } from '@/lib/api';
import type { Item } from '@/lib/conversation';
import { useI18n } from '@/lib/i18n';
import type { QuoteSourceKey } from '@/lib/quotes';
import type { ProjectFileSummary, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { AttachmentPreviewGroup, useAttachmentPreview } from '@/components/attachment-preview-group';
import { ChatAttachment } from './attachment.tsx';
import { isArtifactPreview } from '@/lib/file-preview';
import { wikiPagePath } from '@/lib/wiki-path';
import { humanizeDisplayPath, isBareUlid, V1Badge, V1Button, V1StatusGlyph } from '../primitives.tsx';
import { MessageOriginBadge } from '../desktop-device/origin-hint.tsx';

const MARKDOWN_FILE_LINK = /!?\[[^\]]*\]\(\s*([^\s)]+)\s*\)|<([^\s>]+)>/g;
const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;

function citedFileIds(text: string, projectId: string): Set<string> {
  const outsideCode = text.replace(FENCED_CODE_RE, ' ').replace(INLINE_CODE_RE, ' ');
  const ids = new Set<string>();
  for (const match of outsideCode.matchAll(MARKDOWN_FILE_LINK)) {
    const id = attachmentReferenceId(match[1] ?? match[2], projectId);
    if (id) ids.add(id);
  }
  return ids;
}

function v1ReferencePath(ref: ComposerReference, agentId: string): string | null {
  switch (ref.kind) {
    case 'skill':
      return ref.origin === 'directory' && ref.slug !== null
        ? `/skills?skill=${encodeURIComponent(ref.slug)}`
        : null;
    case 'knowledge':
      return null;
    case 'wiki':
      return wikiPagePath(ref.vault_id, ref.page_id, ref.commit);
    case 'task':
      return `/agents/${encodeURIComponent(agentId)}/work?task=${encodeURIComponent(ref.id)}`;
    case 'machine':
      return `/compute?tab=machines&machine=${encodeURIComponent(ref.id)}`;
    case 'pool':
      return `/compute?tab=pools&pool=${encodeURIComponent(ref.id)}`;
  }
}

function MessageStamp({ at }: { at?: string }) {
  if (!at) return null;
  return (
    <time
      dateTime={at}
      title={fullTime(at)}
      className="text-[11px] text-[var(--fg-faint)] tabular-nums opacity-0 transition-opacity duration-[75ms] group-hover/msg:opacity-100 [@media(hover:none)]:opacity-100 group-focus-within/msg:opacity-100"
    >
      {formatTime(at)}
    </time>
  );
}

function QuoteMessage({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" onClick={onClick}
      className="inline-flex min-h-hit-sm cursor-pointer items-center gap-1 self-start rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] text-[var(--fg-tertiary)] opacity-0 transition-opacity duration-[75ms] group-hover/msg:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] focus-visible:opacity-100 pointer-coarse:min-h-hit pointer-coarse:min-w-hit [@media(hover:none)]:opacity-100">
      <Quote className="size-3" aria-hidden="true" />
      {t('quote.action')}
    </button>
  );
}

function EmbeddedArtifactCard({
  agentId,
  file,
}: {
  agentId: string;
  file: ProjectFileSummary;
}) {
  const { t } = useI18n();
  const open = useAttachmentPreview(agentId, file.id);
  const [inlineOpen, setInlineOpen] = useState(file.kind === 'artifact');
  const fileDesk = useFileDeskUrl(agentId);
  const filesUrl = fileDesk({ file: file.id });
  const downloadUrl = projectFileRawUrl(agentId, file.id, true);

  return (
    <div
      data-slot="v1-chat-artifact-card"
      className="overflow-hidden rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <AppWindow className="size-3.5 flex-none text-[var(--fg-secondary)]" strokeWidth={1.65} aria-hidden="true" />
          <span className="min-w-0 truncate font-medium text-[var(--fg-primary)]" title={file.name}>
            {file.name}
          </span>
          <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
            {formatFileSize(file.size)}
          </span>
        </div>
        <div className="flex flex-none items-center gap-1.5">
          {file.previewable ? (
            <V1Button size="xs" variant="ghost" onClick={() => setInlineOpen((prev) => !prev)}>
              {inlineOpen ? t('v1.chat.artifactInlineHide') : t('v1.chat.artifactInlineToggle')}
            </V1Button>
          ) : null}
          <Link
            to={filesUrl}
            className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-[11px] font-medium text-[var(--fg-primary)] no-underline transition-colors duration-[75ms] hover:bg-[var(--bg-hover)]"
          >
            <span>{t('v1.chat.artifactOpenFiles')}</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </Link>
          <a
            href={downloadUrl}
            download={file.name}
            aria-label={t('v1.files.actionDownload')}
            className="inline-flex size-6 items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] no-underline hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <Download className="size-3" aria-hidden="true" />
          </a>
        </div>
      </div>

      {inlineOpen && file.previewable ? (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-primary)]">
          <ArtifactFrame
            projectId={agentId}
            fileId={file.id}
            onPreview={open}
            title={file.name}
            mime={file.mime}
            mode="inline"
          />
        </div>
      ) : null}
    </div>
  );
}

function ReplyAttachmentsBlock({
  agentId,
  attachments,
  expiredIds,
  cited,
}: {
  agentId: string;
  attachments: readonly ProjectFileSummary[];
  expiredIds?: readonly string[];
  cited: ReadonlySet<string>;
}) {
  const remaining = attachments.filter((file) => !cited.has(file.id));
  const expired = expiredIds?.filter((id) => !cited.has(id)) ?? [];
  if (remaining.length === 0 && expired.length === 0) return null;

  const available = remaining.filter((f) => !f.unavailable);
  const artifacts = available.filter(isArtifactPreview);
  const images = available.filter((f) => imageThumbnail(f) && !isArtifactPreview(f));
  const others = available.filter((f) => !imageThumbnail(f) && !isArtifactPreview(f));

  return (
    <div className="mt-3 flex flex-col gap-2">
      {expired.map((id) => <FilePlaceholder key={id} />)}
      {remaining.filter((f) => f.unavailable).map((f) => <FilePlaceholder key={f.id} name={f.name} />)}
      {artifacts.map((file) => (
        <EmbeddedArtifactCard key={file.id} agentId={agentId} file={file} />
      ))}
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {images.map((file) => (
            <ChatAttachment key={file.id} projectId={agentId} file={file}
              imageClass="h-28 max-w-[220px] rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] object-contain"
            />
          ))}
        </div>
      ) : null}
      {others.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {others.map((file) => (
            <ChatAttachment key={file.id} projectId={agentId} file={file} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

const REFERENCE_KIND_KEYS: Record<ComposerReference['kind'], string> = {
  skill: 'proj.composer.kindSkill',
  knowledge: 'proj.composer.kindKnowledge',
  wiki: 'proj.composer.kindWiki',
  task: 'proj.composer.kindTask',
  machine: 'proj.composer.kindMachine',
  pool: 'proj.composer.kindPool',
};

export interface V1MessageItemProps {
  item: Item;
  agentId: string;
  speakerName: string;
  liveTasks: ReadonlyMap<string, Task>;
  onSelectTask?: (taskId: string) => void;
  onQuote?: (quote: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }) => void;
  onRetry?: (messageId: string) => void;
  retryingMessageId?: string | null;
  processingTurn?: string;
  empty?: ReactNode;
}

export function V1MessageItem({
  item,
  agentId,
  speakerName,
  liveTasks,
  onSelectTask,
  onQuote,
  onRetry,
  retryingMessageId,
  processingTurn,
  empty,
}: V1MessageItemProps) {
  const { locale, t } = useI18n();
  const copy = useWorkCopy();

  switch (item.kind) {
    case 'empty':
      return <>{empty}</>;

    case 'date':
      return (
        <div role="separator" className="flex items-center gap-3 py-1 text-[11px] text-[var(--fg-faint)]">
          <span aria-hidden="true" className="h-px flex-1 bg-[var(--border-subtle)]" />
          <span className="tabular-nums">{item.text}</span>
          <span aria-hidden="true" className="h-px flex-1 bg-[var(--border-subtle)]" />
        </div>
      );

    case 'mine':
      return (
        <div data-slot="v1-msg-owner" className="group/msg flex flex-col items-end gap-1.5">
          {item.references && item.references.length > 0 ? (
            <div className="flex max-w-[82%] flex-wrap justify-end gap-1">
              {item.references.map((ref) => {
                const Icon = ref.kind === 'skill' ? Sparkles
                  : ref.kind === 'knowledge' ? BookOpen
                    : ref.kind === 'wiki' ? Waypoints
                      : ref.kind === 'task' ? ListTodo
                        : ref.kind === 'pool' ? Layers
                          : Cpu;
                const dest = v1ReferencePath(ref, agentId);
                const chipClass = 'inline-flex max-w-[220px] items-center gap-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--fg-secondary)] no-underline';
                const inner = (
                  <>
                    <Icon className="size-3 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                    <span className="min-w-0 truncate font-medium text-[var(--fg-primary)]">
                      {composerReferenceDisplayName(ref)}
                    </span>
                    <span className="flex-none text-[10px] text-[var(--fg-faint)]">
                      {t(REFERENCE_KIND_KEYS[ref.kind])}
                    </span>
                  </>
                );
                return dest ? (
                  <Link key={composerReferenceKey(ref)} to={dest} className={cn(chipClass, 'hover:bg-[var(--bg-hover)]')}>
                    {inner}
                  </Link>
                ) : (
                  <span key={composerReferenceKey(ref)} className={chipClass}>{inner}</span>
                );
              })}
            </div>
          ) : null}

          {item.attachments?.length || item.expiredAttachmentIds?.length ? (
            <AttachmentPreviewGroup projectId={agentId} files={item.attachments}>
              <div className="flex max-w-[82%] flex-wrap justify-end gap-1.5">
                {item.expiredAttachmentIds?.map((id) => <FilePlaceholder key={id} />)}
                {(item.attachments ?? []).map((file) => (
                  file.unavailable ? (
                    <FilePlaceholder key={file.id} name={file.name} />
                  ) : isArtifactPreview(file) ? (
                    <EmbeddedArtifactCard key={file.id} agentId={agentId} file={file} />
                  ) : imageThumbnail(file) ? (
                    <ChatAttachment key={file.id} projectId={agentId} file={file}
                      imageClass="h-16 max-w-[160px] rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] object-contain"
                    />
                  ) : (
                    <ChatAttachment key={file.id} projectId={agentId} file={file} />
                  )
                ))}
              </div>
            </AttachmentPreviewGroup>
          ) : null}

          {item.text ? (
            <div
              data-quotable
              data-message-id={item.messageId}
              data-quote-source={t('v1.chat.speakerOwner')}
              data-quote-source-key="owner"
              className="max-w-[82%] rounded-xl bg-[var(--surface-muted)] px-3.5 py-2.5 text-[14px] leading-[1.65] text-[var(--fg-primary)] wrap-anywhere whitespace-pre-wrap"
            >
              <QuotedMessageBody text={item.text} />
            </div>
          ) : null}

          {item.queued && <span role="status" className="text-xs text-[var(--fg-secondary)]">{t('router.choice.queued')}</span>}
          {item.receipt && <RouterReceipt receipt={item.receipt} />}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {onQuote && item.text.trim() ? (
              <QuoteMessage onClick={() => onQuote({ source: t('v1.chat.speakerOwner'), sourceKey: 'owner', excerpt: item.text })} />
            ) : null}
            <MessageStamp at={item.at} />
            <MessageOriginBadge origin={item.senderOrigin} />
          </div>
        </div>
      );

    case 'reply': {
      const quotable = !item.liveDraft && !item.incomplete && Boolean(item.text.trim());
      const cited = citedFileIds(item.text, agentId);
      return (
        <article
          id={`reply-${item.id}`}
          data-slot="v1-msg-agent"
          className="group/msg flex min-w-0 max-w-full flex-col gap-1.5 bg-transparent"
        >
          <div className="flex items-center gap-2 text-xs">
            <span className="font-semibold text-[var(--fg-primary)]">{speakerName}</span>
            <MessageStamp at={item.at} />
          </div>

          <AttachmentPreviewGroup projectId={agentId} files={item.attachments} cited={cited}>
            <div
              data-quotable={quotable ? '' : undefined}
              data-message-id={item.id}
              data-quote-source={speakerName}
              data-quote-source-key="router"
              className="min-w-0 max-w-full text-[14px] leading-[1.7] text-[var(--fg-primary)] wrap-anywhere [&_p]:max-w-[760px] [&_ul]:max-w-[760px] [&_ol]:max-w-[760px]"
            >
              <Markdown text={item.text} projectId={agentId} files={item.attachments} />
            </div>

            {item.attachments?.length || item.expiredAttachmentIds?.length ? (
              <ReplyAttachmentsBlock
                agentId={agentId}
                attachments={item.attachments ?? []}
                expiredIds={item.expiredAttachmentIds}
                cited={cited}
              />
            ) : null}

          </AttachmentPreviewGroup>
          {item.turnMessageId && item.turnMessageId !== processingTurn && (
            <RouterTrajectory
              messageId={item.turnMessageId}
              steps={item.steps}
              process={item.process}
              finalReplyText={quotable ? item.text : undefined}
            />
          )}
          {item.incomplete ? (
            <p role="status" className="text-xs text-[var(--fg-tertiary)]">{t('proj.conv.replyIncomplete')}</p>
          ) : null}

          {onQuote && quotable ? (
            <QuoteMessage onClick={() => onQuote({ source: speakerName, sourceKey: 'router', excerpt: item.text })} />
          ) : null}
        </article>
      );

    }

    case 'capsules':
      return (
        <div
          data-slot="v1-chat-receipt-cards"
          className="overflow-hidden rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] divide-y divide-[var(--border-subtle)]"
        >
          {item.tasks.map((cap) => {
            const live = liveTasks.get(cap.id);
            const state = live?.state ?? cap.state;
            const dotState = live?.summary?.dot ?? state;
            const title = live?.title || cap.title;
            const blocked = live && live.project_id === agentId && nodeWaitTargets(live).length > 0;
            const rawSummary = blocked ? null : live?.latest_run?.receipt?.summary;
            const summaryText = rawSummary ? stripMarkdownToPreview(rawSummary) : '';
            const executor = live?.assignment?.executor ?? live?.latest_run?.executor ?? null;
            const machine = live?.assignment?.machine_name ?? null;

            const inner = (
              <div className="flex w-full min-w-0 max-w-full flex-col gap-1 px-3 py-2.5 text-left">
                <div className="flex min-w-0 items-center gap-2">
                  <V1StatusGlyph state={dotState} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--fg-primary)]">
                    {humanizeDisplayPath(title)}
                  </span>
                  {executor && !blocked ? (
                    <span className="hidden font-mono text-[10.5px] text-[var(--fg-tertiary)] sm:inline">
                      {executor}{machine ? ` · ${machine}` : ''}
                    </span>
                  ) : null}
                  <V1Badge tone={blocked ? 'waiting' : state === 'running' ? 'running' : state === 'done' ? 'success' : state === 'held' || state === 'ready' || state === 'waiting_person' ? 'waiting' : 'neutral'}>
                    {blocked ? copy(outputWait(live) ? 'output.blocked' : 'version.blocked') : taskStateLabel(state, locale)}
                  </V1Badge>
                </div>
                {summaryText ? (
                  <p className="line-clamp-2 pl-6 text-xs text-[var(--fg-secondary)] wrap-anywhere">
                    {summaryText}
                  </p>
                ) : null}
              </div>
            );

            if (blocked) return <div key={cap.id}>
              {onSelectTask ? <button type="button" data-task-open={cap.id} className="block w-full cursor-pointer hover:bg-[var(--bg-hover)]"
                onClick={() => onSelectTask(cap.id)}>{inner}</button>
                : <Link to={`/agents/${encodeURIComponent(agentId)}/work?task=${encodeURIComponent(cap.id)}`}>{inner}</Link>}
              <div className="px-4 pb-2.5 sm:pl-9"><NodeWaitOptions task={live} /></div>
            </div>;
            if (onSelectTask) {
              return (
                <button
                  key={cap.id}
                  type="button"
                  data-task-open={cap.id}
                  onClick={() => onSelectTask(cap.id)}
                  className="block w-full cursor-pointer transition-colors duration-[75ms] hover:bg-[var(--bg-hover)]"
                >
                  {inner}
                </button>
              );
            }
            return (
              <Link
                key={cap.id}
                to={`/agents/${encodeURIComponent(agentId)}/work?task=${encodeURIComponent(cap.id)}`}
                className="block no-underline transition-colors duration-[75ms] hover:bg-[var(--bg-hover)]"
              >
                {inner}
              </Link>
            );
          })}
        </div>
      );

    case 'project_message': {
      const { meta } = item;
      const external = meta.origin === 'external';
      const sourceName = meta.from_project_name && !isBareUlid(meta.from_project_name) && meta.from_project_name !== meta.from_project_id
        ? meta.from_project_name
        : t('v1.chat.crossAgentUnknown');
      return (
        <div
          data-slot="v1-chat-cross-agent"
          data-origin={meta.origin}
          className="group/msg flex flex-col gap-1"
        >
          <div className="rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--fg-primary)]">
                {t('v1.chat.crossAgentFrom', { name: sourceName })}
              </span>
              {external ? (
                <V1Badge tone="waiting">{t('v1.chat.crossAgentExternalReadOnly')}</V1Badge>
              ) : meta.read_only ? (
                <V1Badge tone="waiting">{t('v1.chat.crossAgentReadOnly')}</V1Badge>
              ) : null}
              {item.state ? (
                <V1Badge tone={item.state === 'processed' ? 'success' : item.state === 'processing' ? 'running' : 'waiting'}>
                  {item.state === 'processed'
                    ? t('proj.msg.statusProcessed')
                    : item.state === 'processing'
                      ? t('proj.msg.statusProcessing')
                      : item.state === 'unverified'
                        ? t('proj.msg.statusUnverified')
                        : taskStateLabel(item.state, locale)}
                </V1Badge>
              ) : null}
              <Link
                to={`/agents/${encodeURIComponent(meta.from_project_id)}/chat`}
                className="ml-auto inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
              >
                <span>{t('v1.chat.crossAgentOpen')}</span>
                <ExternalLink className="size-3" aria-hidden="true" />
              </Link>
            </div>
            {(meta.summary ?? '').trim() ? (
              <p className="mt-1.5 text-xs text-[var(--fg-secondary)]">
                {stripMarkdownToPreview(meta.summary ?? '')}
              </p>
            ) : null}
            <Details
              id={`cross-agent-body:${item.key}`}
              className="mt-2"
              summaryClassName="min-h-6 text-[11px] font-medium text-[var(--fg-tertiary)] hover:text-[var(--fg-primary)]"
              title={(open) => <span>{t(open ? 'v1.chat.crossAgentCollapse' : 'v1.chat.crossAgentReveal')}</span>}
            >
              <div className="mt-1.5 max-h-72 overflow-auto rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-2 text-xs text-[var(--fg-primary)]">
                <Markdown text={item.body} projectId={agentId} />
              </div>
            </Details>
          </div>
          <div className="flex items-center gap-2">
            <MessageStamp at={item.at} />
          </div>
        </div>
      );
    }

    case 'project_message_reply': {
      const { meta } = item;
      const sourceName = meta.from_project_name && !isBareUlid(meta.from_project_name) && meta.from_project_name !== meta.from_project_id
        ? meta.from_project_name
        : t('v1.chat.crossAgentUnknown');
      const status = meta.status === 'processed' || meta.status === 'rejected' ? meta.status : 'unverified';
      return (
        <div data-slot="v1-chat-cross-agent-reply" className="group/msg flex flex-col gap-1">
          <div className="rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--fg-primary)]">
                {t('v1.chat.crossAgentReplyFrom', { name: sourceName })}
              </span>
              <V1Badge tone={status === 'processed' ? 'success' : status === 'rejected' ? 'failed' : 'waiting'}>
                {t(status === 'processed' ? 'proj.msgReply.statusProcessed' : status === 'rejected' ? 'proj.msgReply.statusRejected' : 'proj.msgReply.statusUnverified')}
              </V1Badge>
              <Link
                to={`/agents/${encodeURIComponent(meta.from_project_id)}/chat`}
                className="ml-auto inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
              >
                <span>{t('v1.chat.crossAgentOpen')}</span>
                <ExternalLink className="size-3" aria-hidden="true" />
              </Link>
            </div>
            {status !== 'processed' && meta.reason ? (
              <p className="mt-1 text-xs text-[var(--state-waiting)]">{meta.reason}</p>
            ) : null}
            <Details
              id={`cross-agent-reply-body:${item.key}`}
              className="mt-2"
              summaryClassName="min-h-6 text-[11px] font-medium text-[var(--fg-tertiary)] hover:text-[var(--fg-primary)]"
              title={(open) => <span>{t(open ? 'v1.chat.crossAgentCollapse' : 'v1.chat.crossAgentReveal')}</span>}
            >
              <div className="mt-1.5 max-h-72 overflow-auto rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-2 text-xs text-[var(--fg-primary)]">
                <Markdown text={item.body} projectId={agentId} />
              </div>
            </Details>
          </div>
          <MessageStamp at={item.at} />
        </div>
      );
    }

    case 'card':
      return (
        <div className="group/msg">
          <ApprovalCard card={item.card} />
        </div>
      );

    case 'unverified': {
      const canRetry = onRetry !== undefined && item.changes !== null && item.changes.length === 0;
      const retrying = retryingMessageId === item.messageId;
      return (
        <div className="rounded-[var(--radius-v1-md)] border border-[var(--border-section)] bg-[var(--surface-subtle)] p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--fg-primary)]">{t('proj.conv.unverifiedTitle')}</span>
            {canRetry ? (
              <V1Button
                size="xs"
                variant="secondary"
                disabled={retrying}
                data-testid={`unverified-retry:${item.messageId}`}
                onClick={() => onRetry?.(item.messageId)}
              >
                {retrying ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : null}
                <span>{t(retrying ? 'proj.conv.retrying' : 'proj.conv.retryAction')}</span>
              </V1Button>
            ) : null}
          </div>
          <RouterTrajectory messageId={item.turnMessageId ?? item.messageId} steps={item.steps} process={item.process} />
          {item.changes === null ? (
            <p className="mt-1.5 text-[var(--fg-secondary)]">{t('proj.conv.unverifiedUnread')}</p>
          ) : item.changes.length > 0 ? (
            <ul className="mt-1.5 list-disc pl-4 text-[var(--fg-secondary)]">
              {item.changes.map((c, idx) => (
                <li key={idx}>
                  <Time at={c.at} /> {ACTION_TEXT[c.action] ?? c.action}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1.5 text-[var(--fg-secondary)]">{t('proj.conv.unverifiedNone')}</p>
          )}
        </div>
      );
    }

    case 'note':
      return (
        <div className="group/msg flex items-start gap-2 text-xs text-[var(--fg-tertiary)] wrap-anywhere">
          <Zap className="mt-0.5 size-3 flex-none text-[var(--fg-faint)]" aria-hidden="true" />
          <span className="min-w-0 flex-1">{item.text}</span>
          <MessageStamp at={item.at} />
        </div>
      );
  }
}
