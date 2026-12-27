import {execFile} from 'node:child_process'
import {createHash,randomBytes} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat,mkdir,mkdtemp,open,readFile,realpath,rename,rmdir,rm,writeFile} from 'node:fs/promises'
import {dirname,isAbsolute,join,relative,resolve} from 'node:path'
import {ensure,Fault} from '../../contracts/errors.ts'
import {inside} from '../../util/path.ts'

type Change={path:string,index:string,work:string}
type IndexEdit={path:string,mode:string,oid:string}
type Digest={sha256:string,bytes:number}
type Overlay=Digest & {path:string,deleted:boolean,executable:boolean}
export type WithheldEntry={path:string,reason:string}
export type Manifest={
  version:1,head:string,branch:string|null,files:string[],omitted:number,staged:number,unstaged:number,bytes:number,
  pack:Digest,index:IndexEdit[],work:Overlay[],withheld?:WithheldEntry[]
}
export type Snapshot={id:string,manifest:Manifest,data:string[]}
export type PrepareSnapshot=Snapshot & {inPlace?:'reuse'|'handback',targetPath?:string,baseDigest?:string}
export type WorkspaceStatus={
  branch:string|null,head:string,detached:boolean,
  staged:string[],unstaged:string[],untracked:string[],withheld:WithheldEntry[],
  clean:boolean,digest:string
}
export type ActivityResult=WorkspaceStatus & {shallow:boolean,files:Change[],snapshotId?:string}
type SnapshotMarker={snapshotId:string,stateDigest:string}

const MiB=1024*1024, maximum=64*MiB
const SNAPSHOT_MARKER='tycho-snapshot.json'
const BLOAT_DIRS=new Set(['node_modules','.venv','__pycache__'])
const hash=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex')
const describe=(data:Buffer)=>({sha256:hash(data),bytes:data.length})
const decode=(b:Buffer)=>new TextDecoder('utf8',{fatal:true}).decode(b)
const paths=(b:Buffer)=>decode(b).split('\0').filter(Boolean)
const missing=(path:string)=>'无法传输 '+path+'，请检查文件类型、链接或路径。'

export function classifyWithheld(relPath:string):{reason:string,hardBlocked:boolean}|null {
  const parts=relPath.split('/').map(p=>p.toLowerCase()), base=parts[parts.length-1]??''
  if(parts.some(seg=>BLOAT_DIRS.has(seg)))return {reason:'dependency_bloat',hardBlocked:false}
  if(parts.slice(0,-1).includes('secrets')||base==='secrets'||base==='.env'||base.startsWith('.env.')
    ||base.endsWith('.pem')||base.endsWith('.key')||base.startsWith('id_rsa')||base.startsWith('id_ed25519')
    ||base==='.npmrc'||base.startsWith('credentials'))return {reason:'protected_secret',hardBlocked:true}
  return null
}

