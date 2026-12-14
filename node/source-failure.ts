// Sanitized, factual classification of git source-preparation failures (launch, timeout, exit, unknown).
// Never infers missing permissions from empty git output.

export type SourceGitFailureCategory = 'launch' | 'timeout' | 'exit' | 'unknown';

export interface GitRunFailure {
  category: SourceGitFailureCategory;
  code: number | null;
  signal: NodeJS.Signals | null;
  errno?: string;
}

export function classifyGitRunFailure(result: {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: NodeJS.ErrnoException | Error;
}): GitRunFailure {
  const err = result.error as NodeJS.ErrnoException | undefined;
  const errno = typeof err?.code === 'string' && /^[A-Z0-9_]{2,32}$/.test(err.code) ? err.code : undefined;
  if (errno === 'ETIMEDOUT') {
    return { category: 'timeout', code: result.status, signal: result.signal, errno };
  }
  if (err !== undefined) {
    return { category: 'launch', code: result.status, signal: result.signal, ...(errno ? { errno } : {}) };
  }
  if (typeof result.status === 'number' && result.status !== 0) {
    return { category: 'exit', code: result.status, signal: result.signal };
  }
  return { category: 'unknown', code: result.status, signal: result.signal };
}

const GIT_WORDS_MAX = 600;

export function gitSaidSecrets(env?: Record<string, string>): string[] {
  if (env === undefined) return [];
  const held = [env.TYCHO_GITHUB_TOKEN, env.GITHUB_TOKEN, env.GH_TOKEN]
    .filter((value): value is string => typeof value === 'string' && value !== '');
  return [...new Set(held)];
}

export function redactedGitSaid(text: string, secrets: readonly string[]): string {
  let clean = text;
  for (const secret of secrets) if (secret !== '') clean = clean.split(secret).join('[已隐去的凭据]');
  return clean
    .replace(/(authorization:\s*)[^\r\n]*/gi, '$1[已隐去的凭据]')
    .replace(/(\bbasic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1[已隐去的凭据]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1');
}

export function shownGitWords(text: string): string {
  const clean = text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1')
    .split('\n')
    .filter((line) => !/password|passwd|token|authorization/i.test(line))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > GIT_WORDS_MAX ? `…${clean.slice(-GIT_WORDS_MAX)}` : clean;
}

export function formatSourceGitFailure(
  stage: 'clone' | 'checkout' | 'detach',
  target: string,
  transport: string | null,
  said: string,
  failure?: GitRunFailure,
): string {
  const safeTarget = redactedGitSaid(target, []);
  const category = failure?.category ?? 'unknown';
  const details: string[] = [`阶段 ${stage}`, `分类 ${category}`];
  if (category === 'exit' && failure?.code !== null && failure?.code !== undefined) details.push(`退出码 ${failure.code}`);
  if (failure?.errno) details.push(`错误码 ${failure.errno}`);
  if (category === 'unknown' && failure?.signal) details.push(`信号 ${failure.signal}`);
  const head = stage === 'clone'
    ? `没能把仓库 ${safeTarget} 克隆到任务目录里${transport ? `（${transport}）` : ''}`
    : stage === 'checkout'
      ? `克隆下来的仓库里签不出提交 ${safeTarget}`
      : '克隆下来的仓库里签不出它的 HEAD';
  if (said !== '') {
    return `${head}：${said}（${details.join('，')}）：这一轮没有开工`;
  }
  const tail = category === 'launch'
    ? '（无法启动 git 进程，请检查本机 git 安装与执行权限）'
    : category === 'timeout'
      ? '（git 执行超时未完成，请检查网络、代理或仓库体积）'
      : category === 'exit'
        ? '（git 未输出额外错误文本，不能推断为权限不足，请查看 repo.log）'
        : '（未取得可证实的 git 退出状态，请查看 repo.log）';
  return `${head}（${details.join('，')}）${tail}：这一轮没有开工`;
}
