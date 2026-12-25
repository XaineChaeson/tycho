import { WebSocket } from 'ws'
import { randomUUID } from 'node:crypto'

export type Frame={cmd:string,headers:{req_id:string},body?:any,errcode?:number}
export type Address={chat:string,group:boolean}
export const service='wss://openws.work.weixin.qq.com'
export type Bot={id:string,secret:string,url:string}
export type Status='offline'|'connecting'|'ready'|'displaced'|'rejected'
export type Ack='sent'|'rejected'|'unconfirmed'

function fit(text:string,limit:number) {
  const bytes=Buffer.from(text)
  if(bytes.length<=limit)return text
  const suffix='…（请在 Tycho 查看全文）'
  let end=limit-Buffer.byteLength(suffix)
  while((bytes[end]&192)===128)end--
  return bytes.toString('utf8',0,end)+suffix
}
export function wecom(bot:Bot,receive:(frame:Frame)=>void,ready:()=>void){
  const pending=new Map<string,{timer:NodeJS.Timeout,done:(state:Ack,msgid?:string)=>void}>()
  let socket:WebSocket|undefined,status:Status='offline',stop=false,backoff=500
  let beat:NodeJS.Timeout|undefined,retry:NodeJS.Timeout|undefined
  function finish(id:string,state:Ack,msgid?:string){
    const receipt=pending.get(id)
    if(!receipt)return
    pending.delete(id)
    clearTimeout(receipt.timer)
    receipt.done(state,msgid)
  }
  function write(cmd:string,body:any,id:string,done?:(state:Ack,msgid?:string)=>void){
    if(socket?.readyState!==WebSocket.OPEN||pending.has(id))return false
    if(done){
      const timer=setTimeout(()=>finish(id,'unconfirmed'),10000)
      pending.set(id,{done,timer})
    }
    try{
      socket.send(JSON.stringify({cmd,headers:{req_id:id},body}),error=>{if(error)finish(id,'unconfirmed')})
    }catch{finish(id,'unconfirmed')}
    return true
  }
  function sever(){
    clearTimeout(retry)
    clearInterval(beat)
    for(const id of pending.keys())finish(id,'unconfirmed')
    socket?.terminate()
    socket=undefined
  }
  function connect(){
    status='connecting'
    const ws=socket=new WebSocket(bot.url,{handshakeTimeout:10000,maxPayload:2**20,followRedirects:false})
    ws.on('open',()=>{
      if(stop)return
      write('aibot_subscribe',{bot_id:bot.id,secret:bot.secret},randomUUID(),result=>{
        if(result==='rejected'){status='rejected';stop=true;ws.terminate();return}
        if(result!=='sent'||ws!==socket||stop){ws.terminate();return}
        status='ready';backoff=500
        beat=setInterval(()=>write('ping',undefined,randomUUID(),s=>{if(s!=='sent')ws.terminate()}),30000)
        ready()
      })
    })
    ws.on('message',raw=>{
      if(stop||ws!==socket)return
      let frame:Frame
      try{frame=JSON.parse(raw.toString())}catch{return}
      const id=frame?.headers?.req_id
      if(typeof id!=='string'||!id)return
      if(frame.cmd==='aibot_msg_callback'){
        if(status==='ready')receive(frame)
      }else if(frame.cmd==='aibot_event_callback'){
        if(frame.body?.event?.eventtype==='disconnected_event'){
          status='displaced';stop=true;sever()
        }
      }else if(Number.isInteger(frame.errcode))finish(id,frame.errcode===0?'sent':'rejected',frame.body?.msgid)
    })
    ws.on('error',()=>ws.terminate())
    ws.on('close',()=>{
      if(ws!==socket)return
      sever()
      if(stop)return
      status='offline'
      retry=setTimeout(connect,backoff)
      backoff=Math.min(30000,backoff*2)
    })
  }
  connect()
  return {
    bot:bot.id,
    get status(){return status},
    push(to:Address,text:string,id:string,done:(state:Ack,msgid?:string)=>void){
      if(status!=='ready')return false
      return write('aibot_send_msg',{chatid:to.chat,chat_type:to.group?2:1,msgtype:'markdown',markdown:{content:fit(text,4096)}},id,done)
    },
    stream(req:string,id:string,content:string,finish:boolean,done?:(state:Ack)=>void){
      if(status!=='ready')return false
      return write('aibot_respond_msg',{msgtype:'stream',stream:{id,content:fit(content,20000),finish}},req,done)
    },
    close(){stop=true;sever();status='offline'}
  }
}
export type Link=ReturnType<typeof wecom>
