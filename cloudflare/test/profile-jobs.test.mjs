import test from 'node:test';
import assert from 'node:assert/strict';
import {ConfigStore} from '../src/store.mjs';
import {profile,jobFixture} from './job-fixture.mjs';
import {database} from './support.mjs';
import {mkdtempSync,rmSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {makeEngine} from '../src/control.mjs';
import {reconcile} from '../src/reconcile.mjs';

test('50 profiles converge over bounded requests, preserving unmanaged clients',async()=>{
  const unmanaged={name:'personal-existing',ids:['original-device'],arbitrary:'preserve'};
  const f=jobFixture({initial:[unmanaged]});
  assert.equal((await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:Array.from({length:50},(_,i)=>profile(i))})).status,200);
  const start=await f.start();assert.equal(start.status,202);assert.equal(f.state.writes,0);
  assert.equal(await new ConfigStore(f.raw).appliedProfiles(),null);
  const done=await f.drive(start.body);assert.equal(done.status,200);assert.equal(done.body.state,'applied');
  assert.equal(f.state.clients.length,51);assert.deepEqual(f.state.clients[0],unmanaged);
  assert.ok(f.history.every(s=>s.dbCalls<=50&&s.external<=50&&s.mutations<=2));
  assert.equal((await new ConfigStore(f.raw).appliedProfiles()).id,1);
  console.log('PROFILE_50_BUDGET',JSON.stringify({requests:f.history.length,maxDbCalls:Math.max(...f.history.map(s=>s.dbCalls)),maxExternal:Math.max(...f.history.map(s=>s.external)),sqliteChangedRows:f.history.reduce((n,s)=>n+s.sqliteChangedRows,0)}));f.close();
});

test('ambiguous commit resumes by readback, never duplicates an add',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0)]});let r=await f.start();
  f.state.failNext='after';r=await f.step(r.body);assert.equal(r.status,202);assert.equal(f.state.writes,1);
  assert.ok((await new ConfigStore(f.raw).activeJob()).payload.pending);
  r=await f.drive(r.body);assert.equal(r.body.state,'applied');assert.equal(f.state.writes,1);f.close();
});

test('uncommitted intent retries and exhausts into bounded rollback',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0),profile(1),profile(2)]});let r=await f.start();
  r=await f.step(r.body);assert.equal(f.state.clients.length,2);
  f.state.failName='unified--family-2';r=await f.drive(r.body);
  assert.equal(r.body.state,'rolled_back');assert.deepEqual(f.state.clients,[]);
  assert.equal(await new ConfigStore(f.raw).appliedProfiles(),null);assert.ok(f.history.every(s=>s.dbCalls<=50&&s.mutations<=2));f.close();
});

test('stale versions and overlapping rules writes cannot advance a live job',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0),profile(1),profile(2)]});const start=await f.start();
  const next=await f.step(start.body);assert.equal((await f.step(start.body)).status,409);assert.equal(f.state.clients.length,2);
  assert.equal((await f.call('/api/sync/apply','POST',{})).body.code,'profile_job_active');
  assert.equal((await f.start()).body.code,'profile_job_active');assert.equal((await f.drive(next.body)).body.state,'applied');f.close();
});

test('cancellation rolls back observed changes while retaining unmanaged edits',async()=>{
  const f=jobFixture({initial:[{name:'personal',ids:['old'],note:'before'}]});
  await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0),profile(1),profile(2)]});let r=await f.start();r=await f.step(r.body);
  f.state.clients[0].note='external-edit';r=await f.step(r.body);assert.equal(r.body.state,'manual_review');
  assert.equal((await f.call('/api/profile-jobs/'+r.body.id+'/cancel','POST',{expectedVersion:r.body.version})).status,400);
  r=await f.call('/api/profile-jobs/'+r.body.id+'/cancel','POST',{expectedVersion:r.body.version,confirm:true});
  r=await f.drive(r.body);assert.equal(r.body.state,'rolled_back');assert.deepEqual(f.state.clients,[{name:'personal',ids:['old'],note:'external-edit'}]);f.close();
});

test('rollback refuses to overwrite a touched client edited externally',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0),profile(1),profile(2)]});let r=await f.start();r=await f.step(r.body);
  f.state.clients[0].ids=['external-device'];r=await f.step(r.body);
  r=await f.call('/api/profile-jobs/'+r.body.id+'/cancel','POST',{expectedVersion:r.body.version,confirm:true});r=await f.drive(r.body);
  assert.equal(r.body.state,'manual_review');assert.ok(f.state.clients.some(c=>c.ids.includes('external-device')));assert.ok(await new ConfigStore(f.raw).activeJob());f.close();
});

test('job completion and approval roll back atomically on D1 batch failure',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0),profile(1)]});let r=await f.start();r=await f.step(r.body);
  const before=await new ConfigStore(f.raw).activeJob();
  f.raw.sql.exec("CREATE TRIGGER fail_job_pointer BEFORE UPDATE ON applied_state BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.equal((await f.step(r.body)).status,500);assert.equal(await new ConfigStore(f.raw).appliedProfiles(),null);
  assert.equal((await new ConfigStore(f.raw).activeJob()).state,'applying');assert.equal(f.raw.sql.prepare('SELECT count(*) AS n FROM profile_runs').get().n,0);
  f.raw.sql.exec('DROP TRIGGER fail_job_pointer');r=await f.step(r.body);assert.equal(r.body.state,'applied');
  const s=new ConfigStore(f.raw);await assert.rejects(s.withLease(()=>s.finishJob(before,'applied')),{code:'job_conflict'});
  assert.equal(f.raw.sql.prepare('SELECT count(*) AS n FROM profile_runs').get().n,1);f.close();
});

