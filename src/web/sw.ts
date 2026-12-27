/// <reference lib="webworker" />
export {}

// Cache only versioned static shell assets; NEVER cache /api/*, /mcp, /wiki-mcp, HTML or private data.
const CACHE = 'tycho-static-v1'
const STATIC_ASSETS = new Set([
  '/style.css',
  '/app.css',
  '/app.js',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/manifest.webmanifest',
])
const NEVER_CACHE = /^\/(api|mcp|wiki-mcp|node|inbound)(\/|$)/
const worker = self as unknown as ServiceWorkerGlobalScope

worker.addEventListener('install', event => {
  event.waitUntil(worker.skipWaiting())
})

worker.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => worker.clients.claim()),
  )
})

worker.addEventListener('fetch', event => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== worker.location.origin || NEVER_CACHE.test(url.pathname)) return
  if (req.mode === 'navigate' && url.pathname === '/') {
    event.respondWith(fetch(req).catch(() => {
      const en = worker.navigator.language.startsWith('en')
      const message = en ? 'Tycho is offline. Reconnect to the Host to continue.' : '无法连接 Tycho。请恢复与主机的连接后重试。'
      return new Response(`<!doctype html><html lang="${en ? 'en' : 'zh-CN'}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Tycho</title><body style="font:16px/1.6 system-ui;max-width:32em;margin:12vh auto;padding:24px">
<h1>Tycho</h1><p>${message}</p><a href="">${en ? 'Retry' : '重新连接'}</a></body></html>`, {
        status: 503,
        headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' },
      })
    }))
    return
  }
  if (!STATIC_ASSETS.has(url.pathname) || url.search) return
  event.respondWith(
    fetch(req).then(res => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone()
        void caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {})
      }
      return res
    }).catch(async () => (await caches.match(req)) || Response.error()),
  )
})
