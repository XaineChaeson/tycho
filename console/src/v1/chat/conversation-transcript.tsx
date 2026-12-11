import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ActionCardRecord } from '@shared/config-parity';
import { ConfigProposalCard } from '@/components/config-proposal-card';
import { OneTimeSecretReveal, SecureActionCard } from '@/components/secure-action-card';
import { api, post } from '@/lib/api';
import { conversationItems, type Item } from '@/lib/conversation';
import { conversationCardRows } from '@/lib/conversation-card-rows';
import { actionCardsQuery, configProposalsQuery } from '@/lib/queries';
import type { ConfigProposalRecord, ConfigProposalsPage, Message, Segment } from '@/lib/types';

type Reveal = {card: ActionCardRecord; secret: string};

export function ConversationTranscript({project, lead, segment, writable, conversation, messages, children}: {
  project: string; lead: string | null; segment?: Segment; writable: boolean;
  conversation: Parameters<typeof conversationItems>[0] & {messages: Message[]};
  messages: ReadonlyMap<string, Message>; children: (group: Item[]) => ReactNode;
}) {
  const client = useQueryClient();
  const proposals = useQuery({
    queryKey:[...configProposalsQuery.queryKey, project],
    queryFn: ({signal}) => api<ConfigProposalsPage>('/api/config-proposals?project_id=' + encodeURIComponent(project), {signal}),
  });
  const actions = useQuery(actionCardsQuery(project, segment?.seq === 1 ? null : segment?.id));
  const decision = useMutation({
    mutationFn: ({id, verb}: {id:string; verb:'approve'|'reject'|'revert'}) => post<{proposal: ConfigProposalRecord}>('/api/config-proposals/' + encodeURIComponent(id) + '/' + verb),
    onSuccess: ({proposal}) => client.setQueryData<ConfigProposalsPage>([...configProposalsQuery.queryKey, project], page =>
      page && {...page, proposals:page.proposals.map(row => row.id === proposal.id ? proposal : row)}),
    onSettled: () => client.invalidateQueries({queryKey: configProposalsQuery.queryKey}),
  });
  const [reveals, setReveals] = useState(() => new Map<string, Reveal>());
  useEffect(() => {
    const clear = () => setReveals(new Map());
    window.addEventListener('pagehide', clear);
    return () => window.removeEventListener('pagehide', clear);
  }, []);
  const groups = useMemo(() => {
    const oldest = conversation.messages.reduce<string | undefined>((first, row) =>
      row.created_at && (!first || row.created_at < first) ? row.created_at : first, undefined);
    const cards = conversationCardRows(project, lead, segment, oldest, proposals.data?.proposals ?? [], actions.data?.cards ?? [], reveals);
    const result: Item[][] = [];
    for (const item of conversationItems({...conversation, cards: writable ? cards : cards.filter(card => card.at)})) {
      const previous = result.at(-1)?.[0];
      if (item.kind === 'note' && item.messageId && messages.get(item.messageId)?.channel === 'internal'
        && previous?.kind === 'note' && previous.messageId && messages.get(previous.messageId)?.channel === 'internal') result.at(-1)!.push(item);
      else result.push([item]);
    }
    return result;
  }, [conversation, messages, project, lead, segment, proposals.data, actions.data, reveals, writable]);

  return groups.map(group => {
    const item = group[0]!;
    if (item.kind === 'proposal') {
      const {proposal} = item;
      const run = (verb:'approve'|'reject'|'revert') => decision.mutate({id:proposal.id, verb});
      return <ConfigProposalCard key={item.key} proposal={proposal} historical={!writable} compact
        error={decision.variables?.id === proposal.id ? decision.error?.message : undefined}
        busy={decision.isPending} onApprove={writable ? () => run('approve') : undefined}
        onReject={writable ? () => run('reject') : undefined} onRevert={writable ? () => run('revert') : undefined}/>;
    }
    if (item.kind === 'action') {
      const {action} = item;
      const reveal = reveals.get(action.id);
      return <SecureActionCard key={item.key} card={action} readOnly={!writable}
        onReveal={(secret, card) => setReveals(previous => new Map(previous).set(card.id, {secret, card}))}
        reveal={reveal && <OneTimeSecretReveal secret={reveal.secret} onClose={() => setReveals(previous => {
          const next = new Map(previous);
          next.delete(action.id);
          return next;
        })}/>}/>;
    }
    return children(group);
  });
}
