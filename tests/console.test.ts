import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {buildWeb} from '../build.ts'
import {chromium} from 'playwright-core'
import {Host} from '../src/host/server.ts'
import {AgentNode} from '../src/node/node.ts'
import {route} from '../src/host/routes/inspect.ts'
import type {Input,Emit} from '../src/contracts/native.ts'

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
  const host=new Host({data,secret,nodes:{local:nodeSecret},assets:data,routes:[route]})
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
  await buildWeb(data)
  const browser=await chromium.launch({executablePath,headless:true})
  cleanup.push(()=>browser.close())
  const p=await browser.newPage({viewport:{width:1380,height:810}})
  p.on('pageerror',e=>errors.push(e.message))
  p.setDefaultTimeout(6000)
  const click=async(name:string)=>p.getByRole('button',{name,exact:true}).first().click()
  const editor=p.locator('.composer textarea')
  const type=async(text:string)=>{await editor.fill(text);await editor.press('Enter')}
  const wait=async(text:string)=>p.getByText(text,{exact:true}).first().waitFor()
  await p.goto(url)
  await p.locator('input[name=password]').fill(secret)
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
  assert.equal(await p.locator('details.steps').getAttribute('open'),'')
  await click('沿用原生会话')
  await p.getByLabel('模式',{exact:true}).selectOption('auto')
  await click('应用选择')
  await click('测试原生 · 模型选项')
  const rank=await p.getByLabel('推理强度').locator('option').allTextContents()
  assert.deepEqual(rank.slice(1),['low','medium','high','xhigh'])
  await p.getByLabel('推理强度').selectOption('medium')
  await click('应用选择')
  emit({type:'request',request:'question',text:'请选择',options:[{id:'submit',label:'提交'}],
    detail:{questions:[{id:'city',question:'地点'}]}})
  await wait('请选择')
  await p.getByPlaceholder('请输入回答').fill('北京')
  await click('提交')
  await wait('原生请求已处理')
  assert.deepEqual(answered,[{request:'question',choice:'submit',value:{city:'北京'}}])
  await type('第二轮')
  await wait('等待投递')
  assert.equal(sent.length,1)
  const first=sent[0].id
  emit({type:'answer',turn:first,text:'**已核对**\n\n| 环境 | 结果 |\n|---|---|\n| 沙箱 | 一致 |'})
  emit({type:'end',turn:first,id:first,state:'completed'})
  await wait('第二轮 进度')
  assert.equal(sent[1].settings?.mode,'auto')
  assert.equal(sent[1].settings?.effort,'medium')
  assert.equal(await p.locator('details.steps').first().getAttribute('open'),null)
  emit({type:'end',turn:sent[1].id,id:sent[1].id,state:'interrupted'})
  await wait('执行未完成')
  assert.notEqual(await p.locator('details.steps').last().getAttribute('open'),null)
  await editor.fill('核对草稿')
  await click('交接回执')
  await wait('开始与「交接回执」对话')
  assert.equal(await editor.inputValue(),'')
  await click('交接核对')
  await wait('已核对')
  assert.equal(await editor.inputValue(),'核对草稿')
  await p.reload()
  await wait('已核对')
  assert.equal(await editor.inputValue(),'核对草稿')
  await p.locator('.composer input[type=file]').setInputFiles({name:'上传.txt',mimeType:'text/plain',buffer:Buffer.from('test')})
  await wait('上传.txt')
  await click('文件')
  await click('预览')
  await wait('test')
  await click('关闭')
  await click('设置')
  await click('执行与模型')
  await p.getByLabel('运行位置').selectOption('local')
  await p.getByLabel('Harness 与账号').selectOption('adapter')
  await p.getByLabel('对话工作目录').selectOption(workspace)
  await click('保存项目设置')
  await wait('项目设置已保存')
  await click('账号与机器')
  await click('机器节点')
  await click('浏览')
  await wait('空目录')
  await click('关闭')
  await click('系统')
  await wait('当前设备')
  await click('交接核对')
  await wait('上传.txt')
  await click('切换到英文')
  await p.getByRole('button',{name:'Chat history',exact:true}).waitFor()
  await wait('已核对')
  await wait('上传.txt')
  assert.equal(await editor.inputValue(),'核对草稿')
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
  await wait('其他窗口已更改运行设置，请确认后发送')
  assert.equal(await editor.inputValue(),'核对草稿')
  assert.equal(sent.length,2)
  await wait('上传.txt')
  await p.setViewportSize({width:380,height:770})
  await click('打开导航')
  await click('回执复算')
  await wait('开始与「回执复算」对话')
  assert.equal(await p.locator('body').evaluate(e=>e.scrollWidth),380)
  assert.deepEqual(errors,[])
})
