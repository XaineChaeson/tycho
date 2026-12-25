import { randomBytes } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensure, required } from '../contracts/errors.ts'
import { getAdapter } from '../drivers/registry.ts'
import { route as maintenance } from '../host/maintenance.ts'
import { route as admin } from '../host/routes/inspect.ts'
import { Host, type Config } from '../host/server.ts'
import { route as continuity } from '../modules/continuity.ts'
import { Handoff, route as handoff } from '../modules/handoff.ts'
import * as accounts from '../modules/identity/index.ts'
import * as im from '../modules/im/index.ts'
import * as mcp from '../modules/mcp.ts'
import * as operations from '../modules/operations/index.ts'
import { route as proposals } from '../modules/proposals.ts'
import * as skills from '../modules/skills/index.ts'
import * as wiki from '../modules/wiki/index.ts'
import * as work from '../modules/work.ts'
import { AgentNode, type Installed } from '../node/node.ts'

type Profile = Omit<Installed, 'open' | 'env'> & { adapter: string; env?: NodeJS.ProcessEnv }

export function createHost(config: Config): Host {
  mcp.setMcpCallbacks({
    handoffToTycho: (ctx, project, args) =>
      work.handoffToTycho(
        ctx.req.hub,
        project.id,
        {
          title: typeof args.title === 'string' ? args.title : undefined,
          summary: typeof args.summary === 'string' ? args.summary : undefined,
          topic: ctx.scope.topic?.id,
          scope: typeof args.scope === 'string' ? args.scope : undefined,
          acceptance: typeof args.acceptance === 'string' ? args.acceptance : undefined,
        },
        ctx.scope.actor,
      ),
    replyMail: (ctx, project, args) => {
      const deliveryId = required(args.delivery_id, '原投递编号')
      const replied = work.replyMail(
        ctx.req.hub,
        deliveryId,
        required(args.text, '回信内容', 8192),
        required(args.seal, '投递印章'),
        { fromProject: project.id },
      )
      return { ...replied, delivery_id: replied.deliveryId, in_reply_to: replied.replyTo ?? deliveryId }
    },
    workspaceStatus: (ctx, project) => {
      if (ctx.scope.topic) {
        return new Handoff(ctx.req.hub, ctx.req.data).workspaceStatus(ctx.scope.topic.id)
      }
      return { project: project.name, folder: project.cwd, machine: project.node, driver: project.driver }
    },
    checkpointWorkspace: (ctx, _project, args) => {
      ensure(ctx.scope.topic, '当前连接未绑定话题，无法保存工作区检查点', 409)
      const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === 'string') : []
      return new Handoff(ctx.req.hub, ctx.req.data).checkpointWorkspace(ctx.scope.topic.id, { files })
    },
    copyWorkspace: (ctx, _project, args) => {
      ensure(ctx.scope.topic, '当前连接未绑定话题，无法复制工作区', 409)
      const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === 'string') : undefined
      return new Handoff(ctx.req.hub, ctx.req.data).copyWorkspace({
        topic: ctx.scope.topic.id,
        node: required(args.node, '目标机器'),
        driver: required(args.driver, '目标工具'),
        cwd: required(args.cwd, '目标目录'),
        id: typeof args.id === 'string' ? args.id : undefined,
        files,
        login: ctx.scope.actor,
      })
    },
  })

  const host = new Host({
    ...config,
    publicRoute: (req) =>
      req.url.pathname === '/mcp' || req.url.pathname === '/wiki-mcp'
        ? mcp.publicRoute(req)
        : im.publicRoute(req),
    routes: [
      admin,
      maintenance,
      proposals,
      operations.route,
      continuity,
      accounts.route,
      skills.route,
      handoff,
      work.route,
      mcp.route,
      wiki.route,
      im.route,
    ],
  })
  host.onClose.push(accounts.attach(host.hub), operations.attach(host.hub), work.attach(host.hub), im.attach(host.hub))
  return host
}

export async function prepareNodeDrivers(profiles: Profile[]): Promise<Installed[]> {
  const drivers: Installed[] = profiles.map((profile) => {
    const adapter = getAdapter(profile.adapter)
    ensure(adapter, '原生适配器不存在')
    const installed: Installed = { ...profile, open: adapter.open }
    return accounts.configureGateway(installed)
  })
  await Promise.all(
    drivers.map(async (driver) => {
      const runtimeDriver = {
        ...driver,
        env: driver.env ? { ...process.env, ...driver.env } : undefined,
      }
      const discovered = await accounts.discover(runtimeDriver).catch(() => ({ available: false }))
      Object.assign(driver, discovered)
    }),
  )
  return drivers
}

export async function run(action: string, path: string): Promise<void> {
  const config = resolve(path)
  if (action === 'import44') {
    ensure(process.argv[4], '请提供新的目标目录')
    const { import44 } = await import('../migration/legacy.ts')
    console.log(JSON.stringify(await import44(config, process.argv[4]), null, 2))
    return
  }
  if (action === 'init') {
    await mkdir(config, { recursive: true, mode: 0o700 })
    const secret = () => randomBytes(32).toString('hex')
    const nodeSecret = secret()
    const files = {
      'host.json': { data: join(config, 'host'), secret: secret(), nodes: { local: nodeSecret }, port: 38167 },
      'node.json': {
        data: join(config, 'node'),
        id: 'local',
        name: '本机',
        url: 'http://127.0.0.1:38167',
        secret: nodeSecret,
        folders: [process.cwd()],
        drivers: [],
      },
    }
    for (const [name, value] of Object.entries(files)) {
      await writeFile(join(config, name), JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 })
    }
    console.log('已创建独立配置，请在 node.json 登记工作目录和工具。')
    return
  }

  const raw = JSON.parse(await readFile(config, 'utf8'))
  let close: () => Promise<void>
  if (action === 'host') {
    const host = createHost(raw)
    console.log(await host.listen())
    close = () => host.close()
  } else if (action === 'node') {
    const folders = await Promise.all(raw.folders.map((p: string) => realpath(p)))
    ensure(folders.length, '请先登记目录')
    const drivers = await prepareNodeDrivers(raw.drivers)
    const machine = new AgentNode({ ...raw, folders, drivers }).start()
    close = () => machine.close()
  } else {
    throw Error('用法：node main.ts init <目录> | host <配置> | node <配置>')
  }

  if (process.connected) process.once('disconnect', close)
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
}

if (pathToFileURL(process.argv[1] ?? '').href === import.meta.url) {
  ensure(process.argv[3], '请提供独立配置路径')
  await run(process.argv[2], process.argv[3])
}
