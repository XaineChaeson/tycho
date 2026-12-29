import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {chromium} from 'playwright-core'
import {Host} from '../src/host/server.ts'
import {AgentNode} from '../src/node/node.ts'
import {route} from '../src/host/routes/inspect.ts'
import type {Input,Emit} from '../src/contracts/native.ts'
import {candidateAssets,pickSelect} from './rig.ts'

const executablePath=process.env.TYCHO_BROWSER
test('browser: isolate projects, answer native questions, queue and fold on native end', {
  skip:executablePath?false:'Set TYCHO_BROWSER to the Chromium binary to run this local integration.',
  timeout:60000
},async t=>{
  const data=await mkdtemp(join(tmpdir(),'tycho-ui-'))
  const cleanup:(()=>Promise<void>)[]=[]
  t.after(async()=>{
    for(const close of cleanup.reverse())await close()
    await rm(data,{force:true,recursive:true,maxRetries:3})
  })
  const workspace=join(data,'work')
  await mkdir(workspace)
  const secret=crypto.randomUUID(),nodeSecret=crypto.randomUUID()
  const sent:Input[]=[],answered:unknown[]=[],errors:string[]=[]
  let emit!:Emit
  const host=new Host({data,secret,nodes:{local:nodeSecret},assets:await candidateAssets(),routes:[route]})
  const url=await host.listen()
  cleanup.push(()=>{host.server.closeAllConnections();return host.close()})
  const node=new AgentNode({data,id:'local',name:'设备甲',folders:[workspace],drivers:[{
    command:'fake',id:'adapter',label:'测试原生',open:async(c,output)=>{
      emit=output
      emit({type:'thread',thread:c.thread||crypto.randomUUID()})
      emit({type:'controls',controls:[
        {id:'model',label:'模型',options:[{id:'m',label:'模型选项'}],current:'m'},
        {id:'effort',label:'推理强度',options:['high','xhigh','medium','low'].map(id=>({id,label:id}))},
        {id:'mode',label:'模式',options:[{id:'default',label:'默认'},{id:'auto',label:'自动'}]}
      ]})
      return {
        async send(v){
          sent.push(v)
          emit({type:'ack',id:v.id})
          emit({type:'start',id:v.id,turn:v.id})
          emit({type:'progress',text:v.text+' 进度',turn:v.id})
          emit({type:'delta',text:'正在答复',turn:v.id})
        },
        async close(){},
        async respond(request,choice,value){answered.push({request,choice,value});emit({type:'resolved',request})}
      }
    }
  }],url,secret:nodeSecret}).start()
  cleanup.push(()=>node.close())
  const browser=await chromium.launch({executablePath,headless:true})
  cleanup.push(()=>browser.close())
  const p=await browser.newPage({viewport:{width:1380,height:810}})
  p.on('pageerror',e=>errors.push(e.message))
  p.setDefaultTimeout(6000)
  const click=async(name:string)=>p.getByRole('button',{name,exact:true}).first().click()
  const editor=p.getByRole('textbox',{name:'消息'})
  const type=async(text:string)=>{await editor.fill(text);await editor.press('Enter')}
  const wait=async(text:string)=>p.getByText(text,{exact:true}).first().waitFor()
  await p.goto(url)
  await p.getByLabel('连接密钥').fill(secret)
  await click('连接')
  await wait('创建你的第一个项目')
  await click('新建项目')
  await p.getByLabel('名称',{exact:true}).fill('交接核对')
  await p.getByLabel('图标').fill('核')
  await click('创建')
  await wait('开始与「交接核对」对话')
  const q=host.hub.project({name:'交接回执',icon:'交'})
  host.hub.project({name:'回执复算',parent:q.id})
  await wait('回执复算')
  await type('检查第一轮')
  await wait('正在答复')
  assert.equal(sent.length,1)
  assert.equal(await p.locator('details').count(),0)
  await p.getByTestId('turn-activity').first().waitFor()
  await p.locator('#sidebar [title="正在处理…"]').first().waitFor()
  await p.getByRole('button',{name:'切换对话'}).click()
  await p.getByRole('button',{name:'全部历史…'}).waitFor()
  await p.keyboard.press('Escape')
  await p.keyboard.press('Control+k')
  const palette=p.getByRole('dialog',{name:'搜索'})
  await palette.waitFor()
  await palette.getByRole('combobox').fill('系统维护')
  await palette.getByText('系统维护',{exact:true}).first().waitFor()
  await p.keyboard.press('Escape')
  await palette.waitFor({state:'hidden'})
  await p.getByRole('button',{name:/^权限 · /}).click()
  await p.getByRole('radio',{name:'自动'}).click()
  await p.keyboard.press('Escape')
  await p.getByRole('button',{name:/^测试原生 · 模型选项/}).click()
  const effortGroup=p.getByRole('group',{name:'推理强度'})
  const rank=await effortGroup.getByRole('button').allTextContents()
  assert.deepEqual(rank.slice(1),['low','medium','high','xhigh'])
  await effortGroup.getByRole('button',{name:'medium',exact:true}).click()
  await p.keyboard.press('Escape')
  emit({type:'request',request:'question',text:'请选择',options:[{id:'submit',label:'提交'}],
    detail:{questions:[{id:'city',question:'地点'}]}})
  await wait('请选择')
  await p.getByPlaceholder('请输入回答').fill('北京')
  await click('提交')
  await p.getByPlaceholder('请输入回答').waitFor({state:'hidden'})
  assert.deepEqual(answered,[{request:'question',choice:'submit',value:{city:'北京'}}])
  await type('第二轮')
  await wait('等待投递')
  assert.equal(sent.length,1)
  const first=sent[0].id
  emit({type:'answer',turn:first,text:'**已核对**\n\n| 环境 | 结果 |\n|---|---|\n| 沙箱 | 一致 |'})
  emit({type:'end',turn:first,id:first,state:'completed'})
  await p.getByTestId('turn-activity').nth(1).waitFor()
  assert.equal(sent[1].settings?.mode,'auto')
  assert.equal(sent[1].settings?.effort,'medium')
  assert.equal(await p.locator('[data-testid="turn-activity"] > button').first().getAttribute('aria-expanded'),'false')
  emit({type:'end',turn:sent[1].id,id:sent[1].id,state:'interrupted'})
  await wait('本回合已中断')
  await wait('第二轮 进度')
  assert.equal(await p.locator('[data-testid="turn-activity"] > button').last().getAttribute('aria-expanded'),'true')
  await editor.fill('核对草稿')
  await p.locator('#sidebar').getByRole('button',{name:'交接回执',exact:true}).click()
  await wait('开始与「交接回执」对话')
  assert.equal(await editor.inputValue(),'')
  await p.locator('#sidebar').getByRole('button',{name:'交接核对',exact:true}).click()
  await wait('已核对')
  assert.equal(await editor.inputValue(),'核对草稿')
  await p.reload()
  await wait('已核对')
  assert.equal(await editor.inputValue(),'核对草稿')
  await p.locator('input[type=file]').first().setInputFiles({name:'上传.txt',mimeType:'text/plain',buffer:Buffer.from('test')})
  await wait('上传.txt')
  await click('文件')
  await click('预览')
  await wait('test')
  await p.getByRole('dialog').getByRole('button',{name:'关闭',exact:true}).click()
  await click('项目设置')
  await click('执行')
  await pickSelect(p,'运行位置','设备甲')
  await pickSelect(p,'Harness 与账号','测试原生')
  await pickSelect(p,'对话工作目录',workspace)
  await click('保存')
  await wait('项目设置已保存')
  await p.locator('#sidebar').getByRole('button',{name:/^设置/}).click()
  await click('节点与工具')
  await click('设备甲')
  await p.getByRole('dialog',{name:'设备甲'}).getByRole('button',{name:'浏览',exact:true}).click()
  await wait('空目录')
  await p.getByRole('dialog',{name:'设备甲'}).getByRole('button',{name:'关闭',exact:true}).first().click()
  await click('安全')
  await wait('当前设备')
  await click('返回工作区')
  await click('对话')
  await wait('上传.txt')
  await click('切换到英文')
  await p.getByRole('button',{name:'Chat history',exact:true}).waitFor()
  await wait('已核对')
  await wait('上传.txt')
  assert.equal(await p.getByRole('textbox',{name:'Message'}).inputValue(),'核对草稿')
  await click('Switch to Chinese')
  await wait('上传.txt')
  await wait('已核对')
  await p.route('**/api/send',r=>{
    const {topic:id,revision}=r.request().postDataJSON()
    assert.equal(revision,2)
    host.hub.topic({id,revision,settings:{effort:'low'}})
    return r.continue()
  },{times:1})
  await editor.press('Enter')
  await p.getByRole('alert').filter({hasText:'其他窗口已更改运行设置，请确认后发送'}).waitFor()
  assert.equal(await editor.inputValue(),'核对草稿')
  assert.equal(sent.length,2)
  assert.equal(await p.getByRole('button',{name:'发送消息',exact:true}).isDisabled(),true)
  await click('确定')
  await wait('上传.txt')
  await p.setViewportSize({width:380,height:770})
  await click('打开导航')
  await p.locator('#sidebar').getByRole('button',{name:'回执复算',exact:true}).click()
  await wait('开始与「回执复算」对话')
  assert.equal(await p.locator('body').evaluate(e=>e.scrollWidth),380)
  assert.deepEqual(errors,[])
})
