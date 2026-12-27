import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {chromium} from 'playwright-core'
import {buildWeb} from '../build.ts'
import {rig} from './rig.ts'

const executablePath=process.env.TYCHO_BROWSER
test('desktop: installable asset set, file gestures, shortcuts, re-observe and no cached work offline',
  {skip:!executablePath,timeout:60000},async t=>{
  let opened=0
  const r=await rig([{id:'driver',command:'fake',label:'Adapter',open:async(config,emit)=>{
    opened++
    emit({type:'thread',thread:config.thread})
    return {async send(){throw Error('Unexpected send')},async close(){}}
  }}])
  t.after(()=>r.close())
  r.host.config.assets=join(r.host.config.data,'public')
  await buildWeb(r.host.config.assets)
  const topic=await r.create('测试设备','driver','existing')
  const browser=await chromium.launch({executablePath,headless:true})
  try{
    const p=await browser.newPage()
    p.setDefaultTimeout(7000)
    const errors:string[]=[]
    p.on('pageerror',e=>errors.push(e.message))
    const wait=(label:string)=>p.getByText(label,{exact:true}).first().waitFor()
    const observe=p.waitForRequest(req=>req.url().endsWith('/api/observe'))
    await p.goto(r.base)
    const password=p.getByLabel('连接密钥')
    await password.fill(r.secret)
    await password.press('Enter')
    assert.deepEqual((await observe).postDataJSON(),{topic:topic.id})
    const editor=p.locator('.composer textarea')
    await editor.fill('仅存于此窗口的草稿')
    const manifest=await p.evaluate(async()=>{
      await navigator.serviceWorker.ready
      const m=await (await fetch(document.querySelector<HTMLLinkElement>('link[rel=manifest]')!.href)).json()
      const sizes=await Promise.all(m.icons.slice(0,2).map(async({src}:{src:string})=>{
        const image=new Image()
        image.src=src
        await image.decode()
        return image.width
      }))
      return {sizes,display:m.display}
    })
    assert.deepEqual(manifest,{display:'standalone',sizes:[192,512]})
    await p.keyboard.press('Control+/')
    await p.getByRole('dialog',{name:'键盘快捷键'}).waitFor()
    await p.keyboard.press('Escape')
    await p.keyboard.press('Control+Shift+f')
    await editor.evaluate(e=>{
      const data=new DataTransfer()
      data.items.add(new File(['abc'],'剪贴板.txt',{type:'text/plain'}))
      e.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,cancelable:true,bubbles:true}))
    })
    await wait('剪贴板.txt')
    await p.locator('.timeline').evaluate(e=>{
      const data=new DataTransfer()
      data.items.add(new File(['def'],'拖入.txt',{type:'text/plain'}))
      e.dispatchEvent(new DragEvent('drop',{dataTransfer:data,cancelable:true,bubbles:true}))
    })
    await wait('拖入.txt')
    const chooser=p.waitForEvent('filechooser')
    await p.keyboard.press('Control+Shift+u')
    await (await chooser).setFiles({name:'选择.txt',mimeType:'text/plain',buffer:Buffer.from('ghi')})
    await wait('选择.txt')
    assert.equal(await editor.inputValue(),'仅存于此窗口的草稿')
    const again=p.waitForRequest(req=>req.url().endsWith('/api/observe'))
    await p.reload({waitUntil:'domcontentloaded'})
    assert.deepEqual((await again).postDataJSON(),{topic:topic.id})
    await wait('拖入.txt')
    assert.equal(opened,1)
    assert.deepEqual(errors,[])
    await p.context().setOffline(true)
    const response=await p.reload({waitUntil:'domcontentloaded'})
    assert.equal(response?.status(),503)
    assert.equal(response?.fromServiceWorker(),true)
    assert.doesNotMatch(await p.locator('body').innerText(),/草稿|测试设备/)
    await p.context().setOffline(false)
    await p.getByRole('link').click()
    await wait('选择.txt')
    assert.equal(await editor.inputValue(),'仅存于此窗口的草稿')
  }finally{await browser.close()}
})
