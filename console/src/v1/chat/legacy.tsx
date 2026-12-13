import { useInfiniteQuery } from '@tanstack/react-query';
import { Menu } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { api } from '@/lib/api';
import { buildTurnChangesMap, conversationItems } from '@/lib/conversation';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import type { Message, Task, TurnChanges } from '@/lib/types';
import { V1Button } from '../primitives.tsx';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { CurrentChatLink } from './current-chat-link.tsx';
import { V1MessageItem } from './message-item.tsx';

const EMPTY_TASKS = new Map<string, Task>();
interface HistoryPage { messages: Message[]; changes?: Record<string, TurnChanges>; has_more?: boolean }

export default function LegacyConversation() {
  const [params] = useSearchParams();
  const project = params.get('project');
  const { t } = useI18n();
  const { openDrawer } = useV1MobileNav();
  const read = useInfiniteQuery({
    queryKey: [PAGE, 'legacy-messages', project],
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams({ legacy: '1', limit: '200' });
      if (project) query.set('project', project);
      if (pageParam) query.set('before', pageParam);
      return api<HistoryPage>('/api/messages?' + query, { signal });
    },
    getNextPageParam: page => page.has_more ? page.messages[0]?.id : undefined,
  });
  const pages = (read.data?.pages ?? []).slice().reverse();
  const messages = pages.flatMap(page => page.messages);
  const owners = new Map(messages.map(message => [message.id, message.project_id]));

  const items = conversationItems({ messages, changes: buildTurnChangesMap(messages, Object.assign({}, ...pages.map(page => page.changes))), approvals: [], sending: null });
  return <>
    <header className="flex min-h-12 shrink-0 items-center gap-1 sm:gap-3 border-b border-[var(--border-subtle)] px-4">
      <V1Button size="icon" className="size-10 shell:hidden" aria-label={t('v1.shell.openNav')} onClick={openDrawer}><Menu aria-hidden="true" /></V1Button>
      <MobileQuotaButton />
      <h1 className="min-w-0 flex-1 text-sm leading-tight font-semibold">{t(project ? 'w3a.chat.legacySegment' : 'project.legacyRecord')}</h1>
      {project && <div className="ml-auto"><CurrentChatLink to={`/agents/${encodeURIComponent(project)}/chat`} /></div>}
    </header>
    <section className="min-h-0 flex-1 overflow-auto px-4 py-5">
      <div className="grid min-w-0 max-w-[60rem] gap-4">
        {!project && <p className="text-xs text-[var(--fg-secondary)]">{t('w3a.chat.legacySegment')}</p>}
        {read.isPending && <p role="status">{t('common.loading')}</p>}
        {read.error && <p role="alert">{read.error.message}</p>}
        {read.hasNextPage && <V1Button disabled={read.isFetchingNextPage} onClick={() => void read.fetchNextPage()}>{t('proj.legacy.loadEarlier')}</V1Button>}
        {items.map(item => <V1MessageItem key={item.key} item={item} agentId={project ?? owners.get(item.key.slice(item.key.indexOf(':') + 1)) ?? ''} liveTasks={EMPTY_TASKS} speakerName={t('v1.chat.speakerAgent')} />)}
      </div>
    </section>
  </>;
}
