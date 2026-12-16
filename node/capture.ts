// Node-side custody and process facts. Storage and provider parsers remain their owners'.
import { SURVEY_MAX_AGE_MS, type NodeRole } from '../shared/storage-space.ts';
import { volumesOf } from '../service/volume-space.ts';
import { randomBytes } from 'node:crypto';
import { cost } from './output-files.ts';
import {existsSync,lstatSync,readFileSync,rmSync} from 'node:fs';
import { lstat, mkdir, rename, writeFile } from 'node:fs/promises';
import {join} from 'node:path';
import { registeredAdapter } from '../adapters/access.ts';
import {normalizeCaptureSpec,normalizeOutputPolicy} from '../shared/node-output.ts';
import type { CaptureSpec, OutputCapacity, OutputExternalUsage, OutputPolicy, OutputReference } from '../shared/node-output.ts';
import {inventoryIssue} from './output-inventory.ts';
import {createOutputPool} from './output-pool.ts';
import {openOutputWriter} from './output-store.ts';
import {aliveOf,boxOf,confirmStoppedExit,quietStoppedExit,readExit,gateTaken,scanRuns,machineScope,runState,readWatchEvidence} from './runbox.ts';
import type {HostProcesses} from './hostprocess.ts';
export const DEFAULT_OUTPUT_POLICY:OutputPolicy={store_bytes:1024*1024*1024,raw_bytes:32*1024*1024,result_bytes:16*1024*1024,retention_ms:7*86400000};
import type { NodeOutputReport, NodeStartResult, OutputRelease } from '../shared/node-protocol.ts';

const SURVEY_INTERVAL_MS = 5_000;
const IDLE_SURVEY_INTERVAL_MS = 30_000;
const PAGE_SIZE = 32;

