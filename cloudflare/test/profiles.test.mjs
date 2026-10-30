import test from 'node:test';
import assert from 'node:assert/strict';
import { applyProfiles,clientFor,inventoryHash,planProfiles,previewProfiles,validateProfiles } from '../src/profiles.mjs';
import { ConfigStore } from '../src/store.mjs';
import { database } from './support.mjs';

export const kids={id:'kids',name:'Trẻ em',deviceIds:['kid-phone'],filteringEnabled:true,blockedServices:[],ignoreQueryLog:true,ignoreStatistics:true};
const adults={...kids,id:'adults',name:'Người lớn',deviceIds:['adult-phone'],filteringEnabled:false};
function fixture(initial=[]) {
  let clients=structuredClone(initial);const writes=[];let clears=0;
  const engine={async readClients(){return structuredClone(clients);},
    async addClient(c){writes.push('add');clients.push(structuredClone(c));},
    async updateClient(name,c){writes.push('update');clients=clients.map(x=>x.name===name?structuredClone(c):x);},
    async deleteClient(name){writes.push('delete');clients=clients.filter(x=>x.name!==name);},
    async clearCache(){clears++;}};
  return {engine,writes,get state(){return clients;},set state(x){clients=x;},get clears(){return clears;}};
}
test('profile validation canonicalizes IDs; prevents any per-client upstream escape',()=>{
  assert.deepEqual(validateProfiles([{...kids,deviceIds:['Kid-Phone']}])[0].deviceIds,['kid-phone']);
  for(const p of [{...kids,upstreams:['1.1.1.1']},{...kids,deviceIds:[]},{...kids,deviceIds:['a.b']},{...kids,filteringEnabled:1},{...kids,id:'../kids'},{...kids,name:'x\ny'}])assert.throws(()=>validateProfiles([p]));
  assert.deepEqual(clientFor(kids,{upstreams:['evil.example'],extra:'preserved'}).upstreams,[]);
  assert.equal(clientFor(kids,{extra:'preserved'}).extra,'preserved');
});
test('reject duplicates across profiles, including case-only differences',()=>{
  assert.throws(()=>validateProfiles([kids,{...adults,deviceIds:['KID-PHONE']}]));
  assert.throws(()=>validateProfiles([kids,kids]));
  assert.throws(()=>validateProfiles([{...kids,deviceIds:['kid-phone','Kid-Phone']}]));
});
test('preview is read-only; unmanaged client collisions cannot be stolen',async()=>{
  const f=fixture([{name:'outside',ids:['reserved']}]);const p=await previewProfiles([kids],f.engine);
  assert.equal(p.actions[0].type,'add');assert.deepEqual(f.writes,[]);
  assert.throws(()=>planProfiles([{...kids,deviceIds:['reserved']}],f.state),{code:'device_collision'});
});
test('inventory hash ignores object key order and inventory order',async()=>{
  assert.equal(await inventoryHash([{name:'b',ids:['b']},{name:'a',ids:['a']}]),await inventoryHash([{ids:['a'],name:'a'},{ids:['b'],name:'b'}]));
});
test('blocked service IDs must exist in the live engine catalogue',async()=>{
  const f=fixture();f.engine.listServices=async()=>['youtube'];
  await assert.rejects(applyProfiles([{...kids,blockedServices:['not-real']}],await inventoryHash(f.state),f.engine),{code:'unknown_service'});
  assert.deepEqual(f.writes,[]);
  const r=await applyProfiles([{...kids,blockedServices:['youtube']}],await inventoryHash(f.state),f.engine);
  assert.equal(r.state,'applied');assert.equal(f.state[0].use_global_blocked_services,false);
});
test('CRUD and idempotent repeat preserve all unmanaged clients',async()=>{
  const unmanaged={name:'outside',ids:['reserved'],unknownField:'keep'};const f=fixture([unmanaged]);
  let result=await applyProfiles([kids,adults],await inventoryHash(f.state),f.engine);assert.equal(result.state,'applied');assert.deepEqual(f.writes,['add','add']);
  const count=f.writes.length;await applyProfiles([kids,adults],await inventoryHash(f.state),f.engine);assert.equal(f.writes.length,count);
  result=await applyProfiles([{...kids,filteringEnabled:false}],await inventoryHash(f.state),f.engine);assert.equal(result.state,'applied');
  assert.deepEqual(f.writes.slice(-2),['update','delete']);assert.deepEqual(f.state.find(c=>c.name==='outside'),unmanaged);
  await applyProfiles([],await inventoryHash(f.state),f.engine);assert.deepEqual(f.state,[unmanaged]);
});
test('stale preview makes no mutation',async()=>{
  const f=fixture(),hash=await inventoryHash(f.state);f.state=[{name:'outside',ids:['x']}];
  await assert.rejects(applyProfiles([kids],hash,f.engine),{code:'drift'});assert.equal(f.writes.length,0);
});
test('timed-out add after remote commit rolls back the addition',async()=>{
  const f=fixture(),add=f.engine.addClient;
  f.engine.addClient=async c=>{await add(c);throw new Error('timeout');};
  const result=await applyProfiles([kids],await inventoryHash(f.state),f.engine);assert.equal(result.state,'rolled_back');assert.deepEqual(f.state,[]);
});
test('update and delete operations restore exact snapshots after cache failure',async()=>{
  for(const desired of [[],[{...kids,filteringEnabled:false}]]){
    const original=clientFor(kids),f=fixture([original]);let first=true;
    f.engine.clearCache=async()=>{if(first){first=false;throw new Error('cache failed');}};
    const result=await applyProfiles(desired,await inventoryHash(f.state),f.engine);assert.equal(result.state,'rolled_back');assert.deepEqual(f.state,[original]);
  }
});
test('concurrent edit of a touched profile is never overwritten by rollback',async()=>{
  const f=fixture();f.engine.addClient=async c=>{f.state=[{...c,filtering_enabled:false}];throw new Error('raced');};
  const result=await applyProfiles([kids],await inventoryHash(f.state),f.engine);assert.equal(result.state,'partial_failure');assert.equal(f.state[0].filtering_enabled,false);
});
test('ambiguous existing duplicate IDs are rejected before any write',async()=>{
  const f=fixture([{name:'a',ids:['one']},{name:'b',ids:['ONE']}]);
  await assert.rejects(applyProfiles([kids],await inventoryHash(f.state),f.engine),{code:'engine_collision'});assert.equal(f.writes.length,0);
});
test('profile revisions persist separately and use CAS plus the shared lease',async()=>{
  const db=database(),store=new ConfigStore(db);assert.equal(await store.currentProfiles(),null);
  let saved=await store.withLease(()=>store.saveProfiles([kids],null));assert.equal(saved.id,1);
  assert.equal((await store.withLease(()=>store.saveProfiles([kids],1))).id,1);
  await assert.rejects(store.withLease(()=>store.saveProfiles([adults],null)),{code:'revision'});
  saved=await store.withLease(()=>store.saveProfiles([kids,adults],1));assert.equal(saved.id,2);
  assert.equal((await new ConfigStore(db).currentProfiles()).profiles.length,2);
  await store.withLease(()=>store.auditProfiles(saved.id,{state:'applied',changes:[]}));assert.equal(db.sql.prepare('SELECT count(*) AS n FROM profile_runs').get().n,1);
  assert.equal(await store.current(),null);db.sql.close();
});
