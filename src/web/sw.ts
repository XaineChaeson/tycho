/// <reference lib="webworker" />
export {}

// Do not cache the private app shell, credentials, API traffic or workspace content.
const worker=self as unknown as ServiceWorkerGlobalScope
worker.addEventListener('fetch',event=>{
  const req=event.request
  if(req.method!=='GET'||req.mode!=='navigate'||new URL(req.url).pathname!=='/')return
  event.respondWith(fetch(req).catch(()=>{
    const en=worker.navigator.language.startsWith('en')
    const message=en?'Tycho is offline. Reconnect to the Host to continue.':'无法连接 Tycho。请恢复与主机的连接后重试。'
    return new Response(`<!doctype html><html lang="${en?'en':'zh-CN'}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Tycho</title><body style="font:16px/1.6 system-ui;max-width:32em;margin:12vh auto;padding:24px">
<h1>Tycho</h1><p>${message}</p><a href="">${en?'Retry':'重新连接'}</a></body></html>`,{
      status:503,headers:{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'}
    })
  }))
})