async function statIfPresent(path: string) {
 try { return await lstat(path); }
 catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
 }
}
export function outputMetadata(dataDir:string,runDir:string):{executor:string;capture:CaptureSpec}|undefined {
 const file=join(boxOf(dataDir,runDir).runDir,'snapshot','output.json');
 if(!existsSync(file))return undefined;
 const value=JSON.parse(readFileSync(file,'utf8')) as {executor?:unknown;capture?:unknown};
 if(typeof value.executor!=='string'||!registeredAdapter(value.executor)?.resultReader)throw new Error('输出采集执行器未知或需升级');
 return {executor:value.executor,capture:normalizeCaptureSpec(value.capture)};
}
export function captureController(dataDir: string, nodeId: string, procs: HostProcesses, log = (line: string) => console.error(line)) {
 const machine = machineScope(dataDir);
 const pool = createOutputPool({ root: join(machine, 'output'), nodeId });
 const policyFile = join(machine, 'output-policy.json');
 let policy = existsSync(policyFile) ? normalizeOutputPolicy(JSON.parse(readFileSync(policyFile, 'utf8'))) : DEFAULT_OUTPUT_POLICY;
 let savedPolicy = JSON.stringify(policy);
 let policyWrite = Promise.resolve();
 let after: string | undefined;
 let legacyAfter = 0;
 let nextSurveyAt = 0;
 let survey: Promise<void> | undefined;
 let sampling: Promise<void> | undefined;
 let revision = 0;
 // A new lease invalidates advertised headroom, not the separate legacy usage
 // required by the pool's serialized recheck for concurrent prepares.
 let leaseEpoch = 0;
 const session = randomBytes(16).toString('hex');
 let sequence = 0;
 let legacyStarts = 0;
 const confirmedClosed = new Set<string>();
 const startedWithoutOutput = new Set<string>();
 let surveyIssue: string | undefined;
 let reportedReferences: { items: OutputReference[]; next?: string } | undefined;
 let latest: {
  started: number;
  revision: number;
  leaseEpoch: number;
  after: string | undefined;
  usage: OutputExternalUsage;
  legacy: NodeOutputReport['legacy']['items'];
  capacity: OutputCapacity;
  references: { items: OutputReference[]; next?: string };
 } | undefined;

 async function legacy(){
  let bytes=0,issue:string|undefined;const refs: NodeOutputReport['legacy']['items'] = [];
  const shared = new Set<string>();
  for await (const item of scanRuns(dataDir, true)) {
   const box=boxOf(dataDir,item.relative,machine);
   if(await statIfPresent(join(box.runDir,'snapshot','output.json')))continue;
   let present=false;
   for(const name of ['stdout.ndjson','stderr.log']){
    const st=await statIfPresent(join(box.runDir,name));if(!st)continue;
    if(!st.isFile()||st.isSymbolicLink()){issue='旧原始输出不是普通文件，需核对来源';continue;}
    bytes+=st.size;present=true;
   }
   const ref: NodeOutputReport['legacy']['items'][number] = {run_dir:box.relative};
   if(present)refs.push(ref);
   if(!present && !startedWithoutOutput.has(box.relative))continue;
   const local = await statIfPresent(box.procDir);
   if (local && (!local.isDirectory() || local.isSymbolicLink())) { issue = '旧输出本机过程目录异常'; continue; }
   try {
    // The writer publishes exit after closing raw output. Foreign histories and
    // stop-only local tombstones still consume their actual bytes until released.
    if (!local && readExit(box) !== null && gateTaken(box)) {
     shared.add(box.relative);
     if (!confirmedClosed.has(box.relative)) ref.verify_closed = true;
     else { startedWithoutOutput.delete(box.relative); continue; }
    }
    if (await quietStoppedExit(box, procs)) { startedWithoutOutput.delete(box.relative); continue; }
    if (!local) { issue = '旧原始输出缺本机过程归属证据，保留计费'; continue; }
    const state = await runState(box, procs);
    if (state.exit === null) {
     const watch = readWatchEvidence(box);
     if (!state.started || !watch.pid || !watch.at) { issue = '旧原始输出写者未核实，暂停新预留'; continue; }
    }
    if (aliveOf(state).alive !== false) issue = '旧原始输出仍在写或无法核实，暂停新预留';
    else startedWithoutOutput.delete(box.relative);
   } catch { issue = '旧原始输出过程无法核实，保留计费'; }
  }
  for (const dir of confirmedClosed) if (!shared.has(dir)) confirmedClosed.delete(dir);
  refs.sort((a, b) => a.run_dir.localeCompare(b.run_dir));
  return {usage:{bytes,...(issue?{issue}:{})},refs};
 }

 function fresh(): boolean {
  return latest !== undefined && latest.revision === revision && !surveyIssue && legacyStarts === 0
   && performance.now() - latest.started <= SURVEY_MAX_AGE_MS;
 }

 function capacityUnknown(): OutputCapacity {
  return {
   limit_bytes: policy.store_bytes,
   used_bytes: latest?.capacity.used_bytes ?? 0,
   reserved_bytes: latest?.capacity.reserved_bytes ?? 0,
   external_bytes: latest?.usage.bytes ?? 0,
   free_bytes: 0,
   available_runs: 0,
   issue: surveyIssue ?? '节点输出容量清点待完成，暂停新预留',
  };
 }

 function refresh(force = false): Promise<void> {
  if (survey) return survey;
  const started = performance.now();
  if (!force && started < nextSurveyAt) return Promise.resolve();
  nextSurveyAt = started + SURVEY_INTERVAL_MS;
  const scanRevision = revision;
  const scanEpoch = leaseEpoch;
  const scanPolicy = policy;
  const at = Date.now();
  const scanAfter = after;
  let ok = false;
  let stage = 'tasks 旧输出清点';
  survey = (async () => {
   const old = await legacy();
   stage = 'output 预留回收';
   await pool.reap(scanPolicy);
   stage = 'output 来源核对';
   const references = await pool.references({ after: scanAfter, limit: PAGE_SIZE });
   for (const ref of references.items) {
    if (ref.phase !== 'writing' && ref.phase !== 'release_pending') continue;
    const box = boxOf(dataDir, ref.run_dir, machine);
    try {
     if (!readWatchEvidence(box).pid) continue;
     const state = await runState(box, procs);
     if (aliveOf(state).alive === false) await pool.abandon(ref.source, '本机看管进程身份已核实退出，原生采集不完整');
    } catch { /* Unknown ownership remains charged. */ }
   }
   const capacity = await pool.capacity(scanPolicy, old.usage);
   // A zero-length legacy stream still needs a disposition, even off the current page.
   if (old.refs.length) delete capacity.inventory;
   if (scanRevision !== revision || scanEpoch !== leaseEpoch || legacyStarts > 0) return;
   if (legacyAfter >= old.refs.length) legacyAfter = 0;
   latest = {
    started, revision: scanRevision, leaseEpoch: scanEpoch, after: scanAfter, usage: old.usage, legacy: old.refs, capacity,
    references: { ...references, items: references.items.filter(({ phase }) => phase !== 'released' && phase !== 'release_pending') },
   };
   // Publish admission independently. A slow mount must not hold the survey queue.
   if (!sampling) {
    const roots: [NodeRole, string][] = [['data', dataDir], ['output', join(machine, 'output')], ['tasks', join(dataDir, 'tasks')]];
    sampling = volumesOf(roots).then(volumes => {
     if (latest?.capacity !== capacity) return;
     capacity.space = {
      at, per_run: cost(scanPolicy.raw_bytes, scanPolicy.result_bytes),
      volumes: volumes.filter(v => !(v.fault === 'missing' && v.roles[0] === 'tasks')),
     };
    }).catch(() => {}).finally(() => { sampling = undefined; });
   }
   surveyIssue = undefined;
   ok = true;
   // When the node holds no active/legacy output references and no capacity issues, relax
   // periodic disk surveys from 5s to 30s (still well under SURVEY_MAX_AGE_MS=120s); any
   // prepare/release/policy/legacy start resets nextSurveyAt immediately via changed().
   if (
    latest.legacy.length === 0
    && latest.references.items.length === 0
    && latest.usage.issue === undefined
    && latest.capacity.issue === undefined
    && startedWithoutOutput.size === 0
   ) {
    nextSurveyAt = performance.now() + IDLE_SURVEY_INTERVAL_MS;
   }
  })().catch(error => {
   surveyIssue = inventoryIssue(error, stage);
  }).finally(() => {
   survey = undefined;
   const issue = surveyIssue ?? (ok ? latest?.capacity.issue : undefined);
   log(`${new Date().toISOString()} node_output phase=inventory elapsed_ms=${Math.round(performance.now() - started)} published=${ok}${issue ? ` issue=${issue}` : ''}`);
  });
  return survey.then(() => sampling);
 }

 function changed(): void {
  nextSurveyAt = 0;
 }

 async function releaseOne(release:OutputRelease){
   if(release.kind==='capture'){if(!/^[a-f0-9]{64}$/.test(release.source))throw new Error('输出释放来源无效');await pool.release(release.source);changed();return;}
   const box=boxOf(dataDir,release.run_dir);
   if(outputMetadata(dataDir,box.relative))throw new Error('有界输出不能当旧文件释放');
   const ownership=lstatSync(box.procDir,{throwIfNoEntry:false});
   if(!ownership?.isDirectory()||ownership.isSymbolicLink())throw new Error('旧输出缺本机过程归属证据，未删除');
   await confirmStoppedExit(box, procs);
   const state=await runState(box,procs);
   if(aliveOf(state).alive!==false)throw new Error('旧输出仍在写或未核实，未删除');
   // A lost watch may leave no exit file. Only its own recorded start and a complete
   // process check can replace that ending; a bare gate or a stop flag proves nothing.
   if(state.exit===null){
    const watch=readWatchEvidence(box);
    if(!state.started||watch.pid===undefined||!watch.at)throw new Error('旧输出缺本轮启动归属证据，未删除');
   }
   for(const name of ['stdout.ndjson','stderr.log']){const file=join(box.runDir,name),st=lstatSync(file,{throwIfNoEntry:false});if(!st)continue;if(!st.isFile()||st.isSymbolicLink())throw new Error('旧输出不是普通文件');rmSync(file);}
   changed();
 }
  const releasing = new Map<string, Promise<void>>();
  function releaseOutputs(releases: readonly OutputRelease[]): void {
    for (const release of releases) {
      const key = release.kind === 'capture' ? release.source : release.run_dir;
      if (releasing.has(key)) continue;
      const job = Promise.resolve().then(() => releaseOne(release))
        .catch(() => log(`${new Date().toISOString()} node_output phase=release_failed kind=${release.kind}`))
        .finally(() => releasing.delete(key));
      releasing.set(key, job);
    }
  }
 return {
  pool, refresh, releaseOutputs,
  confirmClosed(dirs: string[]) {
   for (const dir of dirs) confirmedClosed.add(dir);
   if (dirs.length) changed();
  },
  async drain() {
   await Promise.allSettled(releasing.values());
   await Promise.allSettled([survey, policyWrite]);
  },
  takePolicy(given: unknown): Promise<void> {
   const next = normalizeOutputPolicy(given);
   const encoded = JSON.stringify(next);
   if (encoded !== JSON.stringify(policy)) {
    policy = next;
    revision += 1;
    changed();
   }
   const persist = async () => {
    if (encoded !== JSON.stringify(policy) || encoded === savedPolicy) return;
    await mkdir(machine, { recursive: true });
    const tmp = policyFile + '.' + process.pid + '.tmp';
    await writeFile(tmp, encoded);
    await rename(tmp, policyFile);
    savedPolicy = encoded;
   };
   policyWrite = policyWrite.then(persist, persist);
   return policyWrite;
  },
  async duringLegacyStart(runDir: string, start: () => Promise<NodeStartResult>): Promise<NodeStartResult> {
   const { relative } = boxOf(dataDir, runDir, machine);
   legacyStarts += 1;
   revision += 1;
   try {
    const result = await start();
    if (result.code !== 2) startedWithoutOutput.add(relative);
    return result;
   } catch (error) {
    startedWithoutOutput.add(relative);
    throw error;
   }
   finally {
    legacyStarts -= 1;
    revision += 1;
    changed();
   }
  },
  async prepare(run_dir: string, spec: CaptureSpec) {
   const reserved = await pool.reserve({ run_dir, spec }, policy, () => fresh()
    ? latest!.usage : { bytes: latest?.usage.bytes ?? 0, issue: capacityUnknown().issue });
   leaseEpoch += 1;
   changed();
   return reserved;
  },
  report() {
   const snapshot = latest;
   const current = fresh() && snapshot?.leaseEpoch === leaseEpoch;
   const references = snapshot && snapshot.after === after && snapshot.references !== reportedReferences
    ? snapshot.references : undefined;
   const items = snapshot?.legacy.slice(legacyAfter, legacyAfter + PAGE_SIZE) ?? [];
   return {
    capacity: { ...(current ? snapshot!.capacity : capacityUnknown()), sample: { session, sequence: ++sequence } },
    pending: !current && survey !== undefined,
    references: references ?? { items: [] },
    legacy: { items },
    advance() {
     if (references) {
      reportedReferences = references;
      after = references.next;
     }
     if (snapshot === latest) legacyAfter += items.length;
    },
   };
  },
  release: releaseOne,
 };
}
export async function openCapture(dataDir:string,nodeId:string,runDir:string,source:string|undefined){
 const meta=outputMetadata(dataDir,runDir);
 if(!meta){if(source!==undefined)throw new Error('缺有界输出元数据，未启动');return undefined;}
 if(source!==meta.capture.source)throw new Error('输出采集来源不符，未启动');
 const pool=createOutputPool({root:join(machineScope(dataDir),'output'),nodeId});
 const lease=await pool.lease(source,boxOf(dataDir,runDir).relative);
 if(!lease)throw new Error('输出预留不存在或已释放，未启动');
 const writer=await openOutputWriter(lease),limit=meta.capture.result_bytes;
 let reader=registeredAdapter(meta.executor)!.resultReader!({recordBytes:limit,stateBytes:limit,stderrBytes:limit});
 let failure:string|undefined;
 return {
  feed(stream:'stdout'|'stderr',bytes:Uint8Array){
   try{writer.feed(stream,bytes);}catch(error){failure=String((error as Error).message).slice(0,1000);reader=undefined as never;}if(failure)return;
   try{if(stream==='stdout')reader.feedStdout(bytes);else reader.feedStderr(bytes);}catch(error){failure=String((error as Error).message).slice(0,1000);reader=undefined as never;}
  },
  async finish(exit:number|null,problem?:string){
   let envelope:unknown;
   if(problem||failure)envelope={version:1,source,state:'incomplete',reason:problem??failure};
   else try{envelope={version:1,source,state:'ready',reading:reader.finish(exit)};}catch(error){envelope={version:1,source,state:'incomplete',reason:String((error as Error).message).slice(0,1000)};}
   reader=undefined as never;let body=Buffer.from(JSON.stringify(envelope));
   if(body.length>limit){envelope={version:1,source,state:'incomplete',reason:'原生结果超过本轮上限'};body=Buffer.from(JSON.stringify(envelope));}
   if(body.length>limit)throw new Error('结果预算不足以记录完整性说明');
   return writer.finish(body,(envelope as {state:'ready'|'incomplete'}).state);
  },
 };
}
