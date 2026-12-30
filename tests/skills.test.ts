import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {command} from '../src/modules/wiki/git.ts'
import {Store} from '../src/store/store.ts'
import {bundle,catalog,selectSkills,update,type Source} from '../src/modules/skills/index.ts'

test('personal skill scope follows committed trees and explicitly granted machines only',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tycho-skills-'))
  const store=new Store(join(dir,'test.db'))
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true,maxRetries:3})})
  const upstream=join(dir,'upstream')
  const git=(...args:string[])=>command(upstream,args)
  const publish=async()=>{await git('add','--','personal');await git('commit','-qm','selection')}
  const skill=join(upstream,'personal','guide')
  const original='---\nname: 指南\ndescription: 说明\n---\n第一版\n'
  await mkdir(skill,{recursive:true})
  await git('init','--template=','-b','main')
  await writeFile(join(skill,'SKILL.md'),original)
  await writeFile(join(skill,'asset.bin'),Buffer.from([0,8,255,3]))
  await writeFile(join(upstream,'SKILL.md'),'out of scope')
  await git('add','SKILL.md')
  await publish()
  await writeFile(join(skill,'SKILL.md'),'unpublished')
  await writeFile(join(skill,'private.txt'),'not tracked')
  const registration={action:'register',name:'personal',remote:upstream,subpath:'personal'}
  await assert.rejects(update(store,{...registration,subpath:'../outside'}))
  const one=await update(store,registration) as Source
  assert.equal(one.skills.length,1)
  assert.equal(one.skills[0].name,'指南')
  const revision=one.skills[0].revision
  const grant={source:one.id,slug:'guide',revision,machines:['A']}
  for(const m of ['A','B'])store.putMachine({id:m,name:'same name'})
  const deliver=(node:string)=>bundle(store,node,one.id,grant.slug,revision)
  await assert.rejects(deliver('A'))
  selectSkills(store,grant)
  assert.deepEqual(catalog(store,'B'),[])
  assert.equal(catalog(store,'A').length,1)
  await assert.rejects(deliver('B'))
  const pkg=await deliver('A')
  assert.deepEqual(pkg.files.map(f=>f.name),['SKILL.md','asset.bin'])
  assert.equal(Buffer.from(pkg.files[0].data,'base64').toString(),original)
  assert.deepEqual(Buffer.from(pkg.files[1].data,'base64'),Buffer.from([0,8,255,3]))
  const two=await update(store,registration) as Source
  assert.throws(()=>selectSkills(store,{...grant,source:two.id}))
  await writeFile(join(skill,'SKILL.md'),original+'第二版')
  await publish()
  assert.deepEqual(await deliver('A'),pkg)
  const next=await update(store,{id:one.id,action:'refresh',commit:one.commit}) as Source
  assert.notEqual(next.commit,one.commit)
  // P22: un-adopted upstream refresh keeps delivering the granted pinned revision cleanly
  assert.deepEqual(await deliver('A'),pkg)
  await assert.rejects(bundle(store,'A',one.id,grant.slug,next.skills[0].revision))
  assert.throws(()=>selectSkills(store,grant))
  await assert.rejects(update(store,{id:one.id,action:'remove',commit:one.commit}))
  selectSkills(store,{...grant,revision:next.skills[0].revision})
  await assert.rejects(deliver('A'))
  const nextPkg=await bundle(store,'A',one.id,grant.slug,next.skills[0].revision)
  assert.equal(Buffer.from(nextPkg.files[0].data,'base64').toString(),original+'第二版')
  await update(store,{id:one.id,action:'remove',commit:next.commit})
  assert.deepEqual(catalog(store,'A'),[])
  await git('rev-parse','--verify','HEAD')
})
