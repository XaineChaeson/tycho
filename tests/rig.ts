import {randomBytes,randomUUID} from 'node:crypto'
import {rmSync} from 'node:fs'
import {mkdtemp,rm,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import type {Locator,Page} from 'playwright-core'
import {buildWeb} from '../build.ts'
import {Fault} from '../src/contracts/errors.ts'
import {Host,type Config} from '../src/host/server.ts'
import {AgentNode,type Installed} from '../src/node/node.ts'
import type {State,Topic,Project,Entry} from '../src/contracts/api.ts'
let candidateAssetsPromise:Promise<string>|undefined
export function candidateAssets():Promise<string>{
  return (candidateAssetsPromise??=(async()=>{
    const dir=await mkdtemp(join(tmpdir(),'tycho-rig-assets-'))
    await buildWeb(dir)
    process.once('exit',()=>{try{rmSync(dir,{recursive:true,force:true})}catch{}})
    return dir
  })())
}
export async function pickSelect(
  scope: Page | Locator,
  label: string | RegExp,
  option: string | RegExp,
  opts: { exact?: boolean; optionExact?: boolean } = {},
) {
  const trigger = scope.getByRole('combobox', { name: label, exact: opts.exact ?? true })
  await trigger.click()
  const page = 'page' in scope ? scope.page() : scope
  const listbox = page.getByRole('listbox').last()
  await listbox.waitFor({ state: 'visible' })
  const item =
    typeof option === 'string' && opts.optionExact !== true
      ? listbox.getByRole('option').filter({ has: page.getByText(option, { exact: true }) }).first()
      : listbox.getByRole('option', { name: option, exact: opts.optionExact }).first()
  await item.click()
  await listbox.waitFor({ state: 'hidden' }).catch(() => {})
}
export async function until<T>(check:()=>T|Promise<T>,timeout=10000){
  const deadline=Date.now()+timeout
  do{const result=await check();if(result)return result;await delay(25)}while(Date.now()<deadline)
  throw new Error('Timed out: '+check.toString().slice(0,230))
}
export type TestHostOptions = Partial<Omit<Config, 'data' | 'secret' | 'nodes'>> & {
  data?: string
  prefix?: string
  secret?: string
  nodes?: Record<string, string>
  login?: boolean
}
export async function startTestHost(
  t?: { after: (fn: () => Promise<void> | void) => void },
  opts: TestHostOptions = {},
) {
  const { data: givenData, prefix = 'tycho-test-host-', secret = randomUUID(), nodes = {}, login = true, ...rest } = opts
  const ownDir = !givenData
  const data = givenData ?? await mkdtemp(join(tmpdir(), prefix))
  const host = new Host({ data, secret, nodes, ...rest })
  const url = await host.listen()
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await host.close().catch(() => {})
    if (ownDir) await rm(data, { recursive: true, force: true, maxRetries: 10 })
  }
  t?.after(close)
  let cookie = ''
  const req = async <T = any>(
    path: string,
    body?: unknown,
    raw?: { data: Buffer | Uint8Array; contentType: string },
  ): Promise<{ status: number; ok: boolean; headers: Headers; body: T }> => {
    const headers: Record<string, string> = { cookie, 'X-Tycho': '1', connection: 'close' }
    if (raw) headers['content-type'] = raw.contentType
    else if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`${url}/api/${path}`, {
      method: raw || body !== undefined ? 'POST' : 'GET',
      body: raw ? new Uint8Array(raw.data) : body !== undefined ? JSON.stringify(body) : undefined,
      headers,
    })
    if (!cookie) cookie = res.headers.get('set-cookie')?.split(';')[0] ?? ''
    const parsed = (await res.json().catch(() => null)) as T
    return { status: res.status, ok: res.ok, headers: res.headers, body: parsed }
  }
  const api = async <T = any>(path: string, body?: unknown): Promise<T> => {
    const r = await req<any>(path, body)
    if (!r.ok) throw new Fault(r.body?.error ?? `HTTP ${r.status}`, r.status, r.body?.code)
    return r.body as T
  }
  if (login) await api('login', { secret })
  return {
    data, host, hub: host.hub, store: host.store, url, secret,
    get cookie() { return cookie },
    req, api, close,
  }
}
export async function rig(drivers:Installed[],cwd?:string,extra:Partial<Config>={}){
  const folder=await mkdtemp(join(tmpdir(),'tycho-native-test-'))
  const working=cwd??join(folder,'shared')
  await mkdir(working,{recursive:true})
  const secret=randomBytes(24).toString('hex')
  const credential=randomBytes(24).toString('hex')
  const assets=extra.assets??await candidateAssets()
  const host=new Host({data:join(folder,'host'),secret,...extra,assets,nodes:{local:credential,...extra.nodes}})
  const base=await host.listen()
  const node=new AgentNode({url:base,data:join(folder,'node'),id:'local',name:'本机',folders:[working],drivers,secret:credential}).start()
  const login=await fetch(base+'/api/login',{method:'POST',headers:{'x-tycho':'1'},body:JSON.stringify({secret})})
  const cookie=login.headers.get('set-cookie')!.split(';')[0]
  async function api<T=any>(url:string,body?:unknown):Promise<T>{
    const result=await fetch(base+'/api/'+url,{method:body?'POST':'GET',headers:{'x-tycho':'1',cookie},body:body instanceof Blob?body:JSON.stringify(body)})
    const data=await result.json() as any
    if(!result.ok)throw Error(data.error)
    return data
  }
  await until(async()=>(await api<State>('state')).nodes[0]?.online)
  async function create(name:string,driver=drivers[0].id,thread?:string){
    const project=await api<Project>('project',{name,node:'local',cwd:working,driver})
    return api<Topic>('topic',{project:project.id,thread})
  }
  const send=(t:Topic,text:string,id:string=randomUUID(),settings?:Record<string,string>)=>api<{id:string}>('send',{topic:t.id,text,id,settings})
  const entries=(t:Topic)=>api<Entry[]>('entries?topic='+t.id)
  const done=(t:Topic,n:number)=>until(async()=>{
    const rows=await entries(t)
    if(rows.some(e=>e.type==='status'&&e.state==='failed'))throw Error(JSON.stringify(rows.filter(e=>e.type==='status')))
    return rows.filter(e=>e.type==='end').length>=n?rows:null
  },45000)
  async function close(){
    await node.close()
    await host.close()
    await rm(folder,{recursive:true,force:true,maxRetries:4,retryDelay:200})
  }
  return {host,node,base,cookie,secret,api,send,create,entries,done,close}
}
