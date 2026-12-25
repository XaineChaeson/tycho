import {ensure,Fault,required,uid} from '../store.ts'
import type {Route} from '../server.ts'
import type {Hub} from '../hub.ts'
import type {Project} from '../api.ts'
import {checkout,dirty,exclusive,history,initialize,location,save,snapshot,sync,type Vault} from './git.ts'
import {allowed,change,describe,markdown,summary,visible,type Page} from './pages.ts'

const str={type:'string'},num={type:'integer'},bool={type:'boolean'}
const filters={vault_id:str,path_prefix:str,include_deprecated:bool}
function schema(name:string,description:string,properties:object,required:string[]=[]) {
  return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}}
}
export const tools=[
  schema('list_wiki','列出本项目可用的知识库和 Markdown 页面。返回带 Git 版本的引用。',filters),
  schema('search_wiki','按标题、路径、摘要和正文检索本项目可见的页面。',{...filters,query:str,limit:num,loading:str},['query']),
  schema('read_wiki','读取引用 wiki:<库编号>/<路径或页面编号>[@提交号]，附更新所需版本和人工锁定段落。',{cite:str},['cite']),
  schema('write_wiki','仅按本次用户请求保存项目资料。新建使用 write_path_prefixes。更新前先 read_wiki，传回 base_content_sha256。保留人工锁定段落。',{
    vault_id:str,path:str,content:str,rationale:str,action:{enum:['upsert','deprecate']},superseded_by:str,
    base_content_sha256:str,base_mutation_version:num,base_blob:str,base_commit:str
  },['path','rationale'])
]

function list(hub:Hub,project?:string,vault?:string) {
  if(project)hub.store.need<Project>('project',project)
  return hub.store.list<Vault>('vault').filter(v=>(!vault||v.id===vault)&&(!project||v.projects.includes(project)))
}
function one(hub:Hub,project?:string,vault?:string){
  const matches=list(hub,project,vault)
  ensure(matches.length,'请先在知识与技能中连接该项目的知识库。',404)
  ensure(matches.length===1,'请指定知识库编号。')
  return matches[0]
}
function current(hub:Hub,v:Vault,project:string) {
  const latest=one(hub,project,v.id)
  ensure(JSON.stringify(latest)===JSON.stringify(v),'知识库绑定已变化。',409)
}
function pageSet(v:Vault,project:string,snap:Awaited<ReturnType<typeof snapshot>>){
  return snap.pages.flatMap(file=>{
    if(!allowed(v,project,file.path))return []
    const p=describe(file,snap.commit,v)
    return visible(p,v,project)?[p]:[]
  })
}
async function read(hub:Hub,project:string,cite:string,manual:boolean){
  const m=/^wiki:([^/]+)\/(.+?)(?:@([0-9a-f]{40}|[0-9a-f]{64}))?$/.exec(required(cite,'页面引用'))
  ensure(m,'请使用 wiki:库编号/页面路径 的引用。')
  const [,vault,ref,revision]=m
  const v=one(hub,project,vault),dir=location(hub,v.id)
  const snap=await snapshot(dir,await checkout(dir,v),revision)
  const pages=pageSet(v,project,snap)
  const file=pages.find(p=>p.path===ref)
  const matches=file?[file]:pages.filter(p=>p.page_id===ref)
  ensure(matches.length===1,'未找到页面，或页面编号重复。请使用完整路径。',404)
  const page=matches[0]
  const raw=snap.pages.find(f=>f.path===page.path)!
  const backlinks=pages.filter(p=>p.links.includes(page.path)||p.links.includes(page.page_id)).map(summary)
  current(hub,v,project)
  return {...page,backlinks,...manual&&{content:raw.content}}
}
async function write(hub:Hub,project:string,a:any,manual:boolean) {
  const v=one(hub,project,a.vault_id),dir=location(hub,v.id)
  const path=markdown(a.path), title=required(a.rationale,'提交说明',512).replace(/[\r\n]+/g,' ')
  ensure(allowed(v,project,path,!manual),'请在本项目目录或已授权的共享目录中写入。',403)
  return exclusive(dir,async()=>{
    const snap=await snapshot(dir,await checkout(dir,v))
    const old=snap.pages.find(f=>f.path===path)
    ensure(old||!snap.pages.some(f=>f.path.toLowerCase()===path.toLowerCase()),'已有大小写不同的同名页面。',409)
    const before=old?describe(old,snap.commit,v):undefined
    ensure(!before||visible(before,v,project),'当前项目无此页面的访问权限。',403)
    const content=change(project,old,before,a,manual)
    const next=describe({path,blob:'',content},snap.commit,v)
    ensure(visible(next,v,project),'保存后本项目无法访问该页面。')
    current(hub,v,project)
    const r=old?.content===content?{commit:snap.commit,blob:old.blob}:await save(dir,snap.commit,path,content,title)
    return {mode:'committed',...summary(describe({path,content,blob:r.blob},r.commit,v)),blob:r.blob}
  })
}

