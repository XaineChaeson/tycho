import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { launchOf } from '../node/launch.ts';
import { registeredAdapter } from '../adapters/access.ts';
import { routerRoleProblem } from '../adapters/router-executor.ts';

export class RouterUnavailable extends Error {
  override name = 'RouterUnavailable';
}

export function routerCommand(executor: string) {
  const problem = routerRoleProblem(executor);
  if (problem) throw new RouterUnavailable(problem);
  const adapter = registeredAdapter(executor)!;
  const name = adapter.display?.displayName ?? executor;
  const driver = adapter.lead!;
  const { bridge } = driver;
  if (bridge && !existsSync(join(import.meta.dirname, bridge))) throw new RouterUnavailable(name + ' 负责人传输尚未安装');
  const found = launchOf(driver.locateCommand(), process.env, process.platform, { places: adapter.installs });
  if (found.verbatim) throw new RouterUnavailable(name + ' 命令包装器不能直接启动；请安装标准可执行文件');
  return found;
}
