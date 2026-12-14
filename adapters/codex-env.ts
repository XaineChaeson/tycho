// Secret env scrubbing for the Codex bridge; Codex Router runs with full native capabilities.
export function codexRouterEnv(env: NodeJS.ProcessEnv, token?: string): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(CODEX_WINDOWS_REGISTERED_CORE|CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY|CODEX_API_KEY|OPENAI_API_KEY|ANTHROPIC_.*|CLAUDE.*)$/i.test(key)));
  if (token) clean.CODEX_API_KEY = token;
  return clean;
}
