import test from 'node:test'
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {rig} from './rig.ts'
import {fixture} from './codex-provider.ts'
import {open} from '../src/drivers/codex.ts'

test('two browsers: native live progress, completion, expansion, isolation and reload',
{skip:!process.env.TYCHO_BROWSER||!process.env.TYCHO_TEST_CODEX,timeout:50000},async()=>{
  const f=await fixture(process.env.TYCHO_TEST_CODEX)
  const {command,cwd,env}=f.config
  const r=await rig([{id:'driver',command,label:'Codex',env,open}],cwd)
  const browser=await chromium.launch({executablePath:process.env.TYCHO_BROWSER,headless:true})
  const resume=f.hold(1)
  try{
    const errors:string[]=[]
    const a=await r.create('交接核对'),b=await r.create('交接回执')
    const show=async(t:typeof a,width:number)=>{
      const p=await browser.newPage({viewport:{width,height:850}})
      p.setDefaultTimeout(7500)
      p.on('pageerror',e=>errors.push(e.message))
      await p.goto(r.base+'/#p='+t.project+'&t='+t.id,{waitUntil:'domcontentloaded'})
      await p.getByLabel('连接密钥').fill(r.secret)
      await p.getByLabel('连接密钥').press('Enter')
      await p.getByRole('textbox',{name:'消息'}).waitFor()
      return p
    }
    const first=await show(a,1350),second=await show(b,410)
    async function submit(p:typeof first,text:string){
      const box=p.getByRole('textbox',{name:'消息'})
      await box.fill(text)
      await box.press('Enter')
    }
    await submit(first,'ABC')
    await first.locator('[data-testid="turn-activity"] > button[aria-expanded="true"]').first().waitFor()
    assert.equal(await first.locator('details').count(),0)
    await submit(second,'XYZ')
    await second.getByText('已完成第 2 轮',{exact:true}).first().waitFor()
    assert.equal(await first.locator('[data-testid="turn-activity"] > button[aria-expanded="true"]').count(),1)
    resume()
    await first.getByText('已完成第 1 轮',{exact:true}).first().waitFor()
    await first.locator('[data-testid="turn-activity"] > button[aria-expanded="false"]').first().waitFor()
    await first.locator('[data-testid="turn-activity"] > button').first().click()
    await first.locator('[data-testid="turn-activity"] > button[aria-expanded="true"]').first().waitFor()
    await first.reload({waitUntil:'domcontentloaded'})
    await first.getByText('已完成第 1 轮',{exact:true}).first().waitFor()
    assert.equal(await first.getByText('XYZ',{exact:true}).count(),0)
    assert.equal(f.calls.length,2)
    assert.deepEqual(errors,[])
  }finally{resume();await browser.close();await r.close();await f.close()}
})
