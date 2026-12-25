import { createServer } from 'node:http'
import { mkdtemp,mkdir,rm,writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NativeConfig } from '../src/contracts/native.ts'

// Isolated Responses provider for testing real app-server clients without a sign-in.
export async function fixture(command='codex', delayMs=0) {
  const root=await mkdtemp(join(tmpdir(),'tycho-codex-'))
  const [home,cwd,temp]=['profile','work','tmp'].map(f=>join(root,f))
  await Promise.all([home,cwd,temp].map(p=>mkdir(p)))
  const calls:string[]=[]
  const split=new Set<number>()
  const gates=new Map<number,PromiseWithResolvers<void>>()
  const abort=new AbortController()
  const server=createServer(async(req,res)=>{
    if(req.method!=='POST'||!req.url?.startsWith('/v1/responses')){res.writeHead(404).end();return}
    const parts:Buffer[]=[]
    for await(const chunk of req)parts.push(chunk)
    const body=Buffer.concat(parts).toString('utf8')
    const n=calls.push(body)
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
    let seq=0
    const event=(type:string,p:object)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:++seq,...p})+'\n\n')
    const base={id:'resp_'+n,model:JSON.parse(body).model,object:'response',created_at:Math.floor(Date.now()/1000)}
    event('response.created',{response:{...base,status:'in_progress',output:[]}})
    function message(index:number,phase:string,text:string) {
      const id='msg_'+n+'_'+index
      const item={type:'message',role:'assistant',id,phase}
      const key={output_index:index,item_id:id,content_index:0}
      const part={type:'output_text',text,annotations:[]}
      const done={...item,status:'completed',content:[part]}
      event('response.output_item.added',{output_index:index,item:{...item,status:'in_progress',content:[]}})
      event('response.content_part.added',{...key,part:{...part,text:''}})
      event('response.output_text.delta',{...key,delta:text})
      event('response.output_text.done',{...key,text})
      event('response.output_item.done',{output_index:index,item:done})
      return done
    }
    const first=message(0,'commentary','正在核对第 '+n+' 轮')
    if(delayMs)await new Promise(resolve=>setTimeout(resolve,delayMs))
    await gates.get(n)?.promise
    const final=message(1,'final_answer','已完成第 '+n+' 轮')
    const output=[first,final]
    if(split.has(n))output.push(message(2,'final_answer','补充分段'))
    event('response.completed',{response:{...base,status:'completed',output,usage:{input_tokens:18,output_tokens:8,total_tokens:26}}})
    res.end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const addr=server.address()
  if(!addr||typeof addr==='string')throw Error('loopback bind')
  await writeFile(join(home,'config.toml'),[
    'model = "gpt-5.5"','model_provider = "isolated"','cli_auth_credentials_store = "file"',
    'approval_policy = "on-request"','sandbox_mode = "read-only"','web_search = "disabled"',
    'check_for_update_on_startup = false','[analytics]','enabled = false',
    ...process.platform==='win32'?['[windows]','sandbox = "unelevated"']:[],
    '[model_providers.isolated]','name = "Local test"','base_url = "http://127.0.0.1:'+addr.port+'/v1"',
    'wire_api = "responses"','requires_openai_auth = false','supports_websockets = false',
    'request_max_retries = 0','stream_max_retries = 0',
  ].join('\n'))
  const env={
    ...Object.fromEntries(['PATH','PATHEXT','SystemRoot','WINDIR','COMSPEC','LANG'].map(k=>[k,process.env[k]])),
    HOME:home,USERPROFILE:home,CODEX_HOME:home,APPDATA:home,LOCALAPPDATA:home,
    TEMP:temp,TMP:temp,TMPDIR:temp,HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'
  }
  const config:NativeConfig={cwd,command,env,signal:abort.signal}
  return {config,calls,split,hold(n:number) {
    const gate=Promise.withResolvers<void>()
    gates.set(n,gate)
    return gate.resolve
  },async close(){
    abort.abort()
    for(const gate of gates.values())gate.resolve()
    server.close()
    server.closeAllConnections()
    await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100})
  }}
}
