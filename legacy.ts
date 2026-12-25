import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {createReadStream,copyFileSync,existsSync,lstatSync,mkdirSync,realpathSync,renameSync,constants} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {Store,ensure,uid} from './store.ts'
import {Hub} from './hub.ts'
import {inside} from './inspect.ts'
import type {Topic,Project} from './api.ts'
import type {Rule,Work} from './work.ts'

type Row=Record<string,any>
const time=(s:string)=>Date.parse(s)||0
function parsed(s:string|undefined,empty:any={}){
  return s?JSON.parse(s):empty
}
function part(id:string){
  ensure(typeof id==='string'&&/^[a-zA-Z0-9_-]+$/.test(id),'不支持的旧文件编号')
  return id
}
const scope=(r:Row)=>r.lead_id||r.project_id
async function digest(path:string){
  const h=createHash('sha256')
  for await(const chunk of createReadStream(path))h.update(chunk)
  return h.digest('hex')
}
// Input is a 2.9.44 backup. Do not upgrade it or open it as a live target.
// The entire target remains unpublished until all rows and files pass reconciliation.
export async function import44(source:string,dest:string){
  const root=realpathSync(dirname(source))
  const output=resolve(dest)
  ensure(!existsSync(output)&&!inside(root,output),'目标必须是备份目录外的新目录')
  const db=new DatabaseSync(source,{readOnly:true})
  const stage=output+'-staging-'+uid()
  const stats:Record<string,number>={}
  const gaps:Record<string,string[]>={}
  const gap=(type:string,id:string)=>{(gaps[type]??=[]).push(id)}
  let store:Store|undefined
  try{
    db.exec('PRAGMA query_only=on;PRAGMA trusted_schema=off;BEGIN')
    ensure(db.prepare('PRAGMA quick_check').get()?.quick_check==='ok','旧账本完整性检查失败')
    const setting=(key:string)=>parsed(db.prepare('SELECT value_json FROM setting WHERE key=? ORDER BY rowid DESC LIMIT 1').get(key)?.value_json as string)
    ensure(setting('schema_version')===73,'只接受 2.9.44 的 v73 账本')
    const sql=(statement:string)=>db.prepare(statement).iterate() as Iterable<Row>
    const tables=[...sql("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    for(const table of tables){
      ensure(/^\w+$/.test(table.name),'未知的数据表名称')
      stats[table.name]=Number(db.prepare('SELECT count(*) AS n FROM "'+table.name+'"').get()!.n)
    }
    store=new Store(join(stage,'host.db'))
    const s=store,hub=new Hub(s)
    const identities=setting('project_identities_v1')
    const machines=new Map([...sql('SELECT id,uid FROM machine')].map(r=>[r.id,r.uid]))
    const contexts=new Map([...sql('SELECT * FROM router_context ORDER BY created_at,id')].map(r=>[r.segment_id,r]))
    s.write(()=>{
      for(const p of sql('SELECT * FROM project')){
        const entry:Project={id:p.id,name:p.name,order:p.sort_order,icon:identities[p.id]?.value,
          machines:parsed(p.machines_json,[]),group:p.category??undefined,archived:!!p.archived_at,chat:!p.paused_at}
        s.put('project',p.id,entry)
      }
      for(const c of sql('SELECT * FROM project_lead')){
        s.need('project',c.project_id)
        s.put<Project>('project',c.id,{id:c.id,parent:c.project_id,name:c.name,note:c.charter,
          chat:!c.paused_at,order:c.sort_order,archived:c.state==='retired'},c.project_id)
      }
      for(const row of sql('SELECT * FROM router_segment ORDER BY seq')){
        const project=scope(row)
        const context=contexts.get(row.id)
        const launch=parsed(context?.launch_json)
        const cwd=launch.router_cwd?.path??launch.code_dir??''
        const node=context?.host_machine_uid??launch.native_machine_uid??''
        const driver=launch.executor??''
        const ref=context?.session_ref
        const t:Topic={id:row.id,project,node,driver,cwd,updated:time(row.created_at),settings:{},name:'话题 '+row.seq}
        const linked=ref&&cwd&&node&&driver&&launch.machine_id&&machines.get(launch.machine_id)===node&&
          launch.privilege_domain==='trusted'&&launch.execution_origin==='owner'&&launch.native_profile&&launch.local_access==='controller'&&!context?.credential_ref
        if(linked&&context?.state==='open')t.thread=ref
        else{
          gap('unboundTopics',row.id)
          if(ref)s.put('priorThread',row.id,{ref,node,cwd,driver},project)
          t.node=''
        }
        s.put('topic',row.id,t,project)
        s.put<Work>('work',row.id,{id:row.id,topic:row.id,name:t.name,project,state:row.closed_at?'done':'open',notes:[],version:0,at:t.updated},project)
      }
      const notes=new Map<string,Work>()
      for(const row of sql('SELECT * FROM message ORDER BY at,id')){
        if(!row.segment_id){gap('messagesWithoutTopic',row.id);continue}
        const topic=s.need<Topic>('topic',row.segment_id)
        ensure(topic.project===scope(row),'历史消息与话题项目不一致')
        const input=row.direction==='in'
        const entry={id:row.id,type:input?'user':row.final?'answer':'progress',text:row.text,state:row.state,
          turn:row.id,detail:{channel:row.channel,legacy:true,files:parsed(row.attachments_json,[])}}
        s.db.prepare('INSERT INTO events(topic,time,data,source) VALUES(?,?,?,?)').run(topic.id,time(row.at),JSON.stringify(entry),'history:'+row.id)
        if(input){
          s.put('receipt',row.id,{id:row.id,topic:topic.id,state:row.state||'unconfirmed',at:time(row.at)},topic.id)
          if(['console','wecom','weixin'].includes(row.channel)){
            const w=notes.get(topic.id)??s.need<Work>('work',topic.id)
            if(!w.notes.length && row.text)topic.name=w.name=row.text.slice(0,60)
            w.notes.push({id:row.id,kind:'request',text:row.text,by:row.channel,at:time(row.at)})
            w.at=time(row.at);w.version++
            notes.set(w.id,w)
          }
        }
        topic.updated=time(row.at)
        s.put('topic',topic.id,topic,topic.project)
      }
      for(const w of notes.values())s.put('work',w.id,w,w.project)
      for(const row of sql('SELECT * FROM task')){
        const project=scope(row)
        if(!project){gap('unassignedTasks',row.id);continue}
        const at=time(row.created_at)
        s.put<Work>('work',row.id,{id:row.id,name:row.title,project,version:1,at,
          state:row.closed_at?'done':'paused',notes:[{id:row.id,kind:'request',text:row.goal,at,by:row.created_by}]},project)
        s.put('taskSource',row.id,{state:row.state,revision:row.revision,goal:row.goal,scope:row.scope,acceptance:row.acceptance},project)
      }
      for(const row of sql('SELECT * FROM trigger_rule WHERE deleted_at IS NULL')){
        const project=scope(row),params=parsed(row.params_json),run=params.execution
        const rule:Rule={id:row.id,project,title:row.name,text:row.instruction,work:run?.work_id,
          mode:run?.mode,binding:'',enabled:false,next:null,missed:row.missed==='skip'?'skip':'once',
          tz:params.schedule?.zone||'UTC',cron:params.schedule?.expression,error:'历史规则未启用，请核对时间和接收位置'}
        s.put('rule',row.id,rule,project)
        gap('suspendedRules',row.id)
      }
      for(const row of sql('SELECT id,name FROM wiki_vault'))gap('gitCheckoutRequired',row.id)
      for(const row of sql('SELECT id FROM skill_source'))gap('skillSourceRequired',row.id)
      for(const row of sql("SELECT id FROM approval WHERE state='open'"))gap('priorApprovals',row.id)
    })
    mkdirSync(join(stage,'files'),{mode:0o700})
    for(const row of sql('SELECT * FROM project_file')){
      const path=join(root,'projects',part(row.project_id),'files',part(row.id))
      if(!existsSync(path)){gap('missingFiles',row.id);continue}
      ensure(inside(root,realpathSync(path))&&lstatSync(path).isFile(),'附件路径无效')
      const target=join(stage,'files',row.id)
      copyFileSync(path,target,constants.COPYFILE_EXCL)
      ensure(lstatSync(target).size===row.size&&await digest(target)===row.sha256,'附件内容校验失败')
      s.put('file',row.id,{path:row.id,name:row.name,project:row.project_id,size:row.size,mime:row.mime},row.project_id)
    }
    const result={stats,gaps,topics:s.list('topic').length,projects:s.list('project').length,work:s.list('work').length,entries:hub.seq}
    ensure(result.projects===stats.project+stats.project_lead&&result.topics===stats.router_segment,'项目或话题数量不一致')
    ensure(result.entries+(gaps.messagesWithoutTopic?.length??0)===stats.message,'消息数量不一致')
    ensure(!s.list('out').length,'导入不能触发执行')
    s.put('migration','v73',result)
    store.close();store=undefined
    renameSync(stage,output)
    return result
  }finally{store?.close();db.close()}
}