function filename(path:string) {
  ensure(typeof path==='string'&&path.length<=1024,'文件名过长')
  const parts=path.split('/')
  ensure(parts.every(p=>p&&p!=='.'&&p!=='..'&&!/[\\:*?"<>|\x00-\x1f]|[. ]$/.test(p)
    &&!/^(\.git|git~\d+|con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)),missing(path))
  return path
}
function validateFiles(files:string[]) {
  ensure(Array.isArray(files)&&files.length<=128,'最多选择 128 个额外文件。')
  const seen=new Set<string>()
  for(const f of files){
    const safe=filename(f)
    const withheld=classifyWithheld(safe)
    ensure(!withheld?.hardBlocked,'禁止传输受保护的密钥或敏感文件：'+safe,403,'PROTECTED_FILE_BLOCKED')
    seen.add(safe.normalize().toLowerCase())
  }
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

export function computeWorkspaceDigest(state:Pick<Manifest,'head'|'branch'|'index'|'work'>):string {
  return hash(JSON.stringify({head:state.head,branch:state.branch,index:state.index,work:state.work}))
}

async function gitDirIfFolder(root:string):Promise<string|undefined> {
  const gitPath=join(root,'.git'), st=await lstat(gitPath).catch(()=>null)
  return st&&st.isDirectory()&&!st.isSymbolicLink()?gitPath:undefined
}

async function readSnapshotMarker(root:string):Promise<SnapshotMarker|undefined> {
  const dir=await gitDirIfFolder(root)
  if(!dir)return undefined
  try{
    const p=JSON.parse(await readFile(join(dir,SNAPSHOT_MARKER),'utf8')) as Partial<SnapshotMarker>
    if(typeof p.snapshotId==='string'&&typeof p.stateDigest==='string')return {snapshotId:p.snapshotId,stateDigest:p.stateDigest}
  }catch{}
  return undefined
}

async function writeSnapshotMarker(root:string,marker:SnapshotMarker):Promise<void> {
  const dir=await gitDirIfFolder(root)
  if(!dir)return
  const tmp=join(dir,'.tmp-'+randomBytes(6).toString('hex'))
  try{await writeFile(tmp,JSON.stringify(marker),'utf8');await rename(tmp,join(dir,SNAPSHOT_MARKER))}
  catch{await rm(tmp,{force:true}).catch(()=>{})}
}

async function inspectWorkspace(root:string):Promise<ActivityResult> {
  const status=await statusOf(root)
  const staged:string[]=[],unstaged:string[]=[],untracked:string[]=[],withheld:WithheldEntry[]=[],visible:Change[]=[]
  for(const item of status.files){
    if(item.index==='?'){
      const w=classifyWithheld(item.path)
      if(w){withheld.push({path:item.path,reason:w.reason});continue}
      untracked.push(item.path);visible.push(item);continue
    }
    if(item.index!==' ')staged.push(item.path)
    if(item.work!==' ')unstaged.push(item.path)
    visible.push(item)
  }
  staged.sort();unstaged.sort();untracked.sort();withheld.sort((a,b)=>a.path.localeCompare(b.path))
  const indexEdits:IndexEdit[]=[],workOverlays:Overlay[]=[]
  const entries=staged.length?await tracked(root).catch(()=>new Map<string,IndexEdit>()):new Map<string,IndexEdit>()
  for(const item of visible){
    if(item.index!==' '&&item.index!=='?'){
      indexEdits.push(entries.get(item.path)??{path:item.path,mode:'0',oid:'0'.repeat(status.head.length)})
    }
    if(item.work===' ')continue
    if(item.work==='D'){workOverlays.push({path:item.path,deleted:true,executable:false,...describe(Buffer.alloc(0))});continue}
    try{const {data,executable}=await read(root,item.path,maximum);workOverlays.push({path:item.path,deleted:false,executable,...describe(data)})}
    catch{workOverlays.push({path:item.path,deleted:false,executable:false,sha256:'unreadable',bytes:-1})}
  }
  const digest=computeWorkspaceDigest({head:status.head,branch:status.branch,index:indexEdits,work:workOverlays})
  const marker=await readSnapshotMarker(root)
  const snapshotId=marker&&marker.stateDigest===digest?marker.snapshotId:undefined
  return {
    head:status.head,branch:status.branch,detached:status.branch===null,shallow:status.shallow,files:visible,
    staged,unstaged,untracked,withheld,clean:staged.length===0&&unstaged.length===0&&untracked.length===0,digest,
    ...(snapshotId?{snapshotId}:{}),
  }
}

export async function activity(cwd:string):Promise<ActivityResult> {
  const root=await directory(cwd);await repository(root);return inspectWorkspace(root)
}

export async function workspaceStatus(cwd:string):Promise<WorkspaceStatus> {
  const {branch,head,detached,staged,unstaged,untracked,withheld,clean,digest}=await activity(cwd)
  return {branch,head,detached,staged,unstaged,untracked,withheld,clean,digest}
}

export async function verifyCopyClean(cwd:string,expectedHash?:string):Promise<boolean> {
  try{
    const status=await activity(cwd)
    if(expectedHash!==undefined)return status.digest===expectedHash||status.snapshotId===expectedHash
    return status.clean
  }catch{return false}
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

async function collect(root:string,files:string[],limit:number,extraWithheld:WithheldEntry[]=[]) {
  await repository(root)
  const [status,entries]=await Promise.all([statusOf(root),tracked(root)])
  ensure(!status.shallow,'浅仓库缺少历史，请先补全历史。')
  const index:IndexEdit[]=[],work:Overlay[]=[],data:Buffer[]=[]
  const withheldMap=new Map<string,string>(extraWithheld.map(w=>[w.path,w.reason]))
  let bytes=0,omitted=0
  const wanted=new Set(files)
  for(const {path,index:x,work:y} of status.files) {
    if(x==='?'){
      const w=classifyWithheld(path)
      if(w){
        withheldMap.set(path,w.reason)
        omitted++
        continue
      }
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
  const withheld=[...withheldMap.entries()].map(([path,reason])=>({path,reason})).sort((a,b)=>a.path.localeCompare(b.path))
  return {head:status.head,branch:status.branch,index,work,data,omitted,bytes,withheld}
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
  const extraWithheld:WithheldEntry[]=[]
  const selected:string[]=[]
  for(const f of files){
    const w=classifyWithheld(f)
    if(w)extraWithheld.push({path:f,reason:w.reason})
    else selected.push(f)
  }
  selected.sort()
  const state=await collect(root,selected,limit,extraWithheld)
  const {head,branch,index,work,data,omitted,withheld}=state
  // Pack the selected commit and its ancestors only, plus index-only blobs.
  // No remotes, auth data, config, stash, reflog or ignored files are copied.
  const objects=[head,...index.filter(e=>e.mode!=='0').map(e=>e.oid)]
  checkSize(state.bytes+1,limit)
  const pack=await git(root,['pack-objects','--revs','--stdout','--quiet','--threads=1'],objects.join('\n')+'\n',limit-state.bytes)
  const manifest:Manifest={version:1,head,branch,index,work,files:selected,pack:describe(pack),omitted,
    staged:index.length,unstaged:work.length-selected.length,bytes:state.bytes+pack.length,withheld}
  const id=identify(manifest)
  ensure(syncState(manifest,await collect(root,selected,limit,extraWithheld)),'采集期间工作区发生了变化，请重新确认。',409)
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
  ensure(m.withheld===undefined||(Array.isArray(m.withheld)&&m.withheld.every(
    w=>w&&typeof w.path==='string'&&typeof w.reason==='string'
  )),'受限文件清单无效。')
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

async function assertSafeParent(root:string,relPath:string):Promise<string> {
  let dir=root
  for(const part of filename(relPath).split('/').slice(0,-1)){
    dir=join(dir,part);await mkdir(dir,{recursive:true,mode:0o700})
    const st=await lstat(dir);ensure(!st.isSymbolicLink()&&st.isDirectory(),missing(relPath))
  }
  ensure(relative(dir,await realpath(dir))==='',missing(relPath))
  return join(root,relPath)
}

async function removeFileSafe(root:string,relPath:string):Promise<void> {
  let cur=root
  for(const part of filename(relPath).split('/').slice(0,-1)){
    cur=join(cur,part);const st=await lstat(cur).catch(()=>null)
    if(!st)return;ensure(!st.isSymbolicLink()&&st.isDirectory(),missing(relPath))
  }
  const target=join(root,relPath), st=await lstat(target).catch(()=>null)
  if(!st)return;ensure(!st.isSymbolicLink()&&st.isFile(),missing(relPath))
  await rm(target,{force:true})
  for(let p=dirname(target);p!==root&&relative(root,p)!=='';p=dirname(p)){try{await rmdir(p)}catch{break}}
}

async function writeOverlayInPlace(root:string,relPath:string,bytes:Buffer,executable:boolean):Promise<void> {
  const out=await assertSafeParent(root,relPath), existing=await lstat(out).catch(()=>null)
  if(existing)ensure(!existing.isSymbolicLink()&&existing.isFile()&&existing.nlink===1,missing(relPath))
  const tmp=join(dirname(out),'.tycho-ov-'+randomBytes(6).toString('hex'))
  try{await writeFile(tmp,bytes,{flag:'wx',mode:executable?0o700:0o600});await rename(tmp,out)}
  catch(err){await rm(tmp,{force:true}).catch(()=>{});throw err}
}

async function applyPackAndIndex(dest:string,m:Manifest,pack:Buffer,limit:number) {
  const run=(...args:string[])=>git(dest,args)
  await git(dest,['index-pack','--stdin','--strict','--max-input-size='+limit],pack)
  await run('cat-file','-e',m.head+'^{commit}')
  if(m.branch!==null){
    ensure(typeof m.branch==='string'&&!m.branch.startsWith('-'),'分支无效。')
    await run('check-ref-format','--branch',m.branch)
    await run('symbolic-ref','HEAD','refs/heads/'+m.branch)
  }
  await run('update-ref',...m.branch===null?['--no-deref']:[],'HEAD',m.head)
  await run('read-tree',m.head)
  if(m.index.length)await git(dest,['update-index','-z','--index-info'],
    m.index.map(e=>e.mode+' '+e.oid+'\t'+e.path+'\0').join(''))
  return tracked(dest)
}

async function applySnapshotInPlace(landing:string,snapshot:PrepareSnapshot,expectedId:string,limit:number) {
  const m=snapshot.manifest
  const [pack,...parts]=unpack(snapshot,expectedId,limit)
  const parent=await directory(landing)
  let dest=parent
  if(snapshot.targetPath){
    dest=await directory(snapshot.targetPath)
    ensure(inside(parent,dest),'复用目录超出已登记根目录。',403)
  }
  await repository(dest)
  const current=await inspectWorkspace(dest)
  const targetDigest=computeWorkspaceDigest(m)
  const allowedClean=current.clean||current.digest===targetDigest||(Boolean(snapshot.baseDigest)&&current.digest===snapshot.baseDigest)
  ensure(allowedClean,'目标目录存在未提交的本地改动，拒绝覆盖。',409,'TARGET_DIRTY')
  if(current.digest===targetDigest){
    ensure(await verify(dest,m,limit),'目标副本与已确认的工作区不同，未启用。',409)
    await writeSnapshotMarker(dest,{snapshotId:expectedId,stateDigest:targetDigest})
    return {path:dest,id:expectedId,reused:true}
  }
  const repoFormat=decode(await git(dest,['rev-parse','--show-object-format'])).trim()
  ensure(repoFormat===(m.head.length===64?'sha256':'sha1'),'目标仓库对象格式与快照不匹配。',409)

  const oldTracked=await tracked(dest)
  const newIndex=await applyPackAndIndex(dest,m,pack,limit)
  const overlayMap=new Map(m.work.map((o,i)=>[filename(o.path),{overlay:o,bytes:parts[i]}]))

  for(const oldPath of new Set([...oldTracked.keys(),...current.untracked])){
    const ov=overlayMap.get(oldPath)
    if(!newIndex.has(oldPath)&&(!ov||ov.overlay.deleted))await removeFileSafe(dest,oldPath)
  }
  for(const [path,{overlay}] of overlayMap){
    if(overlay.deleted)await removeFileSafe(dest,path)
  }
  const materialize=[...newIndex.keys()].filter(f=>!overlayMap.has(f))
  if(materialize.length)await git(dest,['checkout-index','-f','-z','--stdin'],materialize.join('\0')+'\0')
  for(const [path,{overlay,bytes}] of overlayMap){
    if(!overlay.deleted)await writeOverlayInPlace(dest,path,bytes,overlay.executable)
  }
  ensure(await verify(dest,m,limit),'目标副本与已确认的工作区不同，未启用。',409)
  await writeSnapshotMarker(dest,{snapshotId:expectedId,stateDigest:targetDigest})
  return {path:dest,id:expectedId,reused:true}
}

export async function prepare(landing:string,snapshot:PrepareSnapshot,expectedId:string,limit=maximum) {
  if(snapshot.inPlace==='reuse'||snapshot.inPlace==='handback'){
    return applySnapshotInPlace(landing,snapshot,expectedId,limit)
  }
  const m=snapshot.manifest
  const [pack,...parts]=unpack(snapshot,expectedId,limit)
  const parent=await directory(landing)
  const dest=await mkdtemp(join(parent,'tycho-'))
  try{
    const format=m.head.length===64?'sha256':'sha1'
    await git(dest,['init','-q','--template=','--object-format='+format])
    const index=await applyPackAndIndex(dest,m,pack,limit)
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
    await writeSnapshotMarker(dest,{snapshotId:expectedId,stateDigest:computeWorkspaceDigest(m)})
    return {path:dest,id:expectedId}
  }catch(e){
    // Only the private directory created by this invocation may be cleaned up.
    if(dirname(dest)===parent)await rm(dest,{recursive:true,force:true,maxRetries:4}).catch(()=>{})
    throw e
  }
}
