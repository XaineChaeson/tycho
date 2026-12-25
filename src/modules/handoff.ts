import type { Topic } from '../contracts/api.ts'
import { ensure, required } from '../contracts/errors.ts'
import type { Route } from '../host/server.ts'
import type { Snapshot } from './transfer/index.ts'

type Handoff = { snapshot: Snapshot; scope: string; expires: number; owner: string }

const stamp = (topic: Topic) => JSON.stringify([topic.id, topic.node, topic.driver, topic.cwd, topic.thread, topic.project])

export const route: Route = async ({ store, login, method, body, url, hub }) => {
  if (!['/api/activity', '/api/capture', '/api/prepare'].includes(url.pathname)) return
  const key = required(method === 'GET' ? url.searchParams.get('topic') : body.topic)
  const read = () => store.needTopic(key)
  const topic = read()
  const project = store.needProject(topic.project)
  hub.allowed(project, topic.node)

  if (url.pathname === '/api/activity') {
    return hub.query(topic.node, 'activity', JSON.stringify({ cwd: topic.cwd }))
  }

  ensure(method === 'POST', '请确认操作', 405)

  if (url.pathname === '/api/capture') {
    const files: string[] = body.files || []
    ensure(Array.isArray(files) && files.every((x) => typeof x === 'string'), '请选择文件')
    const snapshot: Snapshot = await hub.query(topic.node, 'capture', JSON.stringify({ cwd: topic.cwd, files }))
    ensure(stamp(read()) === stamp(topic), '源话题已更改', 409)
    const recordId = JSON.stringify([key, snapshot.id])
    store.putCapture(recordId, key, snapshot.id, {
      snapshot,
      scope: stamp(topic),
      owner: login,
      expires: Date.now() + 15 * 60_000,
    })
    return { id: snapshot.id, manifest: snapshot.manifest }
  }

  const node = required(body.node)
  const driver = required(body.driver)
  const cwd = required(body.cwd)
  const id = required(body.id)
  const recordId = JSON.stringify([key, id])
  const saved = store.needCapture<Handoff>(recordId)
  ensure(saved.owner === login && saved.scope === stamp(topic) && saved.expires > Date.now(), '请先重新预览本次移交', 409)
  ensure(node !== topic.node, '跨机移交需要另一台已登记机器')

  const machine = store.needMachine(node)
  hub.allowed(project, node)
  ensure(machine.folders.includes(cwd) && machine.drivers.some((d) => d.id === driver), '目标环境已变化')
  ensure(hub.live.has(node), '目标节点离线')

  store.removeCapture(recordId)
  store.putTransfer({
    id: recordId,
    project: topic.project,
    topic: key,
    snapshotId: id,
    node,
    cwd,
    state: 'unconfirmed',
  })

  const result = await hub.query(node, 'prepare', JSON.stringify({ cwd, snapshot: saved.snapshot, id }))
  ensure(result.id === id && typeof result.path === 'string', '节点未确认相同副本', 409)

  return store.write(() => {
    ensure(stamp(read()) === stamp(topic), '源话题已更改', 409)
    const current = store.needMachine(node)
    if (!current.folders.includes(result.path)) current.folders.push(result.path)
    store.putMachine(current)
    const next = hub.topic({
      project: topic.project,
      from: topic.id,
      node,
      cwd: result.path,
      driver,
      name: `${topic.name} · 副本`,
      settings: {},
    })
    store.putTransfer({
      id: recordId,
      project: topic.project,
      topic: key,
      snapshotId: id,
      node,
      cwd,
      state: 'verified',
      target: next.id,
    })
    hub.record(next.id, {
      type: 'status',
      state: 'ready',
      text: '已接收工作区副本。原始话题和原生会话仍保留在原处。',
    })
    return next
  })
}
