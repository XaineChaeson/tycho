import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export const uid = randomUUID
export class Fault extends Error {
  status:number
  constructor(message:string, status=400){super(message);this.status=status}
}
export function ensure(ok:unknown,message:string,status=400):asserts ok {
  if(!ok) throw new Fault(message,status)
}
export function required(value:unknown, name='参数', limit=1024):string {
  ensure(typeof value==='string' && value.trim() && value.length<=limit && !value.includes('\0'), name+'无效')
  return value
}
export function options(value:unknown):Record<string,string> {
  if(value===undefined) return {}
  ensure(value && typeof value==='object' && !Array.isArray(value),'选项格式错误')
  return Object.fromEntries(Object.entries(value).map(([k,v])=>{
    ensure(typeof v==='string' && v.length<=1024,'选项取值错误')
    return [required(k,'选项名称'),v]
  }))
}

// The same transaction can commit both the user-visible change and the outbox row.
export class Store {
  db:DatabaseSync
  #depth=0
  #after:(()=>void)[]=[]
  constructor(file:string){
    if(file!==':memory:') mkdirSync(dirname(file),{recursive:true,mode:0o700})
    this.db=new DatabaseSync(file)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS record(
        kind TEXT NOT NULL,id TEXT NOT NULL,scope TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id)
      );
      CREATE INDEX IF NOT EXISTS record_scope ON record(kind,scope);
    `)
  }
  get<T>(kind:string,id:string):T|undefined {
    const row=this.db.prepare('SELECT data FROM record WHERE kind=? AND id=?').get(kind,id)
    return row?JSON.parse(String(row.data)):undefined
  }
  need<T>(kind:string,id:string):T{
    const row=this.get<T>(kind,id)
    ensure(row!==undefined,'记录不存在',404)
    return row
  }
  put<T>(kind:string,id:string,data:T,scope=''):T {
    this.db.prepare(`INSERT INTO record VALUES (?,?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,scope=excluded.scope`).run(kind,id,scope,JSON.stringify(data))
    return data
  }
  list<T>(kind:string,scope?:string):T[]{
    return this.db.prepare('SELECT data FROM record WHERE kind=?'+(scope===undefined?'':' AND scope=?')+' ORDER BY rowid')
      .all(kind,...(scope===undefined?[]:[scope])).map(r=>JSON.parse(String(r.data)))
  }
  remove(kind:string,id:string){this.db.prepare('DELETE FROM record WHERE kind=? AND id=?').run(kind,id)}
  after(fn:()=>void){if(this.#depth)this.#after.push(fn);else fn()}
  write<T>(fn:()=>T):T {
    if(this.#depth)return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.#depth++
    let result:T
    try{
      result=fn()
      if(result instanceof Promise)throw new Error('Asynchronous transaction')
      this.db.exec('COMMIT')
    } catch(e){
      this.#after=[]
      this.db.exec('ROLLBACK')
      throw e
    } finally{this.#depth--}
    for(const notify of this.#after.splice(0))notify()
    return result
  }
  close(){this.db.close()}
}
