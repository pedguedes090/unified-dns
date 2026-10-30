import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeEngine } from '../src/control.mjs';
import { ConfigStore } from '../src/store.mjs';
import { handle } from '../src/index.mjs';
import { database, config, fencingFetcher } from './support.mjs';

const engine=(host,fetcher)=>makeEngine('https://'+host,'admin','fixture-secret',fetcher);
const pair=fetcher=>({sift:engine('sift.test',fetcher),adguard:engine('agh.test',fetcher)});
function meter(db) {
  const stats={calls:0,sqliteChangedRows:0};
  const changes=()=>Number(db.sql.prepare('SELECT total_changes() AS n').get().n);
  const measured=async run=>{stats.calls++;const before=changes();try{return await run();}finally{stats.sqliteChangedRows+=changes()-before;}};
  return {stats,db:{prepare(query){
    const s=db.prepare(query),out={bind(...args){s.bind(...args);return out;},first:()=>measured(()=>s.first()),all:()=>measured(()=>s.all()),run:()=>measured(()=>s.run()),_run:()=>s._run()};return out;
  },batch:statements=>measured(()=>db.batch(statements))}};
}

test('claims use durable increasing generations, including after counter restore',async()=>{
  const db=database(),store=new ConfigStore(db);let writes=0;
  const fetcher=fencingFetcher(async()=>{writes++;return new Response(null,{status:200});}),engines=pair(fetcher);
  await store.withLease(async()=>{const e=await store.fenceEngines(engines);await e.sift.writeRules([]);});
  assert.equal(db.sql.prepare('SELECT epoch FROM control_generation').get().epoch,1);
  // Simulate restoring a stale durable counter while processes retain epoch 1.
  db.sql.exec('UPDATE control_generation SET epoch=0');
  await new ConfigStore(db).withLease(async function(){});
  const second=new ConfigStore(db);
  await second.withLease(async()=>{const e=await second.fenceEngines(engines);await e.adguard.writeRules([]);});
  assert.equal(db.sql.prepare('SELECT epoch FROM control_generation').get().epoch,2);
  assert.equal(writes,2);db.sql.close();
});

test('both barriers must acknowledge before adapters become available',async()=>{
  const db=database(),store=new ConfigStore(db);let mutations=0;
  const fetcher=fencingFetcher(async()=>{mutations++;return new Response(null,{status:200});});
  const broken=async(url,init)=>new URL(url).hostname==='agh.test'&&new URL(url).pathname.endsWith('/claim')?new Response(null,{status:503}):fetcher(url,init);
  await assert.rejects(store.withLease(async()=>{const e=await store.fenceEngines(pair(broken));await e.sift.writeRules([]);}),{code:'engine_http'});
  assert.equal(mutations,0);db.sql.close();
});

test('lost lease during first barrier stops second barrier and all data mutations',async()=>{
  const db=database(),store=new ConfigStore(db);let claims=0,mutations=0;
  const backend=fencingFetcher(async()=>{mutations++;return new Response(null,{status:200});});
  const fetcher=async(url,init)=>{
    const r=await backend(url,init);
    if(new URL(url).pathname.endsWith('/claim')){claims++;db.sql.exec("UPDATE control_lease SET owner='replacement'");}
    return r;
  };
  await assert.rejects(store.withLease(()=>store.fenceEngines(pair(fetcher))),{code:'lease_lost'});
  assert.equal(claims,1);assert.equal(mutations,0);db.sql.close();
});

test('invalid fencing state and exhausted generations fail before mutations',async()=>{
  for(const state of [{fencing_version:0,epoch:0,bootId:'0123456789abcdef'},{fencing_version:1,epoch:0,bootId:'bad'}, {fencing_version:1,epoch:Number.MAX_SAFE_INTEGER,bootId:'0123456789abcdef'}]) {
    const db=database(),store=new ConfigStore(db);let writes=0;
    const fetcher=async(_url,init)=>{if(init.method==='POST')writes++;return Response.json(state);};
    await assert.rejects(store.withLease(()=>store.fenceEngines(pair(fetcher))));assert.equal(writes,0);db.sql.close();
  }
});

test('bound adapter never strips fence or silently rebinds after restart',async()=>{
  let epoch=0,bootId='first-incarnation-0123456789',writes=0;const seen=[];
  const fetcher=async(url,init)=>{
    const path=new URL(url).pathname,headers=new Headers(init.headers);seen.push({path,headers});
    if(path==='/control/unified/fence')return Response.json({fencing_version:1,epoch,bootId});
    if(headers.get('X-Unified-Boot-Id')!==bootId)return new Response(null,{status:409});
    const supplied=Number(headers.get('X-Unified-Epoch'));
    if(path.endsWith('/claim')){epoch=supplied;return new Response(null,{status:200});}
    if(supplied!==epoch)return new Response(null,{status:409});
    if(init.method==='POST'){writes++;return new Response(null,{status:200});}
    return Response.json({user_rules:[]});
  };
  const e=engine('sift.test',fetcher),bound=await e.claimFence(5,(await e.fenceState()).bootId);
  await bound.readRules();await bound.writeRules([]);await bound.clearCache();
  assert.ok(seen.filter(x=>!x.path.endsWith('/fence')).every(x=>x.headers.get('X-Unified-Epoch')==='5'));
  bootId='second-incarnation-0123456789';
  await assert.rejects(bound.writeRules([]),{code:'engine_http'});assert.equal(writes,2);
  assert.equal(seen.filter(x=>x.path.endsWith('/claim')).length,1);
});

