import { randomBytes } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensure } from '../contracts/errors.ts'
import { getAdapter } from '../drivers/registry.ts'
import { route as maintenance } from '../host/maintenance.ts'
import { route as admin } from '../host/routes/inspect.ts'
import { Host, type Config } from '../host/server.ts'
import { route as continuity } from '../modules/continuity.ts'
import { route as handoff } from '../modules/handoff.ts'
import * as accounts from '../modules/identity/index.ts'
import * as im from '../modules/im/index.ts'
import * as mcp from '../modules/mcp.ts'
import { route as operations } from '../modules/operations/index.ts'
import { route as proposals } from '../modules/proposals.ts'
import * as skills from '../modules/skills/index.ts'
import * as wiki from '../modules/wiki/index.ts'
import * as work from '../modules/work.ts'
import { AgentNode, type Installed } from '../node/node.ts'

type Profile = Omit<Installed, 'open' | 'env'> & { adapter: string; env?: NodeJS.ProcessEnv }

export function createHost(config: Config): Host {
  const host = new Host({
    ...config,
    publicRoute: (req) => (req.url.pathname === '/mcp' ? mcp.publicRoute(req) : im.publicRoute(req)),
    routes: [
      admin,
      maintenance,
      proposals,
      operations,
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
  host.onClose.push(accounts.attach(host.hub), work.attach(host.hub), im.attach(host.hub))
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
