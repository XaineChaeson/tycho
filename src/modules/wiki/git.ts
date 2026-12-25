import { execFile } from 'node:child_process'
import { lstat,mkdir,mkdtemp,rm } from 'node:fs/promises'
import { dirname,isAbsolute,join,resolve } from 'node:path'
import { Fault,ensure,required } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'

export type Vault={id:string,name:string,projects:string[],branch:string,remote?:string,writePrefixes?:string[]}
export type Blob={path:string,blob:string,content:string}
type Env=Record<string,string>
const inflight=new Map<string,Promise<unknown>>()

// Only one mutator per local checkout. The Git fast-forward itself also refuses
// competing filesystem edits made by the owner outside this process.
export async function exclusive<T>(path:string,work:()=>Promise<T>){
  const prior=inflight.get(path)
  const task=prior?prior.then(work,work):work()
  inflight.set(path,task)
  try{return await task}finally{if(inflight.get(path)===task)inflight.delete(path)}
}

export function location(hub:Hub,id:string) {
  ensure(/^[A-Za-z0-9_-]{1,128}$/.test(id),'知识库编号无效')
  const db=hub.store.db.location()
  ensure(db,'知识库需要持久存储')
  return join(dirname(db),'wiki',id)
}

export function command(cwd:string,args:string[],input?:string,env?:Env,optional=false) {
  return new Promise<Buffer>((done,reject)=>{
    const git=execFile('git',[
      '-c','core.autocrlf=false','-c','core.hooksPath='+join(cwd,'.git','tycho-empty-hooks'),
      '-c','user.name=Tycho','-c','user.email=tycho@localhost','-c','commit.gpgSign=false',
      '-c','core.fsmonitor=false','-c','protocol.ext.allow=never','--literal-pathspecs',...args
    ],{cwd,encoding:'buffer',windowsHide:true,timeout:60000,maxBuffer:64*1024*1024,
      env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('GIT_'))),
        GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',...env}},
    (err,out)=>{
      if(!err)return done(out)
      if(optional&&err.code===1)return done(Buffer.alloc(0))
      reject(new Fault('Git '+args[0]+' 未完成，请检查仓库、分支、文件改动和远端登录。',409))
    })
    git.stdin?.on('error',()=>{})
    git.stdin?.end(input)
  })
}
const git=async(dir:string,...args:string[])=>(await command(dir,args)).toString().trimEnd()
export const head=(dir:string)=>git(dir,'rev-parse','--verify','HEAD')
export const dirty=async(dir:string)=>!!await git(dir,'status','--porcelain=v1','--untracked-files=all')
const branch=(dir:string)=>git(dir,'symbolic-ref','--short','HEAD')

export function endpoint(remote:string) {
  ensure(!/[\x00-\x1f]/.test(remote),'仓库地址无效')
  if(isAbsolute(remote)||/^git@[\w.-]+:[\w./-]+$/.test(remote))return
  ensure(URL.canParse(remote),'请填写 Git 仓库地址，或主机上的绝对路径')
  const url=new URL(remote)
  ensure(['https:','ssh:'].includes(url.protocol)&&!url.password&&!url.search&&!url.hash&&
    (!url.username||url.protocol==='ssh:'),'请使用不含凭据的 Git 地址，通过主机 Git 登录。')
}

export async function initialize(dir:string,remote?:string,ref?:string) {
  if(remote)endpoint(remote)
  const branchName=ref||'main'
  ensure(/^[\p{L}\d_][\p{L}\d./_-]*$/u.test(branchName),'分支名无效')
  const parent=dirname(dir)
  await mkdir(parent,{recursive:true,mode:0o700})
  ensure(!(await lstat(parent)).isSymbolicLink(),'知识库根目录不能是链接')
  await mkdir(dir,{mode:0o700})
  if(remote) {
    await git(dir,'clone','--no-hardlinks','--no-recurse-submodules','--template=',...ref?['--branch',ref]:[],'--',remote,'.')
  } else await git(dir,'init','-q','--template=','-b',branchName)
  if(!(await command(dir,['rev-parse','--verify','--quiet','HEAD'],undefined,undefined,true)).length){
    await git(dir,'symbolic-ref','HEAD','refs/heads/'+branchName)
    await git(dir,'commit','--allow-empty','-qm','建立知识库')
  }
  return branch(dir)
}

export async function checkout(dir:string,v:Vault) {
  for(const path of [dirname(dir),dir,join(dir,'.git')]) {
    const info=await lstat(path).catch(()=>null)
    ensure(info?.isDirectory()&&!info.isSymbolicLink(),'知识库目录无效或被替换',409)
  }
  const [root,commit,ref]=(await git(dir,'rev-parse','--show-toplevel','HEAD','--abbrev-ref','HEAD')).split(/\r?\n/)
  ensure(resolve(root)===resolve(dir),'知识库工作目录不一致',409)
  ensure(ref===v.branch,'知识库已切换分支，请恢复已登记的分支。',409)
  return commit
}

