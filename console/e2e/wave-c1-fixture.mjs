// Dense observations and owner actions share the existing isolated real-host stage.
import { createActionCards } from '../../service/action-cards.ts';

export function seedConfigurationStage(ledger, db, projectId, proposals) {
  const actor = {actor:'owner'};
  const segmentId = ledger.ensureSegment(projectId).id;
  const common = {projectId, segmentId, actor:'router'};
  const cards = createActionCards({ledger});
  createActionCards({ledger, now:() => Date.now() - 7 * 24 * 60 * 60 * 1000}).request({
    ...common, cardKind:'manage_console_sessions', reason:'上周申请的会话检查已过期。', target:{},
  });
  cards.request({...common, cardKind:'account_credential_rotate', reason:'这次轮换计划由主人决定。', target:{}});
  for (const [cardKind, reason, target] of [
    ['passphrase_manage', '为本次轮值设置新的控制台口令。', {}],
    ['account_create_api_key', '为夜间构建添加一个单独记账的登录。', {}],
    ['security_setting_change', '值班期间由主人亲自确认安全调优。', {key:'config.agentAutoApply'}],
  ]) cards.request({...common, cardKind, reason, target});
  proposals.propose({...common, reason:'将**简报时间**移到 `09:15` 早班交接后。', change:{kind:'global_setting', key:'push.dailyAt', value:'09:15'}});
  proposals.proposeAction({...common, reason:'本次发布需要负责人在指定目录直接修改文件。', actionId:'agent.placement.set', params:{project_id:projectId, local_access:'controller'}});
  for (const zone of ['east', 'west', 'north']) {
    const id = 'continuous-integration-' + zone + '.release.example.test';
    ledger.joinMachine({id, host:id, nodeId:id, tokenHash:'fixture-' + zone, platform:'linux', ephemeral:false, local:false, source:null}, actor);
  }
  const poolId = 'nightly-build';
  ledger.nodePools.createPool({id:poolId, name:'夜间构建 · Linux 工作节点'}, actor);
  for (let i = 1; i <= 32; i++) {
    const name = 'build-linux-' + String(i).padStart(2,'0');
    const id = 'node-nightly-' + i;
    ledger.joinMachine({id, host:name, nodeId:'c1-stage-' + i, tokenHash:'fixture-' + i, platform:'linux', ephemeral:true, local:false, source:null}, actor);
    db.prepare('UPDATE machine SET pool_id=?, external_id=?, last_remote_confirmed_at=?, last_remote_state=?, destroyed_at=? WHERE id=?')
      .run(poolId, 'instance-' + i, i === 32 ? null : new Date(Date.now()-i*60_000).toISOString(), i === 32 ? null : i > 27 ? 'gone' : i % 4 === 0 ? 'parked' : 'active', i > 27 && i < 32 ? new Date().toISOString() : null, id);
    if (i === 27) {
      ledger.leaveMachine(id, 'leave', actor);
      ledger.confirmMachineRetained(id, actor);
    }
  }
}
