// Real builds, one active page. DOM, two animation callbacks and trusted input are separate observations.
import './browser-policy.ts';
import { chromium } from 'playwright';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { loadavg } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
assert.equal(process.env.CI,'true');
const out='dense-results';
mkdirSync(out,{recursive:true});
const hosts={}, children=[], samples=[];
const browser=await chromium.launch();
const page=await browser.newPage({viewport:{width:1440,height:900},locale:'zh-CN',colorScheme:'light'});
page.setDefaultTimeout(15000);
const session=await page.context().newCDPSession(page);
const list='[data-slot=v1-dispatch-row] [data-task-open]', lane='.execution-lane-row button.lane-label';
const ready=async selector=>{
  await page.waitForSelector(selector,{state:'visible'});
  await page.evaluate(async()=>{await document.fonts.ready; await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())))});
};
async function visit(host){
  const {cookie,base,dispatch}=host;
  const i=cookie.indexOf('=');
  await page.goto('about:blank');
  await page.context().addCookies([{name:cookie.slice(0,i),value:cookie.slice(i+1),url:base}]);
  await page.goto(base+'/#/dispatch?view=timeline&agent='+dispatch);
  await page.waitForFunction(()=>document.querySelector('[data-slot=v1-dispatch-center]')?.textContent.includes('恢复全站派发'));
  await ready(lane);
  await page.waitForFunction(()=>document.querySelector('[data-slot=v1-timeline-panel] header').textContent.includes('367'));
}
async function turn(selector,click=false){
  const mode=selector===list?'list':'timeline';
  return page.evaluate(({selector,mode,click})=>new Promise(resolve=>{
    const events=[];
    const obs=new PerformanceObserver(entries=>events.push(...entries.getEntries()));
    obs.observe({entryTypes:['longtask','long-animation-frame']});
    const start=performance.now();
    const mo=new MutationObserver(()=>{
      const el=document.querySelector(selector);
      if(!el)return;
      mo.disconnect();
      const dom=performance.now()-start;
      const result={mode,dom};
      function finish(){
        events.push(...obs.takeRecords());
        obs.disconnect();
        result.count=document.querySelectorAll(selector).length;
        result.long=events.map(e=>[e.entryType,e.startTime-start,e.duration]);
        result.api=performance.getEntriesByType('resource').filter(e=>e.startTime>=start&&e.name.includes('/api/')).map(e=>[new URL(e.name).pathname,e.duration]);
        resolve(result);
      }
      if(click){
        document.addEventListener('click',e=>{result.target=e.target.closest('[data-task-open]')!==null;result.hit=performance.now()-start;result.trusted=e.isTrusted;finish()},{once:true});
        window.armed=true;
      }else requestAnimationFrame(()=>{
        result.raf=performance.now()-start;
        requestAnimationFrame(()=>{result.two=performance.now()-start;finish()});
      });
    });
    mo.observe(document.body,{subtree:true,childList:true});
    location.hash=location.hash.replace(/view=\w+/,'view='+mode);
  }),{selector,mode,click});
}
const boxes={};
async function trace(){
  let data=[];
  const collect=e=>data.push(...e.value);
  session.on('Tracing.dataCollected',collect);
  await session.send('Tracing.start',{categories:'devtools.timeline,blink.user_timing',transferMode:'ReportEvents'});
  const sample=await turn(list);
  const done=once(session,'Tracing.tracingComplete');
  await session.send('Tracing.end');await done;
  session.off('Tracing.dataCollected',collect);
  for(const name of ['Layout','UpdateLayoutTree','PrePaint','Paint','FunctionCall','RunMicrotasks','FireAnimationFrame']){
    const rows=data.filter(d=>d.name===name&&d.dur);
    sample[name]=[rows.length,rows.reduce((s,d)=>s+d.dur,0)/1000];
  }
  return sample;
}
async function visual(label,host){
  const shot=async key=>page.screenshot({path:out+'/'+label+'-'+key+'.png',animations:'disabled'});
  const probe=async key=>{
    const data=await page.evaluate(()=>{
      const r=el=>{const {x,y,width,height}=el.getBoundingClientRect();return [x,y,width,height,el.scrollWidth,el.clientWidth]};
      const one=s=>{const el=document.querySelector(s);return el?r(el):null};
      const buttons=[...document.querySelectorAll('[data-slot=v1-dispatch-row]:first-child button,[data-slot=v1-timeline-panel] header button')].slice(0,5);
      const scroll=document.querySelector('.execution-lanes-scroll');
      const sy=scroll?.getBoundingClientRect().top;
      const top=scroll?[...scroll.querySelectorAll('.execution-lane-row')].find(el=>el.getBoundingClientRect().bottom>sy+1):null;
      const ident=document.querySelector('[data-slot=v1-run-identity]');
      const nav=one('[data-slot=v1-cockpit-rounds]');
      return {sy,firstVisible:top?r(top):null,scroll:scroll?[scroll.scrollTop,scroll.clientHeight,scroll.scrollHeight]:null,overflow:document.documentElement.scrollWidth-innerWidth,buttons:buttons.map(r),title:one('[data-task-open] span[title]'),
        ruler:one('.execution-ruler'),first:one('.execution-lane-row'),nav,status:ident?[...ident.children].map(r):null,
        round:one('.v1-round-pill'),theme:document.documentElement.getAttribute('class')};
    });
    boxes[label+'-'+key]=data;await shot(key);
    writeFileSync(out+'/geometry.json',JSON.stringify(boxes,null,2));
  };
  for(const [width,height,dark,font] of [[390,844,true,false],[1440,900,false,false],[1920,1080,true,false],[1024,768,true,false],[1440,900,false,true]]){
    const key=width+(font?'-20':'');
    await session.send('Emulation.setTouchEmulationEnabled',{enabled:width===390});
    await page.setViewportSize({width,height});
    await page.emulateMedia({colorScheme:dark?'dark':'light',reducedMotion:'reduce'});
    await visit(host);
    if(font)await page.addStyleTag({content:'* {font-size: max(20px,1em) !important;}'});
    await ready(lane);
    if(width===1920||width===1024){
      await page.locator('.execution-lanes-scroll').evaluate((el,w)=>el.scrollTop=w===1920?el.scrollHeight/2:el.scrollHeight,width);
      await ready(lane);
    }
    await probe('lane-'+key);
    await turn(list);await ready(list);
    if(width===1920){await page.locator(list).first().hover();await page.locator(list).first().focus()}
    await probe('list-'+key);
    if(width===390){await page.locator('[data-slot=v1-dispatch-row] button[aria-expanded]').first().click();await ready('[data-slot=v1-dispatch-row] button[aria-expanded=true]');await page.waitForFunction(()=>!document.querySelector('[data-slot=v1-inline-stream]')?.textContent.includes('正在读取'));await shot('expanded')}
    const start=Date.now();await page.goto(host.base+'/#/dispatch?view=list&agent='+host.dispatch+'&task='+host.historyIds[2]);
    await ready('[data-slot=v1-cockpit-rounds] [data-round-index="100"]');
    await ready('[data-slot=round-turn-card]');console.log('100round',key,label,Date.now()-start);await probe('history-'+key);
    if(width===1440&&!font){
      await page.goto(host.base+'/#/agents/'+host.team+'/settings?section=team');
      const edit='[data-slot=v1-agent-leads-section] button[aria-label*="交付组"]';
      await ready(edit);
      await shot('team');
      await page.locator(edit).first().click();
      await ready('[role=dialog],dialog[open]');
      await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations===1).map(a=>a.finished.catch(()=>{}))));
      await shot('team-open');
      console.log('team',label,await page.locator(edit).count(),await page.evaluate(()=>document.activeElement.tagName));
    }
  }
}
try {
  for(const [label,dir] of [['A','../ref-a'],['B','../ref-b'],['C','..']]){
    const child=fork('e2e/dense-host.mjs',[dir]);children.push(child);
    hosts[label]=await Promise.race([once(child,'message').then(r=>r[0]),once(child,'exit').then(()=>{throw Error('stage exited')})]);
  }
  hosts.D=hosts.A;
  for(const [round,order] of ['ADBC','ADBC','CBDA','BCAD','DACB','ABDC','CDBA'].entries())for(const label of order){
    const h=hosts[label];
    await visit(h);
    await turn(list);
    await page.mouse.move(2,2);
    await turn(lane);
    console.log('visit',round,label);const sample={round,label,load:loadavg(),forward:await turn(list),back:await turn(lane)};
    sample.trace=await trace();await turn(lane);
    await page.evaluate(()=>window.armed=false);
    const clicked=turn(list,true);clicked.catch(()=>{});
    await page.waitForFunction(()=>window.armed,undefined,{polling:1});
    await page.locator(list).first().click();
    await ready('[data-slot=v1-dispatch-inspector]');
    sample.click=await clicked;
    assert(sample.click.trusted && sample.click.target);
    sample.http=await page.evaluate(async paths=>{
      const times=[];
      for(const path of paths){
        const t=performance.now(); const res=await fetch(path); const bytes=(await res.arrayBuffer()).byteLength;
        times.push([performance.now()-t,res.status,bytes]);
      }return times;
    },h.paths);
    samples.push(sample);
    console.log('DENSE',JSON.stringify(sample));
    writeFileSync(out+'/raw.json',JSON.stringify({browser:browser.version(),samples},null,2));
  }
  for(const key of ['B','C'])await visual(key,hosts[key]);
  const h=hosts.C;
  await visit(h);await turn(list);
  const target=page.locator('[data-slot=v1-dispatch-row]').first();
  const id=await target.locator('[data-task-open]').getAttribute('data-task-open');
  const path='/api/tasks/'+id+'/accept';
  let posts=0;
  page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith(path))posts++});
  const action=target.locator('[data-slot=task-quick-actions] button');
  const dlg=page.locator('dialog[open]');
  await action.click();await dlg.waitFor();await page.keyboard.press('Escape');await dlg.waitFor({state:'hidden'});
  const state=()=>page.evaluate(async id=>(await (await fetch('/api/tasks/'+id)).json()).task.state,id);
  console.log('cancel',posts,await state());
  await action.click();
  const response=page.waitForResponse(r=>r.url().endsWith(path));
  await dlg.locator('button').last().click();
  console.log('confirmed',(await response).status(),posts,await state());
}catch(e){console.error(e);throw e;}finally{
  await browser.close();
  for(const child of children)if(child.connected)child.send('stop');
}
