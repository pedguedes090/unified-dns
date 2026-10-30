import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigStore } from '../src/store.mjs';
import { digest } from '../src/control.mjs';
import { handle } from '../src/index.mjs';
import { database, config, fencingFetcher } from './support.mjs';

test('long active operation renews ownership, not an expired owner', async () => {
  const db=database(); let now=1000, writes=0;
  const store=new ConfigStore(db,()=>now), contender=new ConfigStore(db,()=>now);
  await store.withLease(async()=>{
    const engine=store.guardEngine({async writeRules(){writes++;}});
    for(let i=0;i<8;i++) {
      now+=40000; await engine.writeRules();
      assert.equal(await contender.acquire('contender'),false);
    }
  });
  assert.equal(writes,8); assert.equal(await contender.acquire('contender'),true); db.sql.close();
});

test('stalled holder cannot revive expired lease or start a stale write', async () => {
  const db=database(); let now=1000,writes=0;
  const store=new ConfigStore(db,()=>now),contender=new ConfigStore(db,()=>now);
  await store.withLease(async()=>{
    const engine=store.guardEngine({async writeRules(){writes++;}});
    now+=120001; assert.equal(await contender.acquire('new-owner'),true);
    await assert.rejects(engine.writeRules(),{code:'lease_lost'});
    await assert.rejects(store.save(config,null),{code:'lease_lost'});
  });
  assert.equal(writes,0);assert.equal(await contender.acquire('third'),false);db.sql.close();
});

test('lost ownership during read prevents next mutation', async () => {
  const db=database(); let now=1000,writes=0;
  const store=new ConfigStore(db,()=>now),contender=new ConfigStore(db,()=>now);
  await store.withLease(async()=>{
    const engine=store.guardEngine({async readRules(){now+=120001;await contender.acquire('new-owner');return [];},async writeRules(){writes++;}});
    await assert.rejects(engine.readRules(),{code:'lease_lost'});
    await assert.rejects(engine.writeRules(),{code:'lease_lost'});
  });assert.equal(writes,0);db.sql.close();
});

test('in-flight mutation can commit, but lost holder cannot approve it or send another', async () => {
  const db=database(); let now=1000,writes=0;
  const store=new ConfigStore(db,()=>now),contender=new ConfigStore(db,()=>now);
  await store.withLease(()=>store.save(config,null));
  await store.withLease(async()=>{
    const engine=store.guardEngine({async writeRules(){now+=120001;await contender.acquire('new-owner');writes++;}});
    await assert.rejects(engine.writeRules(),{code:'lease_lost'});
    await assert.rejects(store.audit(1,{state:'applied'}),{code:'lease_lost'});
    await assert.rejects(engine.writeRules(),{code:'lease_lost'});
  });
  assert.equal(writes,1);assert.equal(await store.appliedRules(),null);
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM sync_runs').get().n,0);db.sql.close();
});

test('audit SQL refuses ownership change after precheck without advancing pointer', async () => {
  const db=database(), store=new ConfigStore(db);
  await store.withLease(()=>store.save(config,null));
  const original=db.batch.bind(db);
  db.batch=async statements=>{
    db.sql.exec("UPDATE control_lease SET owner='new-owner'");
    return original(statements);
  };
  await assert.rejects(store.withLease(()=>store.audit(1,{state:'applied'})),{code:'lease_lost'});
  assert.equal(await store.appliedRules(),null);
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM sync_runs').get().n,0);db.sql.close();
});

test('HTTP apply guards actual adapter calls when ownership changes in read', async () => {
  const db=database(),store=new ConfigStore(db),token='test-token-long-enough-for-private-admin';
  await store.withLease(()=>store.save(config,null));let writes=0;
  const env={CONFIG_DB:db,ADMIN_TOKEN:token,ENABLE_ENGINE_WRITES:'true',SIFT_BASE_URL:'https://sift.test',ADGUARD_BASE_URL:'https://agh.test',SIFT_ADMIN_USER:'admin',SIFT_ADMIN_PASSWORD:'test',ADGUARD_ADMIN_USER:'admin',ADGUARD_ADMIN_PASSWORD:'test'};
  const rawFetcher=async(_url,init)=>{
    if(init.method==='POST')writes++;
    db.sql.exec("UPDATE control_lease SET owner='new-owner'");
    return Response.json({user_rules:[]});
  };
  const fetcher=fencingFetcher(rawFetcher);
  const request=new Request('https://admin.test/api/sync/apply',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({revision:1,expectedHashes:{sift:await digest([]),adguard:await digest([])}})});
  const response=await handle(request,env,fetcher);
  assert.equal(response.status,409);assert.equal((await response.json()).code,'lease_lost');assert.equal(writes,0);db.sql.close();
});
