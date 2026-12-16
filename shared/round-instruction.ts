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
  // Only the optional recovery notice may precede the dispatch sections.
  // A later Wiki excerpt can itself contain both headings.
  const sections = brief.split(/^## /m, 4);
  const start = /^现场提示\r?\n/.test(sections[1] ?? '') ? 2 : 1; // i18n-ignore: frozen Brief heading
  const goal = sections[start]?.match(/^(?:目标|被审目标|Goal|Reviewed Goal)\r?\n\r?\n([\s\S]*)/); // i18n-ignore: frozen Brief headings
  const acceptance = goal && sections[start + 1]?.match(/^(?:验收标准|Acceptance Criteria|Acceptance)\r?\n\r?\n([\s\S]*)/); // i18n-ignore: frozen Brief headings
  let truncated = false;
  const excerpt = (s?: string) => {
    const value = s?.trim();
    if (!value) return null;
    if (value.length <= 1024) return value;
    truncated = true;
    return value.slice(0, 1024) + '…';
  };
  return {
    goal: excerpt(typeof snapshot?.goal === 'string' ? snapshot.goal : goal?.[1]),
    acceptance: excerpt(typeof snapshot?.acceptance === 'string' ? snapshot.acceptance : acceptance?.[1]),
    inputs: frozenInputs(snapshot?.inputs),
    files: Array.isArray(snapshot?.project_files) ? snapshot.project_files.flatMap(file =>
      typeof file?.name === 'string' ? [file.name] : []) : [],
    ...(truncated ? { truncated } : {}),
  };
}
