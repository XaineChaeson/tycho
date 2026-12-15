// Summaries never read the current task or expand snapshot objects.
export interface RoundInstruction {
  goal: string | null;
  acceptance: string | null;
  inputs: { id: string; text: string }[];
  files: string[];
  truncated?: boolean;
}

export function frozenInputs(inputs: unknown): RoundInstruction['inputs'] {
  if (!Array.isArray(inputs)) return [];
  return inputs.flatMap(item => typeof item?.id === 'string' && typeof item.text === 'string'
    ? [{ id: item.id, text: item.text }] : []);
}

export function roundInstruction(snapshot: {
  brief?: string;
  goal?: string;
  acceptance?: string;
  inputs?: readonly { id: string; text: string }[];
  project_files?: readonly { name: string }[];
}): RoundInstruction {
  const brief = typeof snapshot?.brief === 'string' ? snapshot.brief : '';
  // Only the dispatch sections precede scope and reference material. A heading
  // inside a later Wiki excerpt must not become the acceptance criteria.
  const goal = /^## (?:目标|被审目标|Goal|Reviewed Goal)\r?\n\r?\n/m.exec(brief); // i18n-ignore: frozen Brief headings
  const sections = goal ? brief.slice(goal.index + goal[0].length).split(/^## /m, 2) : [];
  const acceptance = sections[1]?.match(/^(?:验收标准|Acceptance Criteria|Acceptance)\r?\n\r?\n([\s\S]*)/); // i18n-ignore: frozen Brief headings
  let truncated = false;
  const excerpt = (s?: string) => {
    const value = s?.trim();
    if (!value) return null;
    if (value.length <= 1024) return value;
    truncated = true;
    return value.slice(0, 1024) + '…';
  };
  return {
    goal: excerpt(typeof snapshot?.goal === 'string' ? snapshot.goal : sections[0]),
    acceptance: excerpt(typeof snapshot?.acceptance === 'string' ? snapshot.acceptance : acceptance?.[1]),
    inputs: frozenInputs(snapshot?.inputs),
    files: Array.isArray(snapshot?.project_files) ? snapshot.project_files.flatMap(file =>
      typeof file?.name === 'string' ? [file.name] : []) : [],
    ...(truncated ? { truncated } : {}),
  };
}
