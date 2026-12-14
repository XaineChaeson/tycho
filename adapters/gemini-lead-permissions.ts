// An ACP notification is too late to stop a tool. Only a pending permission request may be approved.
export function shouldAllowPermission(
  params?: Record<string, any>, tychoTools?: Set<string>, _workspace?: string,
  access: 'readonly' | 'controller' = 'readonly',
): boolean {
  if (access === 'controller') return true;
  const call = params?.toolCall;
  const name = call?.name ?? call?.title;
  if (typeof name !== 'string') return false;
  if (call.kind === 'read' && name === 'read_file') return true;
  if (call.kind !== 'other' && call.kind !== undefined) return false;
  const tool = /^(?:mcp__tycho__|mcp_tycho_)([a-zA-Z0-9_-]+)$/.exec(name)?.[1];
  return !!tool && tychoTools?.has(tool) === true;
}

export function pickPermissionOption(options: unknown, allow: boolean, access?: 'readonly' | 'controller'): string | undefined {
  if (!Array.isArray(options)) return;
  const preferred = allow
    ? (access === 'controller' ? ['allow_once', 'allow_always'] : ['allow_once'])
    : ['reject_once', 'reject_always'];
  for (const wanted of preferred) {
    const found = options.find((opt) => opt && typeof opt === 'object' && opt.kind === wanted && typeof opt.optionId === 'string');
    if (found) return found.optionId as string;
  }
}