async function clean(dir:string) {
  ensure(!await dirty(dir),'知识库存在未提交改动。请先在主机提交或另存，再同步。',409)
}

// Read immutable blobs only, never follow repository symlinks or process filters.
const cache=new Map<string,Blob[]>()
export async function snapshot(dir:string,current:string,revision?:string):Promise<{commit:string,pages:Blob[]}> {
  const commit=revision??current
  if(commit!==current){
    ensure(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit),'提交号无效')
    await git(dir,'merge-base','--is-ancestor',commit,current)
  }
  const key=dir+'@'+commit
  const cached=cache.get(key)
  if(cached)return {commit,pages:cached}
  const tree=await git(dir,'ls-tree','-r','-z','--full-tree',commit)
  const paths=tree.split('\0').flatMap(entry=>{
    const m=/^100(?:644|755) blob (\w+)\t([^\x00-\x1f]+\.md)$/iu.exec(entry)
    return m?[{path:m[2],blob:m[1]}]:[]
  })
  if(paths.length===0)return {commit,pages:[]}
  const bytes=await command(dir,['cat-file','--batch'],paths.map(p=>p.blob+'\n').join(''))
  let offset=0
  const pages=paths.map(({path,blob})=>{
    const newline=bytes.indexOf(10,offset)
    const [sha,type,n]=bytes.toString('ascii',offset,newline).split(' ')
    ensure(sha===blob&&type==='blob'&&/^\d+$/.test(n)&&bytes[newline+1+Number(n)]===10,'Git 页面读取不完整')
    offset=newline+Number(n)+2
    const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(newline+1,offset-1))
    return {path,blob,content}
  })
  if(bytes.length<=4*1024*1024){
    if(cache.size>=4)cache.delete(cache.keys().next().value!)
    cache.set(key,pages)
  }
  return {commit,pages}
}

export async function history(dir:string,path?:string) {
  const text=await git(dir,'log','--max-count=100','--format=%H%x00%aI%x00%s','HEAD','--',...path?[path]:[])
  return text.split('\n').filter(Boolean).map(line=>{
    const [commit,time,title]=line.split('\0')
    return {commit,time,title}
  })
}

// Build the commit against a private index. The working tree remains untouched
// until Git atomically locks its own index and can fast-forward the current head.
export async function save(dir:string,base:string,path:string,content:string,title:string) {
  await clean(dir)
  const scratch=await mkdtemp(join(dir,'.git','tycho-'))
  try{
    const env={GIT_INDEX_FILE:join(scratch,'index')}
    const run=async(args:string[],data?:string)=>(await command(dir,args,data,env)).toString().trim()
    const blob=await run(['hash-object','-w','--stdin'],content)
    await run(['read-tree',base])
    const existing=await run(['ls-files','--stage','--',path])
    ensure(!existing||/^100(?:644|755) /.test(existing),'页面必须是普通文件')
    const mode=existing.startsWith('100755 ')?'100755':'100644'
    await run(['update-index','--add','--cacheinfo',mode,blob,path])
    const tree=await run(['write-tree'])
    const commit=await run(['commit-tree',tree,'-p',base],title+'\n')
    await clean(dir)
    ensure(await head(dir)===base,'知识库已更新，请重新读取页面。',409)
    await git(dir,'merge','--ff-only','--no-overwrite-ignore',commit)
    ensure(await head(dir)===commit,'知识库写入未确认，请检查历史。',409)
    return {commit,blob}
  }finally{await rm(scratch,{recursive:true,force:true,maxRetries:5})}
}

export async function sync(dir:string,v:Vault) {
  ensure(v.remote,'此知识库尚未连接 Git 远端')
  ensure(await git(dir,'remote','get-url','origin')===v.remote,'远端地址已更改，请检查登记。',409)
  await clean(dir)
  const ref='refs/heads/'+v.branch
  const before=await head(dir)
  const found=await git(dir,'ls-remote','--heads','origin',ref)
  if(found) {
    await git(dir,'fetch','--no-tags','origin',ref)
    const remote=await git(dir,'rev-parse','--verify','FETCH_HEAD')
    const [localAhead,remoteAhead]=(await git(dir,'rev-list','--left-right','--count',before+'...'+remote)).split(/\s+/).map(Number)
    ensure(!localAhead||!remoteAhead,'本地和远端均有新提交。请先在主机合并冲突，双方版本均已保留。',409)
    await clean(dir)
    ensure(await head(dir)===before,'同步期间本地发生了变更，请重新同步。',409)
    if(remoteAhead)await git(dir,'merge','--ff-only','--no-overwrite-ignore',remote)
    if(!localAhead)return {commit:remote,state:remoteAhead?'pulled':'current'}
  }
  await git(dir,'push','origin',before+':'+ref)
  return {commit:before,state:'pushed'}
}
