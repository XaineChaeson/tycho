import { isRouterExecutor, type ExecutorId } from './all.ts';

// Host launches predating the executor field always used Claude Code.
export function routerExecutorOf(executor?: string): ExecutorId {
  if (executor === undefined) return 'claude';
  if (!isRouterExecutor(executor)) throw new Error('不支持的负责人执行器：' + executor);
  return executor;
}
export const routerExecutorLabel = (executor?: string): string => {
  const exec = routerExecutorOf(executor);
  return exec === 'codex' ? 'Codex' : exec === 'gemini' ? 'Gemini' : exec === 'dsh' ? 'DeepSeek Harness' : 'Claude';
};
export const routerLoginFix = (executor?: string): string => {
  const exec = routerExecutorOf(executor);
  if (exec === 'dsh') {
    return '在账号页检查 dsh 托管线路并恢复登录，然后重启负责人';
  }
  if (exec === 'codex') {
    return '在这台电脑上以运行服务的用户重新登录 Codex（运行 codex login），然后到“设置 › 负责人”点“重启负责人”';
  }
  if (exec === 'gemini') {
    return '在这台电脑上以运行服务的用户重新登录 Gemini（运行 agy 或检查 GEMINI_API_KEY），然后到“设置 › 负责人”点“重启负责人”';
  }
  return '在这台电脑上以运行服务的用户重新登录 Claude（运行 claude），然后到“设置 › 负责人”点“重启负责人”';
};