export async function tool(hub:Hub,project:string,name:string,args:any):Promise<unknown> {
  required(project,'项目')
  const a=args??{}
  if(name==='read_wiki')return read(hub,project,a.cite,false)
  if(name==='write_wiki')return write(hub,project,a,false)
  ensure(name==='list_wiki'||name==='search_wiki','未知的知识库操作')
  const terms=name==='search_wiki'?required(a.query,'关键词',300).toLowerCase().trim().split(/\s+/):[]
  const vaults=[],pages:Page[]=[]
  for(const v of list(hub,project,a.vault_id)) {
    const dir=location(hub,v.id)
    const snap=await snapshot(dir,await checkout(dir,v))
    const found=pageSet(v,project,snap).filter(p=>
      (!a.path_prefix||p.path.startsWith(a.path_prefix))&&(!a.loading||p.loading===a.loading)&&
      (a.include_deprecated===true||p.status!=='deprecated'))
    current(hub,v,project)
    vaults.push({id:v.id,name:v.name,commit:snap.commit,count:found.length,
      write_path_prefixes:['projects/'+project+'/',...(v.writePrefixes??[]).map(prefix=>prefix+'/')]})
    pages.push(...found)
  }
  if(!terms.length)return {project_id:project,vaults,pages:pages.map(summary),resident:pages.filter(p=>p.loading==='resident').map(summary)}
  const matches=pages.map(page=>{
    const title=[page.title,page.path,page.summary,page.search_phrases].join(' ').toLowerCase()
    const content=page.body.toLowerCase()
    const score=terms.reduce((total,t)=>total+(title.includes(t)?4:content.includes(t)?1:0),0)
    return {score,page}
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score)
  const count=Number.isInteger(a.limit)?Math.max(1,Math.min(50,a.limit)):12
  return {total:matches.length,items:matches.slice(0,count).map(r=>summary(r.page))}
}

function projects(hub:Hub,value:unknown):string[] {
  ensure(Array.isArray(value)&&value.length,'请至少选择一个项目。')
  return [...new Set(value.map(id=>hub.store.need<Project>('project',required(id)).id))]
}
export const route:Route=async({hub,store,url,method,body})=>{
  const path=url.pathname
  if(path!=='/api/wiki'&&!path.startsWith('/api/wiki/'))return
  const q=url.searchParams
  if(method==='GET'&&path==='/api/wiki')return {vaults:list(hub,q.get('project')||undefined)}
  if(method==='POST'&&path==='/api/wiki/register') {
    const v:Vault={id:uid(),name:required(body.name,'知识库名称',120),projects:projects(hub,body.projects),branch:'main'}
    if(body.remote)v.remote=required(body.remote,'Git 远端',2048).trim()
    v.branch=await initialize(location(hub,v.id),v.remote,body.branch&&required(body.branch,'分支',128))
    return store.put('vault',v.id,v)
  }
  if(method==='POST'&&path==='/api/wiki/projects'){
    const v=one(hub,undefined,required(body.vault_id))
    return exclusive(location(hub,v.id),async()=>store.put('vault',v.id,{...v,projects:projects(hub,body.projects)}))
  }
  if(method==='POST'&&path==='/api/wiki/sync'){
    const v=one(hub,undefined,required(body.vault_id)),dir=location(hub,v.id)
    return exclusive(dir,async()=>{await checkout(dir,v);return sync(dir,v)})
  }
  if(method==='GET'&&path==='/api/wiki/history'){
    const project=required(q.get('project'))
    const v=one(hub,project,required(q.get('vault_id'))),dir=location(hub,v.id)
    const commit=await checkout(dir,v)
    const page=q.get('path')||undefined
    if(page)await read(hub,project,'wiki:'+v.id+'/'+markdown(page),false)
    return {commit,dirty:await dirty(dir),commits:await history(dir,page)}
  }
  if(method==='GET'&&path==='/api/wiki/page')return read(hub,required(q.get('project')),required(q.get('cite')),true)
  if(method==='POST'&&path==='/api/wiki/page')return write(hub,required(body.project),body,true)
  if(method==='GET'&&path==='/api/wiki/pages')return tool(hub,required(q.get('project')),q.get('query')?'search_wiki':'list_wiki',
    {...Object.fromEntries(q),include_deprecated:q.get('include_deprecated')==='true',limit:50})
  throw new Fault('未知知识库操作。',404)
}
