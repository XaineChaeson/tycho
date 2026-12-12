// Isolated ledger with two long topics, an expanded team and bindings left by a removed login.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';

const actor = { actor: 'owner' };
const dataDir = mkdtempSync(join(tmpdir(), 'tycho-chat-history-'));
try {
  const path = join(dataDir, 'ledger.db');
  const ledger = openLedger(path);
  const research = ledger.createProject({name:'架构研究'}, actor);
  const team = ledger.createProject({name:'发布值班'}, actor);
  const other = ledger.createProject({name:'资料整理'}, actor);
  const lead = ledger.createLead(team, {name:'验收分管', charter:'整理交付记录'}, actor);
  ledger.setWhitelist({console:['console']}, actor);
  const first = ledger.ensureSegment(team).id;
  for (const topic of ['交接', '上线']) {
    if (topic === '上线') ledger.newTopic(team, actor);
    for (let i = 1; i <= 60; i++) {
      const msg = ledger.receiveMessage({projectId:team, channel:'console', actor:'console',
        externalId:topic + i, text:topic + '记录 ' + i + ' · 核对本轮控制台验收结果'});
      ledger.takeNextTurn(team);
      ledger.finishMessage(msg.id, 'processed');
    }
  }
  const early=[];
  for(let i=0;i<7;i++){
  const legacy = ledger.receiveMessage({ projectId:team, channel:'console', actor:'console',
    externalId:'pre-segments'+i, text:'分段前的交接记录'+(i?' '+i:'') });
  ledger.takeNextTurn(team);
  ledger.finishMessage(legacy.id, 'processed');
  early.push(legacy.id);
  }
  ledger.close();
  const db = new DatabaseSync(path);
  db.prepare('UPDATE project SET router_account=? WHERE id=?').run('build-station/gemini', team);
  db.prepare('UPDATE project_lead SET router_account=? WHERE id=?').run('build-station/gemini', lead.id);
  for(const id of early) db.prepare("UPDATE message SET basis='legacy', segment_id=NULL WHERE id=?").run(id);
  db.close();
  const host = await startService({dataDir, port:0, claude:[process.execPath,'-e','process.exit(0)']});
  try {
    console.log(JSON.stringify({team, other, research, first, url:'http://127.0.0.1:' + host.port, login:'/login#' + host.auth.createLink().credential}));
    for await (const _ of process.stdin) { /* Wait for the browser to finish. */ }
  } finally { await host.stop(); }
} finally { rmSync(dataDir, {recursive:true, force:true}); }
