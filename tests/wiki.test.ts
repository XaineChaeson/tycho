import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {Host} from '../src/host/server.ts'
import {route,tool} from '../src/modules/wiki/index.ts'
import {location} from '../src/modules/wiki/git.ts'

test('Wiki HTTP and MCP share Git history, conflict handling and project scope',async t=>{
  const data=await mkdtemp(join(tmpdir(),'tycho-wiki-'))
  const secret=randomUUID()
  const host=new Host({data,secret,nodes:{},routes:[route]})
  t.after(async()=>{await host.close();await rm(data,{recursive:true,force:true,maxRetries:10})})
  const url=await host.listen()
  let cookie=''
  const api=async(path:string,body?:object)=>{
    const r=await fetch(url+'/api/'+path,{method:body?'POST':'GET',body:body&&JSON.stringify(body),headers:{cookie,'X-Tycho':'1'}})
    if(!cookie)cookie=r.headers.get('set-cookie')?.split(';')[0]??''
    const response:any=await r.json()
    if(!r.ok)throw Error(response.error)
    return response
  }
  await api('login',{secret})
  const a=host.hub.project({name:'核对'}).id, b=host.hub.project({name:'回执'}).id
  const remote=join(data,'remote.git')
  execFileSync('git',['init','-q','--bare','--template=','--initial-branch=main',remote],{cwd:data,windowsHide:true})
  const register=(name:string)=>api('wiki/register',{name,remote,projects:[a,b]})
  const first=await register('共享资料')
  const vault_id=first.id
  const mcp=async(name:string,params:object,project=a):Promise<any>=>tool(host.hub,project,name,params)
  const path='projects/'+a+'/交接 记录.md'
  const meta='---\nowner: 甲\nsummary: 最初\nkeywords: [甲, 乙]\n---\n'
  const body='# 记录\n\n核对样例\n\n## My Notes\n\n保留\n'
  const args={vault_id,path,rationale:'首次写入',content:meta+body}
  const page=await mcp('write_wiki',args)
  assert.equal(page.title,'记录')
  const old=await mcp('read_wiki',{cite:page.cite})
  assert.equal(old.body,body)
  assert.equal((await mcp('search_wiki',{query:'核对'})).items.length,1)
  assert.equal((await mcp('search_wiki',{query:'核对'},b)).items.length,0)
  await assert.rejects(mcp('read_wiki',{cite:page.cite},b))
  await assert.rejects(mcp('write_wiki',{...args,path:'../outside.md'}))
  await assert.rejects(mcp('write_wiki',{...args,path:'projects/'+b+'/outside.md'}))
  const edit={...args,base_blob:old.blob}
  await assert.rejects(mcp('write_wiki',{...edit,content:'# 不保留'}),/人工锁定/)
  await assert.rejects(mcp('write_wiki',{...edit,content:args.content.replace('owner: 甲','owner: 乙')}),/身份/)
  const next='---\nsummary: 新摘要\n---\n'+body.replace('样例','更新')
  const result=await Promise.allSettled([mcp('write_wiki',{...edit,content:next}),mcp('write_wiki',{...edit,content:next+' '})])
  assert.equal(result.filter(x=>x.status==='fulfilled').length,1)
  assert.equal((await mcp('read_wiki',{cite:old.cite})).body,body)
  const pin='wiki:'+vault_id+'/'+path
  const current=await mcp('read_wiki',{cite:pin})
  assert.equal(current.owner,'甲')
  assert.equal(current.summary,'新摘要')
  const sync=(id=vault_id)=>api('wiki/sync',{vault_id:id})
  assert.equal((await sync()).state,'pushed')
  const second=await register('另一台机器')
  const deprecate=await mcp('write_wiki',{...edit,base_blob:current.blob,action:'deprecate'})
  assert.equal(deprecate.status,'deprecated')
  await sync()
  assert.equal((await sync(second.id)).state,'pulled')
  assert.equal((await mcp('list_wiki',{})).pages.length,0)
  assert.equal((await mcp('list_wiki',{include_deprecated:true})).pages.length,2)
  const local=join(location(host.hub,vault_id),path)
  await writeFile(local,'未提交的用户改动')
  await assert.rejects(sync(),/未提交/)
  assert.equal(await readFile(local,'utf8'),'未提交的用户改动')
  await writeFile(local,(await api('wiki/page?'+new URLSearchParams({project:a,cite:pin}))).content)
  const save=(id:string,content:string)=>api('wiki/page',{project:a,vault_id:id,path:'shared.md',content,rationale:'手动维护'})
  const left=await save(first.id,'# 版本一')
  const right=await save(second.id,'# 版本二')
  await sync()
  await assert.rejects(sync(second.id),/合并冲突/)
  assert.equal((await mcp('read_wiki',{cite:left.cite})).title,'版本一')
  assert.equal((await mcp('read_wiki',{cite:right.cite})).title,'版本二')
  const history=await api('wiki/history?'+new URLSearchParams({project:a,vault_id,path}))
  assert.equal(history.commits.length,3)
  await api('wiki/projects',{vault_id,projects:[b]})
  await assert.rejects(mcp('read_wiki',{cite:left.cite}))
})
