import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ConfigProposalCard } from '@/components/config-proposal-card';
import { SecureActionCard } from '@/components/secure-action-card';
import { api, post } from '@/lib/api';
import { actionCardsQuery, configProposalsQuery } from '@/lib/queries';
import type { ConfigProposalsPage } from '@/lib/types';

export function ConversationConfigCards({project, lead, segment, writable, firstSegment}: {
  project: string; lead: string | null; segment: string | null; writable: boolean; firstSegment: boolean;
}) {
  const client = useQueryClient();
  const proposals = useQuery({
    queryKey:[...configProposalsQuery.queryKey, project],
    queryFn: ({signal}) => api<ConfigProposalsPage>('/api/config-proposals?project_id=' + encodeURIComponent(project), {signal}),
  });
  const cards = useQuery(actionCardsQuery(project, segment));
  const decision = useMutation({
    mutationFn: ({id, verb}: {id:string; verb:'approve'|'reject'|'revert'}) => post('/api/config-proposals/' + encodeURIComponent(id) + '/' + verb),
    onSettled: () => client.invalidateQueries({queryKey: configProposalsQuery.queryKey}),
  });
  const matches = (item: {project_id: string|null; lead_id?: string|null; segment_id?: string|null}) =>
    item.project_id === project && (item.lead_id ?? null) === lead && ((item.segment_id ?? null) === segment || (!item.segment_id && firstSegment));
  return <>
    {proposals.data?.proposals?.filter(matches).map(proposal => {
      const run = (verb:'approve'|'reject'|'revert') => decision.mutate({id:proposal.id, verb});
      return <ConfigProposalCard key={proposal.id} proposal={proposal} historical={!writable}
        error={decision.variables?.id === proposal.id ? decision.error?.message : undefined}
        busy={decision.isPending} onApprove={writable ? () => run('approve') : undefined}
        onReject={writable ? () => run('reject') : undefined} onRevert={writable ? () => run('revert') : undefined}/>;
    })}
    {cards.data?.cards?.filter(matches).map(card => <SecureActionCard key={card.id} card={card} readOnly={!writable}/>)}
  </>;
}
