import {test} from 'node:test'
import assert from 'node:assert/strict'
import {english,translator} from '../src/web/i18n.ts'

test('console locales have matching placeholders and keep inserted names intact',()=>{
  const placeholders=(s:string)=>[...s.matchAll(/\{\d+\}/g)].map(m=>m[0]).sort()
  for(const [key,message] of Object.entries(english)){
    assert.ok(message.trim(),key)
    assert.deepEqual(placeholders(key),placeholders(message),key)
  }
  const name='设置 $& {1}'
  assert.equal(translator('zh-CN')('发消息给「{0}」',name),'发消息给「'+name+'」')
  assert.equal(translator('en')('发消息给「{0}」',name),'Message '+name)
})
