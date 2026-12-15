// One instance per accepted turn. The caller has already checked thread and turn identity.
type Phase = 'commentary' | 'partial_answer' | 'final_answer';
type Part = { excluded?: boolean; phase?: Phase; delta: string; complete?: string; published: number };
type Wire = Record<string, any>;

export function codexReply(draft: (text: string) => void, progress: (text: string) => void) {
  const parts = new Map<string, Part>();
  let invalid = false;

  function part(id: unknown): Part | undefined {
    if (typeof id !== 'string' || !id.trim()) {
      invalid = true;
      return;
    }
    let value = parts.get(id);
    if (!value) {
      value = { delta: '', published: 0 };
      parts.set(id, value);
    }
    return value;
  }

  // Deltas carry no phase. Never let later items stream past an unresolved earlier one.
  function publish() {
    if (invalid) return;
    for (const p of parts.values()) {
      if (p.excluded) continue;
      if (!p.phase) return;
      if (p.phase === 'commentary') continue;
      const text = p.complete ?? p.delta;
      if (text.length > p.published) {
        draft(text.slice(p.published));
        p.published = text.length;
      }
      if (p.complete === undefined) return;
    }
  }

  function item(raw: Wire, completed: boolean, snapshot = false) {
    const p = part(raw.id);
    if (!p || invalid) return;
    const phase = raw.phase;
    const display = raw.moderation?.display;
    // Async prompts have their own delivery path. Never turn their text into chat or progress.
    if (raw.delivery === 'async' || (Array.isArray(raw.questions) && raw.questions.length)) {
      if (p.published || p.complete !== undefined) invalid = true;
      p.excluded = true;
      p.delta = '';
      return;
    }
    if (p.excluded) return;
    if (raw.delivery != null || (raw.questions != null && !Array.isArray(raw.questions)) || (display != null && display.mode !== 'show')
      || (raw.moderation?.moderated && display?.mode !== 'show')
      || (phase != null && phase !== 'partial_answer' && phase !== 'final_answer' && phase !== 'commentary')
      || (phase != null && p.phase && phase !== p.phase)) {
      invalid = true;
      return;
    }
    p.phase ??= phase ?? undefined;
    if (completed) {
      // Completion is a full replacement for this item, never a second token stream.
      if (typeof raw.text !== 'string' || (p.complete !== undefined && p.complete !== raw.text)
        || (p.phase !== 'commentary' && !raw.text.startsWith(p.delta))) {
        invalid = true;
        return;
      }
      if (!snapshot && p.phase === 'commentary' && p.complete === undefined && raw.text.trim()) progress(raw.text);
      p.complete = raw.text;
    }
    if (!snapshot) publish();
  }

  return {
    item,
    delta(id: unknown, text: unknown) {
      const p = part(id);
      if (!p || invalid || p.excluded || p.complete !== undefined || p.phase === 'commentary') return;
      if (typeof text !== 'string') { invalid = true; return; }
      p.delta += text;
      publish();
    },
    finish(turn: Wire): string | undefined {
      if (turn.status !== 'completed' || turn.error != null || invalid) return;
      let order = [...parts.keys()];
      if (turn.itemsView === 'full') {
        if (!Array.isArray(turn.items)) return;
        const ids = new Set<string>();
        for (const raw of turn.items) {
          if (raw?.type !== 'agentMessage') continue;
          if (ids.has(raw.id)) return;
          ids.add(raw.id);
          item(raw, true, true);
        }
        if (invalid || order.some(id => !ids.has(id))) return;
        order = [...ids];
      }
      // A full view can fill gaps but cannot reorder or prepend to an already visible answer.
      const streamed = [...parts.values()].filter(p => p.published);
      let index = 0;
      const answer: string[] = [];
      let last: Phase | undefined;
      for (const id of order) {
        const p = parts.get(id)!;
        if (p.excluded || p.phase === 'commentary') continue;
        if (index < streamed.length && streamed[index] !== p) return;
        index++;
        if (!p.phase || !p.complete) return;
        last = p.phase;
        answer.push(p.complete);
      }
      if (last !== 'final_answer' || !answer.at(-1)?.trim()) return;
      return answer.join('');
    },
  };
}