test('cache failure cannot approve profiles; the final stage is safely retryable',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0),profile(1)]});let r=await f.start();r=await f.step(r.body);
  f.state.failCache=true;assert.equal((await f.step(r.body)).status,502);assert.equal(await new ConfigStore(f.raw).appliedProfiles(),null);
  f.state.failCache=false;r=await f.step(r.body);assert.equal(r.body.state,'applied');f.close();
});

test('newer drafts never replace the immutable running job revision',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0)]});const first=await f.start();
  await f.call('/api/profiles','PUT',{expectedRevision:1,profiles:[profile(1)]});assert.equal((await f.drive(first.body)).body.state,'applied');
  assert.equal((await new ConfigStore(f.raw).appliedProfiles()).id,1);assert.equal((await new ConfigStore(f.raw).currentProfiles()).id,2);f.close();
});

test('job endpoints retain auth, origin and production write gates',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0)]});const r=await f.start(),path='/api/profile-jobs/'+r.body.id+'/step';
  assert.equal((await f.call(path,'POST',{expectedVersion:r.body.version},{Authorization:'Bearer wrong'})).status,401);
  assert.equal((await f.call(path,'POST',{expectedVersion:r.body.version},{Origin:'https://other.test'})).status,403);
  f.env.ENABLE_ENGINE_WRITES='false';assert.equal((await f.step(r.body)).status,503);assert.equal(f.state.writes,0);f.close();
});

test('late suspended step cannot overwrite a newer step or its checkpoint',async()=>{
  const f=jobFixture({limit:Infinity});await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0)]});let r=await f.start();
  let started,release;const ready=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  f.state.holdNext={started,release:gate};const old=f.step(r.body);
  await ready;f.raw.sql.exec('UPDATE control_lease SET expires_at=0');
  r=await f.call('/api/profile-jobs/'+r.body.id);r=await f.step(r.body);assert.equal(r.body.state,'applied');
  release();assert.equal((await old).status,409);assert.equal(f.state.writes,1);
  assert.equal((await new ConfigStore(f.raw).appliedProfiles()).id,1);assert.equal(await new ConfigStore(f.raw).activeJob(),null);f.close();
});

test('checkpoint survives closing and reopening the actual SQLite file',async()=>{
  const folder=mkdtempSync(path.join(tmpdir(),'dns-profile-checkpoint-')),filename=path.join(folder,'canonical.sqlite');
  let f=jobFixture({filename});
  try{
    await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0),profile(1),profile(2)]});let r=await f.start();r=await f.step(r.body);
    const clients=structuredClone(f.state.clients),id=r.body.id;f.close();f=jobFixture({filename,initial:clients});
    r=await f.call('/api/profile-jobs/'+id);r=await f.drive(r.body);assert.equal(r.body.state,'applied');assert.equal(f.state.clients.length,3);
  }finally{
    f.close();for(const suffix of ['','-wal','-shm']){const file=path.resolve(filename+suffix);assert.equal(path.dirname(file),path.resolve(folder));rmSync(file,{force:true});}rmdirSync(folder);
  }
});

test('converged reconciliation performs no D1 row writes',async()=>{
  const f=jobFixture();await f.call('/api/profiles','PUT',{expectedRevision:null,profiles:[profile(0)]});let r=await f.start();await f.drive(r.body);
  const engines={sift:makeEngine('https://sift.test','admin','test',f.fetcher),adguard:makeEngine('https://agh.test','admin','test',f.fetcher)};
  const before=f.raw.sql.prepare('SELECT total_changes() AS n').get().n;
  assert.equal((await reconcile(new ConfigStore(f.raw),engines)).state,'reconciled');
  assert.equal(f.raw.sql.prepare('SELECT total_changes() AS n').get().n,before);f.close();
});

test('bounded retention preserves active jobs, approvals and referenced revisions',async()=>{
  const db=database(),s=new ConfigStore(db);let now=1000;s.clock=()=>++now;
  for(let i=0;i<45;i++)await s.withLease(()=>s.save({schemaVersion:1,commonRules:[],siftRules:['rule-'+i],adguardRules:[]},i?i:null));
  const latest=(await s.current()).id;assert.ok(db.sql.prepare('SELECT count(*) AS n FROM config_revisions').get().n<=22);
  await s.withLease(()=>s.saveProfiles([profile(0)],null));await s.withLease(()=>s.auditProfiles(1,{state:'applied'}));
  const job=await s.withLease(()=>s.createJob(1,{profiles:[profile(0)],actions:[],working:[],cursor:0,journal:[],pending:null,attempts:0,error:null}));
  for(let i=0;i<45;i++)await s.withLease(()=>s.saveProfiles([{...profile(0),name:'Draft '+i}],i+1));
  await s.withLease(()=>s.pruneHistory());
  assert.equal((await s.activeJob()).id,job.id);assert.equal((await s.appliedProfiles()).id,1);assert.equal((await s.current()).id,latest);
  assert.ok(db.sql.prepare('SELECT count(*) AS n FROM profile_revisions').get().n<=23);
  db.sql.close();
});
