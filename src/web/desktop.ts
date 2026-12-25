import {Keyboard,MonitorDown} from 'lucide'
import {tr} from './i18n.ts'
import {button,el,modal,notice,tool} from './ui.ts'

interface Install extends Event {prompt():Promise<unknown>}
type Actions={search():void,newChat():void,history():void,sidebar():void,upload():void,focus():void}

export function desktop(active:()=>boolean,actions:Actions) {
  const keys=[
    ['k',tr('搜索'),actions.search],
    ['o',tr('新建对话'),actions.newChat],
    ['b',tr('收起侧栏'),actions.sidebar],
    ['shift+h',tr('对话历史'),actions.history],
    ['shift+u',tr('添加附件'),actions.upload],
    ['shift+f',tr('聚焦输入框'),actions.focus],
    ['/',tr('键盘快捷键'),show]
  ] as const
  let prompt:Install|undefined
  const triggerInstall=async()=>{
    if(!prompt)return
    const pending=prompt
    prompt=undefined
    install.hidden=true
    installChip.hidden=true
    await pending.prompt().catch(notice)
  }
  const install=button(tr('安装 Tycho'),triggerInstall,MonitorDown,'btn')
  const installChip=tool(tr('安装 Tycho'),MonitorDown,triggerInstall)
  install.hidden=true
  installChip.hidden=true
  function show(){
    const mod=/Mac/.test(navigator.platform)?'⌘':'Ctrl + '
    const sendKey=matchMedia('(pointer:coarse)').matches?mod+'Enter':'Enter'
    const row=(label:string,key:string)=>el('div','row',el('span','grow',label),el('kbd','',key))
    const panel=modal(tr('键盘快捷键'),
      ...keys.map(([key,label])=>row(label,mod+key.toUpperCase().replace('SHIFT+','Shift + '))),
      row(tr('发送消息'),sendKey),row(tr('换行'),'Shift + Enter'),
      el('small','muted',tr('将文件拖到对话，或直接粘贴到输入框。')),install)
    panel.addEventListener('close',()=>install.remove(),{once:true})
  }
  window.addEventListener('keydown',e=>{
    if(!active()||e.isComposing||e.repeat||e.altKey||e.defaultPrevented||!(e.ctrlKey||e.metaKey))return
    if(document.querySelector('dialog[open],.popup:popover-open'))return
    const chord=(e.shiftKey?'shift+':'')+e.key.toLowerCase()
    const binding=keys.find(([key])=>key===chord)
    if(binding){e.preventDefault();binding[2]()}
  })
  window.addEventListener('beforeinstallprompt',e=>{
    e.preventDefault()
    prompt=e as Install
    install.hidden=false
    installChip.hidden=false
  })
  window.addEventListener('appinstalled',()=>{prompt=undefined;install.hidden=true;installChip.hidden=true})
  for(const type of ['dragover','drop'] as const)window.addEventListener(type,e=>{
    if(e.dataTransfer?.types.includes('Files'))e.preventDefault()
  })
  if(window.isSecureContext&&'serviceWorker' in navigator)
    navigator.serviceWorker.register('/sw.js',{type:'module',updateViaCache:'none'}).catch(()=>{})
  return {shortcuts:tool(tr('键盘快捷键'),Keyboard,show),install:installChip}
}

export function attachFiles(root:HTMLElement,editor:HTMLTextAreaElement,composer:HTMLElement,upload:(files:File[])=>void){
  editor.onpaste=e=>{
    if(editor.readOnly||!e.clipboardData)return
    const {files,items}=e.clipboardData
    const batch=files.length?[...files]:[...items].flatMap(item=>item.getAsFile()??[])
    if(batch.length){e.preventDefault();upload(batch)}
  }
  root.ondragover=e=>{
    if(!editor.readOnly&&e.dataTransfer?.types.includes('Files')){
      e.preventDefault()
      e.dataTransfer.dropEffect='copy'
      composer.classList.add('dragging')
    }
  }
  root.ondragleave=e=>{
    if(!root.contains(e.relatedTarget as Node|null))composer.classList.remove('dragging')
  }
  root.ondrop=e=>{
    composer.classList.remove('dragging')
    if(!editor.readOnly&&e.dataTransfer?.files.length){
      e.preventDefault()
      upload([...e.dataTransfer.files])
      editor.focus()
    }
  }
  return ()=>{root.ondrop=root.ondragover=root.ondragleave=null}
}
