import { dirname, join, resolve, delimiter, isAbsolute } from 'node:path'
import { existsSync } from 'node:fs'
import { openACP } from './acp.ts'
import { help } from './stdio.ts'
import { headless } from './dsh-headless.ts'
import type { NativeConfig, Open, Control } from '../contracts/native.ts'

// The desktop installation puts a cmd wrapper on PATH. Invoke its bundled
// CLI directly, keeping all session content off the Windows command line.
export function dshCommand(cfg:NativeConfig):NativeConfig {
  if(process.platform!=='win32'||!isAbsolute(cfg.command)&&cfg.command!=='dsh')return cfg
  const env=cfg.env??process.env
  const paths=(env.PATH??env.Path??'').split(delimiter).filter(isAbsolute)
  const script=isAbsolute(cfg.command)?cfg.command:paths.map(dir=>join(dir,'dsh.cmd')).find(existsSync)
  if(!script||!/[\\/]dsh\.cmd$/i.test(script))return cfg
  const root=resolve(dirname(script),'../../../..')
  const command=join(root,'DeepSeek Harness.exe')
  if(!existsSync(command))return cfg
  const entry=join(root,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
  return {...cfg,command,args:['--expose-internals',entry,...cfg.args??[]],env:{...env,ELECTRON_RUN_AS_NODE:'1'}}
}

export const open:Open=async (initial,emit)=>{
  const cfg=dshCommand(initial),prefix=cfg.args??[]
  const args=prefix.includes('acp')?prefix:[...prefix,'acp']
  const dump=await help(cfg,[...args.slice(0,args.indexOf('acp')),'acp','--dump-default-config'])
  const permission=dump.split(/^- id: /m).find(part=>/^permission\r?\n/.test(part))
  const presets=permission?.includes('@deepseek-ai/dsh-permission-presets')&&dump.includes('DSH_PERMISSION_MODE')
    ? [...permission.matchAll(/^ {6}([\w-]+):\s*$/gm)].map(([,id])=>({id,label:id})):[]
  let thread=cfg.thread, handoff:AbortController|undefined
  let panel:Control[]=[]
  function show(current?:string){
    const options=panel.filter(c=>c.id!=='mode')
    if(presets.length)options.push({id:'mode',label:'权限模式',scope:'launch',current,options:presets})
    emit({type:'controls',thread,controls:options})
  }
  function connect(){
    return openACP({...cfg,thread,settings:{}},e=>{
      if(e.type==='thread')thread=e.thread
      if(e.type==='controls'){panel=e.controls??[];show();return}
      emit(e)
    },[],()=>({args}))
  }
  let active:Awaited<ReturnType<typeof connect>>|undefined=await connect()
  return {
    async send(input){
      if(handoff)throw Error('DSH 仍在工作')
      active??=await connect()
      const {mode,...settings}=input.settings??cfg.settings??{}
      if(!mode)return active.send({...input,settings})
      if(!presets.some(p=>p.id===mode)||!thread)throw Error('当前 DSH 不支持这个权限模式')
      handoff=new AbortController()
      try{
        await active.configure(settings)
        await active.close()
        active=undefined
        await headless(cfg,e=>{if(e.type==='start')show(mode);emit(e)},thread,input,mode,handoff.signal)
      }finally{handoff=undefined}
    },
    async respond(...args){
      if(!active)throw Error('申请已失效')
      await active.respond(...args)
    },
    async cancel(){handoff?.abort();await active?.cancel()},
    async close(){handoff?.abort();await active?.close()},
  }
}
