import {readFile,realpath,mkdir,writeFile} from 'node:fs/promises'
import {randomBytes} from 'node:crypto'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {Host,type Config} from './server.ts'
import {AgentNode,type Installed} from './node.ts'
import {ensure} from './store.ts'
import {route as admin} from './inspect.ts'
import * as im from './im/index.ts'
import * as mcp from './mcp.ts'
import * as wiki from './wiki/index.ts'
import * as accounts from './identity/index.ts'
import * as skills from './skills/index.ts'
import {route as proposals} from './proposals.ts'
import {route as operations} from './operations/index.ts'
import {route as continuity} from './continuity.ts'
import {route as maintenance} from './maintenance.ts'
import {route as handoff} from './handoff.ts'
import * as work from './work.ts'
import {open as codex} from './drivers/codex.ts'
import {open as agy} from './drivers/acp.ts'
import {open as dsh} from './drivers/dsh.ts'
import {open as claude} from './drivers/claude.ts'

const adapters={codex,agy,dsh,claude}
type Profile=Omit<Installed,'open'|'env'> & {adapter:keyof typeof adapters}
export function createHost(config:Config){
  const host=new Host({...config,publicRoute:r=>r.url.pathname==='/mcp'?mcp.publicRoute(r):im.publicRoute(r),routes:[admin,maintenance,proposals,operations,continuity,accounts.route,skills.route,handoff,work.route,mcp.route,wiki.route,im.route]})
  host.onClose.push(accounts.attach(host.hub),work.attach(host.hub),im.attach(host.hub))
  return host
}
export async function run(action:string,path:string){
  const config=resolve(path)
  if(action==='import44'){
    ensure(process.argv[4],'请提供新的目标目录')
    const {import44}=await import('./legacy.ts')
    console.log(JSON.stringify(await import44(config,process.argv[4]),null,2))
    return
  }
  if(action==='init'){
    await mkdir(config,{recursive:true,mode:0o700})
    const secret=()=>randomBytes(32).toString('hex')
    const node=secret()
    const files={
      'host.json':{data:join(config,'host'),secret:secret(),nodes:{local:node},port:38167},
      'node.json':{data:join(config,'node'),id:'local',name:'本机',url:'http://127.0.0.1:38167',
        secret:node,folders:[process.cwd()],drivers:[]}
    }
    for(const [name,value] of Object.entries(files))await writeFile(join(config,name),JSON.stringify(value,null,2),{flag:'wx',mode:0o600})
    console.log('已创建独立配置，请在 node.json 登记工作目录和工具。')
    return
  }
  const raw=JSON.parse(await readFile(config,'utf8'))
  let close:()=>Promise<void>
  if(action==='host'){
    const host=createHost(raw)
    console.log(await host.listen())
    close=()=>host.close()
  }else if(action==='node'){
    const folders=await Promise.all(raw.folders.map((p:string)=>realpath(p)))
    ensure(folders.length,'请先登记目录')
    const drivers:Installed[]=raw.drivers.map((d:Profile)=>{
      ensure(Object.hasOwn(adapters,d.adapter),'原生适配器不存在')
      return {...d,open:adapters[d.adapter]}
    })
    await Promise.all(drivers.map(async driver=>Object.assign(driver,await accounts.discover(driver).catch(()=>({})))))
    const machine=new AgentNode({...raw,folders,drivers}).start()
    close=()=>machine.close()
  }else throw Error('用法：node main.ts init <目录> | host <配置> | node <配置>')
  if(process.connected)process.once('disconnect',close)
  process.once('SIGINT',close)
  process.once('SIGTERM',close)
}
if(pathToFileURL(process.argv[1]??'').href===import.meta.url){
  ensure(process.argv[3],'请提供独立配置路径')
  await run(process.argv[2],process.argv[3])
}
