import { registeredAdapter, isRouterExecutor } from './access.ts';

// Only records predating the executor field used this implicit binding.
export const LEGACY_ROUTER_EXECUTOR = 'claude';

export function routerRoleProblem(executor: string): string | undefined {
  if (isRouterExecutor(executor)) return;
  const code = registeredAdapter(executor) ? 'ROLE_NOT_ALLOWED' : 'EXECUTOR_UNKNOWN';
  return code + '：不支持的负责人执行器：' + executor;
}

export function routerExecutorOf(executor: string = LEGACY_ROUTER_EXECUTOR) {
  const problem = routerRoleProblem(executor);
  if (problem) throw new Error(problem);
  return executor;
}

export function routerExecutorLabel(executor?: string): string {
  const id = routerExecutorOf(executor);
  return registeredAdapter(id)?.display?.displayName ?? id;
}

export function routerLoginFix(executor?: string): string {
  return registeredAdapter(routerExecutorOf(executor))?.display?.loginHint ?? '请重新登录当前执行器，然后重启负责人';
}
