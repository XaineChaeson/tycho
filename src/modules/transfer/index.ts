import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat,mkdir,mkdtemp,open,realpath,rm,writeFile} from 'node:fs/promises'
import {dirname,isAbsolute,join,relative,resolve} from 'node:path'
import {ensure,Fault} from '../../contracts/errors.ts'

type Change={path:string,index:string,work:string}
type IndexEdit={path:string,mode:string,oid:string}
type Digest={sha256:string,bytes:number}
type Overlay=Digest & {path:string,deleted:boolean,executable:boolean}
export type Manifest={
  version:1,head:string,branch:string|null,files:string[],omitted:number,staged:number,unstaged:number,bytes:number,
  pack:Digest,index:IndexEdit[],work:Overlay[]
}
export type Snapshot={id:string,manifest:Manifest,data:string[]}

const MiB=1024*1024, maximum=64*MiB
const hash=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex')
const describe=(data:Buffer)=>({sha256:hash(data),bytes:data.length})
const decode=(b:Buffer)=>new TextDecoder('utf8',{fatal:true}).decode(b)
const paths=(b:Buffer)=>decode(b).split('\0').filter(Boolean)
const missing=(path:string)=>'无法传输 '+path+'，请检查文件类型、链接或路径。'
function filename(path:string) {
  ensure(typeof path==='string'&&path.length<=1024,'文件名过长')
  const parts=path.split('/')
  ensure(parts.every(p=>p&&p!=='.'&&p!=='..'&&!/[\\:*?"<>|\x00-\x1f]|[. ]$/.test(p)
    &&!/^(\.git|git~\d+|con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)),missing(path))
  return path
}
function validateFiles(files:string[]) {
  ensure(Array.isArray(files)&&files.length<=128,'最多选择 128 个额外文件。')
  const seen=new Set(files.map(f=>filename(f).normalize().toLowerCase()))
  ensure(seen.size===files.length,'同名文件无法区分。')
}
async function directory(dir:string) {
  const path=await realpath(dir)
  const stat=await lstat(dir)
  ensure(isAbsolute(dir)&&stat.isDirectory()&&!stat.isSymbolicLink()&&relative(resolve(dir),path)==='','请使用已登记的真实目录。')
  return path
}

// All operations are local, no filters from machine-level config, no network,
// no implicit fetch and no user hooks on the receiving machine.
function git(cwd:string,args:string[],input?:string|Buffer,limit=maximum) {
  const env=Object.fromEntries(['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR','PATHEXT'].map(k=>[k,process.env[k]]))
  return new Promise<Buffer>((ok,fail)=>{
    const child=execFile('git',[
      '-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.autocrlf=false',
      '-c','core.protectNTFS=true','-c','core.symlinks=false','--no-replace-objects','--literal-pathspecs',...args
    ],{cwd,env:{...env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'',
      GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'},encoding:'buffer',windowsHide:true,
      timeout:60_000,maxBuffer:limit},(e,out)=>{
      if(!e)return ok(out)
      const tooLarge=(e as NodeJS.ErrnoException).code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      fail(new Fault(tooLarge?'工作区超过传输限制，请减少选择或使用独立 Git 仓库。':
        'Git '+args[0]+' 未完成，请确认工作目录和仓库状态。',tooLarge?413:409))
    })
    child.stdin?.on('error',()=>{})
    child.stdin?.end(input)
  })
}

async function repository(root:string) {
  const marker=await lstat(join(root,'.git')).catch(()=>null)
  ensure(marker&&(marker.isDirectory()||marker.isFile())&&!marker.isSymbolicLink(),'请选择完整 Git 仓库的根目录。')
}
export async function activity(cwd:string) {
  const root=await directory(cwd)
  await repository(root)
  return statusOf(root)
}
async function statusOf(root:string) {
  const [info,status]=await Promise.all([
    git(root,['rev-parse','--show-toplevel','HEAD','--abbrev-ref','HEAD','--is-shallow-repository']),
    git(root,['status','--porcelain=v1','-z','--untracked-files=all','--no-renames'],undefined,MiB)
  ])
  const [base,head,name,shallow]=decode(info).trimEnd().split(/\r?\n/)
  ensure(relative(root,base)===''&&name,'请选择完整 Git 仓库的根目录。')
  const files:Change[]=paths(status).map(line=>({path:line.slice(3),index:line[0],work:line[1]}))
  return {head,branch:name==='HEAD'?null:name,shallow:shallow==='true',files}
}

async function read(root:string,path:string,remaining:number) {
  let file=root
  for(const part of filename(path).split('/')){
    file=join(file,part)
    const s=await lstat(file)
    ensure(!s.isSymbolicLink()&&(file===join(root,path)?s.isFile():s.isDirectory()),missing(path))
  }
  const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try{
    const info=await handle.stat()
    ensure(info.isFile()&&info.nlink===1&&relative(file,await realpath(file))==='',missing(path))
    ensure(info.size<=remaining,'文件过大，请减少选择。',413)
    const data=Buffer.alloc(info.size)
    let offset=0
    while(offset<data.length){
      const r=await handle.read(data,offset,data.length-offset)
      ensure(r.bytesRead,'文件在读取期间发生变化。',409)
      offset+=r.bytesRead
    }
    const after=await handle.stat()
    ensure(after.size===info.size&&after.mtimeMs===info.mtimeMs,'文件在读取期间发生变化。',409)
    return {data,executable:process.platform!=='win32'&&!!(info.mode&0o111)}
  }finally{await handle.close()}
}

async function tracked(root:string) {
  const index=new Map<string,IndexEdit>(),unique=new Set<string>()
  for(const line of paths(await git(root,['ls-files','-v','--stage','-z']))){
    const match=/^H (100644|100755) ([0-9a-f]+) 0\t(.+)$/.exec(line)
    ensure(match,'请先处理索引冲突、符号链接、子模块或被隐藏的更改。')
    const [,mode,oid,path]=match
    const normalized=filename(path).normalize().toLowerCase()
    ensure(!unique.has(normalized),'不同系统无法区分目录中的重名文件。')
    unique.add(normalized)
    index.set(path,{path,mode,oid})
  }
  return index
}

async function collect(root:string,files:string[],limit:number) {
  await repository(root)
  const [status,entries]=await Promise.all([statusOf(root),tracked(root)])
  ensure(!status.shallow,'浅仓库缺少历史，请先补全历史。')
  const index:IndexEdit[]=[],work:Overlay[]=[],data:Buffer[]=[]
  let bytes=0,omitted=0
  const wanted=new Set(files)
  for(const {path,index:x,work:y} of status.files) {
    if(x==='?'){
      if(!wanted.delete(path)){omitted++;continue}
    }else if(x!==' '){
      const entry=entries.get(path)
      ensure(entry||x==='D','无法识别暂存状态。')
      index.push(entry??{path:filename(path),mode:'0',oid:'0'.repeat(status.head.length)})
    }
    if(y===' ')continue
    const overlay=y==='D'?{data:Buffer.alloc(0),executable:false}:await read(root,path,limit-bytes)
    const {data:body,executable}=overlay
    data.push(body)
    bytes+=body.length
    work.push({path,deleted:y==='D',executable,...describe(body)})
  }
  ensure(!wanted.size,'只能勾选当前仓库内未忽略的未跟踪文件。')
  return {head:status.head,branch:status.branch,index,work,data,omitted,bytes}
}

function syncState(a:Pick<Manifest,'head'|'branch'|'index'|'work'>,b:Pick<Manifest,'head'|'branch'|'index'|'work'>){
  return a.head===b.head&&a.branch===b.branch&&JSON.stringify(a.index)===JSON.stringify(b.index)
    &&JSON.stringify(a.work)===JSON.stringify(b.work)
}
const checkSize=(n:number,limit:number)=>ensure(Number.isSafeInteger(limit)&&limit>0&&limit<=maximum&&n<=limit,'工作区副本超过大小限制。',413)
function identify(m:Manifest) {
  const json=JSON.stringify(m)
  ensure(Buffer.byteLength(json)<=MiB,'移交清单过大。',413)
  return hash(json)
}

export async function capture(cwd:string,files:string[]=[],limit=maximum):Promise<Snapshot> {
  checkSize(0,limit)
  validateFiles(files)
  const root=await directory(cwd)
  const selected=[...files].sort()
  const state=await collect(root,selected,limit)
  const {head,branch,index,work,data,omitted}=state
  // Pack the selected commit and its ancestors only, plus index-only blobs.
  // No remotes, auth data, config, stash, reflog or ignored files are copied.
  const objects=[head,...index.filter(e=>e.mode!=='0').map(e=>e.oid)]
  checkSize(state.bytes+1,limit)
  const pack=await git(root,['pack-objects','--revs','--stdout','--quiet','--threads=1'],objects.join('\n')+'\n',limit-state.bytes)
  const manifest:Manifest={version:1,head,branch,index,work,files:selected,pack:describe(pack),omitted,
    staged:index.length,unstaged:work.length-files.length,bytes:state.bytes+pack.length}
  const id=identify(manifest)
  ensure(syncState(manifest,await collect(root,selected,limit)),'采集期间工作区发生了变化，请重新确认。',409)
  return {id,manifest,data:[pack,...data].map(b=>b.toString('base64'))}
}

export async function verify(cwd:string,m:Manifest,limit=maximum):Promise<boolean> {
  validateFiles(m.files)
  const state=await collect(await directory(cwd),m.files,limit)
  return syncState(m,state)
}

function unpack(snapshot:Snapshot,id:string,limit:number) {
  const {manifest:m,data}=snapshot
  ensure(m.version===1&&id===snapshot.id&&identify(m)===id,'传输清单与确认版本不符。')
  checkSize(m.bytes,limit)
  validateFiles(m.files)
  ensure(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(m.head),'提交号无效。')
  ensure(data.length===m.work.length+1&&m.staged===m.index.length&&m.unstaged===m.work.length-m.files.length,'移交清单不完整。')
  for(const e of m.index){
    filename(e.path)
    ensure(['100644','100755','0'].includes(e.mode)&&/^[a-f0-9]+$/.test(e.oid)&&e.oid.length===m.head.length,'索引项无效。')
  }
  let total=0
  const bytes=[m.pack,...m.work].map(({bytes,sha256},i)=>{
    ensure(Number.isSafeInteger(bytes)&&bytes>=0&&typeof data[i]==='string'&&data[i].length===4*Math.ceil(bytes/3),'移交数据长度不符。')
    total+=bytes
    checkSize(total,limit)
    const raw=Buffer.from(data[i],'base64')
    ensure(raw.length===bytes&&hash(raw)===sha256,'移交数据校验失败。')
    return raw
  })
  ensure(total===m.bytes,'移交大小不符。')
  return bytes
}

export async function prepare(landing:string,snapshot:Snapshot,expectedId:string,limit=maximum) {
  const m=snapshot.manifest
  const [pack,...parts]=unpack(snapshot,expectedId,limit)
  const parent=await directory(landing)
  const dest=await mkdtemp(join(parent,'tycho-'))
  const run=(...args:string[])=>git(dest,args)
  try{
    const format=m.head.length===64?'sha256':'sha1'
    await run('init','-q','--template=','--object-format='+format)
    await git(dest,['index-pack','--stdin','--strict','--max-input-size='+limit],pack)
    await run('cat-file','-e',m.head+'^{commit}')
    if(m.branch!==null) {
      ensure(typeof m.branch==='string'&&!m.branch.startsWith('-'),'分支无效。')
      await run('check-ref-format','--branch',m.branch)
      await run('symbolic-ref','HEAD','refs/heads/'+m.branch)
    }
    await run('update-ref',...m.branch===null?['--no-deref']:[],'HEAD',m.head)
    await run('read-tree',m.head)
    if(m.index.length)await git(dest,['update-index','-z','--index-info'],
      m.index.map(e=>e.mode+' '+e.oid+'\t'+e.path+'\0').join(''))
    const index=await tracked(dest)
    // Deleted and modified files are deliberately absent from checkout. Every
    // byte written subsequently goes to a newly created file inside this copy.
    const excluded=new Set(m.work.map(e=>filename(e.path)))
    const materialize=[...index.keys()].filter(f=>!excluded.has(f))
    if(materialize.length)await git(dest,['checkout-index','-z','--stdin'],materialize.join('\0')+'\0')
    for(const [i,overlay] of m.work.entries())if(!overlay.deleted){
      const out=join(dest,overlay.path)
      await mkdir(dirname(out),{recursive:true,mode:0o700})
      ensure(relative(dirname(out),await realpath(dirname(out)))==='',missing(overlay.path))
      await writeFile(out,parts[i],{flag:'wx',mode:overlay.executable?0o700:0o600})
    }
    ensure(await verify(dest,m,limit),'目标副本与已确认的工作区不同，未启用。',409)
    return {path:dest,id:expectedId}
  }catch(e){
    // Only the private directory created by this invocation may be cleaned up.
    if(dirname(dest)===parent)await rm(dest,{recursive:true,force:true,maxRetries:4}).catch(()=>{})
    throw e
  }
}
