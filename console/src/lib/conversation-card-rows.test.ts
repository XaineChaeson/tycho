// Old global receipts, a different lead's decision or a closed topic must never trail today's messages.
// A completion belongs at its decision time, except while the owner is copying a newly minted secret.
import { expect, test } from 'vitest';
import { conversationItems } from '@/lib/conversation';
import type { ConfigProposalRecord, Message, Segment } from '@/lib/types';
import type { ActionCardRecord } from '@shared/config-parity';
import { conversationCardRows } from './conversation-card-rows';

const at = (day: number, hour = 10) => new Date(Date.UTC(2026, 11, day, hour)).toISOString();
const topic: Segment = {id:'today', seq:1, state:'current', created_at:at(8), closed_at:null};
const proposal = (id:string, extra:Partial<ConfigProposalRecord> = {}) => ({
  id, project_id:'project', segment_id:'today', status:'applied', created_at:at(8), decided_at:at(8,12), ...extra,
}) as ConfigProposalRecord;
const action = (id:string, extra:Partial<ActionCardRecord> = {}) => ({
  id, project_id:'project', segment_id:'today', status:'completed', created_at:at(8), completed_at:at(8,13), ...extra,
}) as ActionCardRecord;
const message = (id:string, hour:number):Message => ({id, external_id:id, direction:'in', state:'processed', channel:'console', text:id, created_at:at(8,hour)});

test('only scoped settlements in the time window enter the transcript, with open work last', () => {
  const cards = conversationCardRows('project', null, topic, at(8), [
    proposal('global-old',{scope:'global', segment_id:null, decided_at:at(3)}),
    proposal('wrong-project',{project_id:'elsewhere'}), proposal('wrong-lead',{lead_id:'ops'}),
    proposal('wrong-topic',{segment_id:'earlier'}), proposal('active',{status:'pending'}),
    proposal('direct',{status:'direct_applied',decided_at:null,created_at:at(8,11)}),
    proposal('undo',{status:'reverted',reverted_at:at(8,15)}),
  ], [action('rotated'), action('open',{status:'in_progress'})]);
  const items = conversationItems({messages:[message('first',10),message('next',14)],changes:new Map(),approvals:[],sending:'draft',cards});
  expect(items.filter(item => item.kind !== 'date').map(item => item.key)).toEqual([
    'in:first','proposal:direct','action:rotated','in:next','proposal:undo','sending','proposal:active','action:open',
  ]);
});

test('an undated legacy association cannot cross topics or predate the visible conversation', () => {
  const old = proposal('old',{segment_id:null,created_at:at(7),decided_at:at(7)});
  const recent = proposal('recent',{segment_id:null});
  expect(conversationCardRows('project',null,{...topic,created_at:at(1)},at(8),[old,recent],[]).map(r=>r.key)).toEqual(['proposal:recent']);
  expect(conversationCardRows('project',null,{...topic,seq:2},at(8),[recent],[])).toEqual([]);
  expect(conversationCardRows('project',null,{...topic,closed_at:at(8,11)},at(8),[recent],[])).toEqual([]);
});

test('an outstanding reveal survives a refreshed list and releasing it restores the exact receipt time', () => {
  const card = action('key');
  const reveals = new Map([[card.id,{card}]]);
  const pending = proposal('pending',{status:'pending'});
  const pinned = conversationCardRows('project',null,topic,at(8),[pending],[],reveals);
  expect(pinned.map(({key,at})=>[key,at])).toEqual([['proposal:pending',undefined],['action:key',undefined]]);
  const completed = conversationCardRows('project',null,topic,at(8),[pending],[card]);
  expect(completed.find(item=>item.key==='action:key')?.at).toBe(card.completed_at);
});

test('expired security cards use expiry time and cancelled cards use the owner decision time', () => {
  const cards = conversationCardRows('project',null,topic,at(8),[],[
    action('timed-out',{status:'expired',completed_at:null,expires_at:at(8,14)}),
    action('cancelled',{status:'cancelled',completed_at:at(8,11)}),
  ]);
  expect(cards.map(({at})=>at)).toEqual([at(8,14),at(8,11)]);
});