test('short lease checks are read-only; renewal near expiry performs one write',async()=>{
  const db=database();let now=1000;const store=new ConfigStore(db,()=>now);
  await store.withLease(async()=>{
    const before=Number(db.sql.prepare('SELECT total_changes() AS n').get().n);
    for(let i=0;i<100;i++)await store.checkLease();
    assert.equal(Number(db.sql.prepare('SELECT total_changes() AS n').get().n),before);
    now+=60001;await store.checkLease();
    assert.equal(Number(db.sql.prepare('SELECT total_changes() AS n').get().n),before+1);
  });db.sql.close();
});

test('additive migration preserves existing data and never resets generations',async()=>{
  const db=database(),store=new ConfigStore(db);await store.withLease(()=>store.save(config,null));
  db.sql.exec('DROP TABLE control_generation');const sql=readFileSync(new URL('../migrations/0002-fencing.sql',import.meta.url),'utf8');
  db.sql.exec(sql);db.sql.exec('UPDATE control_generation SET epoch=42');db.sql.exec(sql);
  assert.equal(db.sql.prepare('SELECT epoch FROM control_generation').get().epoch,42);
  assert.equal((await store.current()).id,1);db.sql.close();
});

test('full two-engine rule apply stays within invocation call budget; no per-call lease writes',async()=>{
  const raw=database(),m=meter(raw),store=new ConfigStore(m.db),token='test-token-long-enough-for-private-admin';
  await store.withLease(()=>store.save(config,null));const states={'sift.test':[],'agh.test':[]};let external=0;
  const backend=fencingFetcher(async(url,init)=>{
    const u=new URL(url);if(init.method==='GET')return Response.json({user_rules:states[u.hostname]});
    if(u.pathname.endsWith('/set_rules'))states[u.hostname]=JSON.parse(init.body).rules;
    return new Response(null,{status:200});
  });
  const fetcher=async(...args)=>{external++;return backend(...args);};
  const env={CONFIG_DB:m.db,ADMIN_TOKEN:token,ENABLE_ENGINE_WRITES:'true',SIFT_BASE_URL:'https://sift.test',ADGUARD_BASE_URL:'https://agh.test',SIFT_ADMIN_USER:'admin',SIFT_ADMIN_PASSWORD:'test',ADGUARD_ADMIN_USER:'admin',ADGUARD_ADMIN_PASSWORD:'test'};
  const req=(path,body)=>new Request('https://admin.test'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const preview=await(await handle(req('/api/sync/preview'),env,fetcher)).json();m.stats.calls=0;m.stats.sqliteChangedRows=0;external=0;
  const response=await handle(req('/api/sync/apply',{revision:1,expectedHashes:Object.fromEntries(Object.entries(preview.targets).map(([n,t])=>[n,t.beforeHash]))}),env,fetcher);
  assert.equal(response.status,200);assert.equal((await response.json()).state,'applied');
  assert.ok(m.stats.calls<=50,JSON.stringify(m.stats));assert.ok(external<=50);assert.equal(m.stats.sqliteChangedRows,5);
  console.log('LOCAL_BUDGET',JSON.stringify({...m.stats,external,note:'SQLite changed rows are not measured D1 billable rows; cloud meta measurement remains required'}));raw.sql.close();
});

test('native-fenced final call cannot approve after lease loss',async()=>{
  const db=database(),store=new ConfigStore(db);await store.withLease(()=>store.save(config,null));
  const backend=fencingFetcher(async()=>{
    db.sql.exec("UPDATE control_lease SET owner='replacement'");return new Response(null,{status:200});
  });
  await store.withLease(async()=>{
    const e=await store.fenceEngines(pair(backend));await e.sift.writeRules([]);
    await assert.rejects(store.audit(1,{state:'applied'}),{code:'lease_lost'});
  });assert.equal(await store.appliedRules(),null);db.sql.close();
});

test('late cache failure plus full compensation reserves invocation headroom',async()=>{
  const raw=database(),m=meter(raw),store=new ConfigStore(m.db),token='test-token-long-enough-for-private-admin';
  await store.withLease(()=>store.save(config,null));const states={'sift.test':[],'agh.test':[]};let external=0;
  const backend=fencingFetcher(async(url,init)=>{
    const u=new URL(url);if(init.method==='GET')return Response.json({user_rules:states[u.hostname]});
    if(u.pathname.endsWith('/cache_clear')&&u.hostname==='sift.test')return new Response(null,{status:503});
    if(u.pathname.endsWith('/set_rules'))states[u.hostname]=JSON.parse(init.body).rules;
    return new Response(null,{status:200});
  });
  const fetcher=async(...args)=>{external++;return backend(...args);};
  const env={CONFIG_DB:m.db,ADMIN_TOKEN:token,ENABLE_ENGINE_WRITES:'true',SIFT_BASE_URL:'https://sift.test',ADGUARD_BASE_URL:'https://agh.test',SIFT_ADMIN_USER:'admin',SIFT_ADMIN_PASSWORD:'test',ADGUARD_ADMIN_USER:'admin',ADGUARD_ADMIN_PASSWORD:'test'};
  const req=(path,body)=>new Request('https://admin.test'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const plan=await(await handle(req('/api/sync/preview'),env,fetcher)).json();m.stats.calls=0;m.stats.sqliteChangedRows=0;external=0;
  const response=await handle(req('/api/sync/apply',{revision:1,expectedHashes:Object.fromEntries(Object.entries(plan.targets).map(([n,t])=>[n,t.beforeHash]))}),env,fetcher);
  assert.equal(response.status,502);assert.equal((await response.json()).state,'partial_failure');
  assert.deepEqual(states,{'sift.test':[],'agh.test':[]});assert.equal(await new ConfigStore(raw).appliedRules(),null);
  assert.ok(m.stats.calls<=45,JSON.stringify(m.stats));assert.ok(external<=40);
  console.log('LOCAL_COMPENSATION_BUDGET',JSON.stringify({...m.stats,external}));raw.sql.close();
});
