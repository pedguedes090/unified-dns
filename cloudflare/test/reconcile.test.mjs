import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{handle} from '../src/index.mjs';
import {reconcile} from '../src/reconcile.mjs';
import {ConfigStore} from '../src/store.mjs';
import {database,config,fakeEngines,fencingEngine} from './support.mjs';

async function settle(store,engines){for(let i=0;i<110;i++){const result=await reconcile(store,engines);if(result.state!=='reconciling')return result;}throw new Error('reconcile did not converge');}

test('unapproved drafts never become restoration sources',async()=>{
  const db=database(),store=new ConfigStore(db),f=fakeEngines();
  await store.withLease(()=>store.save(config,null));
  assert.equal((await reconcile(store,f.engines)).state,'uninitialized');assert.deepEqual(f.writes,[]);
  await store.withLease(()=>store.audit(1,{state:'applied'}));
  await store.withLease(()=>store.save({...config,commonRules:['draft-not-approved']},1));
  const result=await settle(new ConfigStore(db),f.engines);
  assert.equal(result.state,'reconciled');assert.deepEqual(f.state.sift,config.commonRules.concat(config.siftRules));
  assert.equal((await store.current()).id,2);assert.equal((await store.appliedRules()).id,1);db.sql.close();
});
test('failed apply does not advance approved pointer',async()=>{
  const db=database(),store=new ConfigStore(db);await store.withLease(()=>store.save(config,null));
  await store.withLease(()=>store.audit(1,{state:'partial_failure'}));assert.equal(await store.appliedRules(),null);db.sql.close();
});
test('audit and approved pointer commit atomically',async()=>{
  const db=database(),store=new ConfigStore(db);await store.withLease(()=>store.save(config,null));
  db.sql.exec("CREATE TRIGGER fail_pointer BEFORE UPDATE ON applied_state BEGIN SELECT RAISE(ABORT,'injected failure'); END");
  await assert.rejects(store.withLease(()=>store.audit(1,{state:'applied'})));
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM sync_runs').get().n,0);assert.equal(await store.appliedRules(),null);db.sql.close();
});
test('reconcile restores approved profiles, not the latest profile draft',async()=>{
  const db=database(),store=new ConfigStore(db);const p={id:'family',name:'Family',deviceIds:['phone'],filteringEnabled:true,blockedServices:[],ignoreQueryLog:true,ignoreStatistics:true};
  await store.withLease(()=>store.saveProfiles([p],null));await store.withLease(()=>store.auditProfiles(1,{state:'applied'}));
  await store.withLease(()=>store.saveProfiles([{...p,deviceIds:['draft-device']}],1));
  let clients=[];const sift={async readClients(){return structuredClone(clients);},async addClient(c){clients.push(c);},async clearCache(){}};
  assert.equal((await settle(store,{sift:fencingEngine(sift),adguard:fencingEngine({})})).state,'reconciled');assert.deepEqual(clients[0].ids,['phone']);
  assert.equal((await store.currentProfiles()).id,2);db.sql.close();
});
test('reconcile endpoint requires authentication and explicit confirmation; scheduler defaults off',async()=>{
  const db=database(),token='test-token-long-enough-for-admin-control',env={ENABLE_ENGINE_WRITES:'true',ADMIN_TOKEN:token,CONFIG_DB:db};
  const make=body=>new Request('https://admin.test/api/reconcile',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await handle(make({}),env)).status,400);
  assert.equal((await handle(new Request('https://admin.test/api/applied'),env)).status,401);
  await worker.scheduled({},{});db.sql.close();
});
