import test from 'node:test';
import assert from 'node:assert/strict';
import {meterD1} from '../src/d1-meter.mjs';
import {handle} from '../src/index.mjs';
import {database,config} from './support.mjs';

test('first uses one all() query, never a second query to obtain metadata',async()=>{
  let calls=0;
  const raw={prepare(){return {first(){throw new Error('must not call first');},async all(){calls++;return {results:[{id:1}],meta:{rows_read:9,rows_written:0}};}};}};
  const m=meterD1(raw);assert.deepEqual(await m.db.prepare('fixture').first(),{id:1});
  assert.equal(calls,1);assert.deepEqual(m.stats,{calls:1,rowsRead:9,rowsWritten:0,complete:true});
});

test('native immutable binds and batch metadata are preserved and counted once',async()=>{
  const binds=[];function statement(values=[]){return {bind(...v){return statement(v);},async run(){return {meta:{rows_read:2,rows_written:3}};},values};}
  const raw={prepare(){return statement();},async batch(statements){binds.push(...statements.map(s=>s.values));return statements.map(()=>({meta:{rows_read:4,rows_written:5}}));}};
  const m=meterD1(raw),base=m.db.prepare('fixture');await m.db.batch([base.bind('first'),base.bind('second')]);
  assert.deepEqual(binds,[['first'],['second']]);assert.equal(m.stats.calls,1);assert.equal(m.stats.rowsRead,8);assert.equal(m.stats.rowsWritten,10);
  await base.run();assert.equal(m.stats.calls,2);assert.equal(m.stats.rowsWritten,13);
});

test('missing or invalid metadata is unknown, never reported as zero usage',async()=>{
  for(const meta of [{},null,{rows_read:-1,rows_written:0},{rows_read:0,rows_written:null}]) {
    const m=meterD1({prepare(){return {async all(){return {results:[],meta};}};}});
    assert.equal(await m.db.prepare('fixture').first(),null);
    assert.equal(m.headers()['X-Unified-D1-Meta-Complete'],'false');assert.equal(m.headers()['X-Unified-D1-Rows-Read'],undefined);assert.equal(m.headers()['X-Unified-D1-Rows-Written'],undefined);
  }
});

test('failed SDK calls and incomplete batch result arrays cannot claim complete accounting',async()=>{
  const m=meterD1({prepare(){return {async run(){throw new Error('fixture');}};},async batch(){return [];}}),s=m.db.prepare('fixture');
  await assert.rejects(s.run());assert.equal(m.stats.complete,false);
  const n=meterD1({prepare(){return {};},async batch(){return [];}});
  await assert.rejects(n.db.batch([n.db.prepare('fixture')]));assert.equal(n.stats.complete,false);
});

test('response accounting includes finally/release and does not issue telemetry queries',async()=>{
  const raw=database(),oracle={calls:0,read:0,written:0,queries:[]};
  function result(value,query){
    // Deliberately supplied fixture metadata, including index-like extra write
    // charges. This is an oracle test, NOT an estimate of SQLite/D1 row scans.
    const rows_read=7,rows_written=value.meta?.changes?value.meta.changes+2:0;
    oracle.read+=rows_read;oracle.written+=rows_written;oracle.queries.push(query);
    return {...value,meta:{...value.meta,rows_read,rows_written}};
  }
  const db={prepare(query){const s=raw.prepare(query);const out={bind(...v){s.bind(...v);return out;},async all(){oracle.calls++;return result(await s.all(),query);},async run(){oracle.calls++;return result(await s.run(),query);},_run:()=>result(s._run(),query)};return out;},async batch(s){oracle.calls++;return raw.batch(s);}};
  const token='test-token-long-enough-for-private-admin',body={expectedRevision:null,config};
  const response=await handle(new Request('https://admin.test/api/config',{method:'PUT',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)}),{CONFIG_DB:db,ADMIN_TOKEN:token});
  assert.equal(response.status,200);assert.equal(response.headers.get('X-Unified-D1-Meta-Complete'),'true');
  assert.equal(Number(response.headers.get('X-Unified-D1-Calls')),oracle.calls);
  assert.equal(Number(response.headers.get('X-Unified-D1-Rows-Read')),oracle.read);
  assert.equal(Number(response.headers.get('X-Unified-D1-Rows-Written')),oracle.written);
  assert.match(oracle.queries.at(-1),/SET owner = '', expires_at = 0/);
  assert.ok(oracle.queries.every(q=>!q.includes('telemetry')));assert.equal(response.headers.get('Cache-Control'),'no-store');raw.sql.close();
});

test('accounting is isolated per request and DNS/unauthorized paths never touch D1',async()=>{
  const token='test-token-long-enough-for-private-admin';let accesses=0;
  const env={ADMIN_TOKEN:token};Object.defineProperty(env,'CONFIG_DB',{get(){accesses++;throw new Error('must not access binding');}});
  assert.equal((await handle(new Request('https://admin.test/dns-query'),env)).status,404);
  assert.equal((await handle(new Request('https://admin.test/api/config'),env)).status,401);assert.equal(accesses,0);
  const db={prepare(){return {async all(){return {results:[],meta:{rows_read:3,rows_written:0}};}};}};
  const request=()=>new Request('https://admin.test/api/config',{headers:{Authorization:'Bearer '+token}});
  const responses=await Promise.all([handle(request(),{CONFIG_DB:db,ADMIN_TOKEN:token}),handle(request(),{CONFIG_DB:db,ADMIN_TOKEN:token})]);
  for(const r of responses){assert.equal(r.headers.get('X-Unified-D1-Calls'),'1');assert.equal(r.headers.get('X-Unified-D1-Rows-Read'),'3');}
});

test('system metadata is authenticated, read-only and never exposes engine credentials',async()=>{
  const token='test-token-long-enough-for-private-admin',env={ADMIN_TOKEN:token,CONFIG_DB:{},SIFT_BASE_URL:'https://sift.test',SIFT_ADMIN_PASSWORD:'do-not-expose-this',ENABLE_ENGINE_WRITES:'false'};
  assert.equal((await handle(new Request('https://admin.test/api/system'),env)).status,401);
  const r=await handle(new Request('https://admin.test/api/system',{headers:{Authorization:'Bearer '+token}}),env);
  const body=await r.json();assert.equal(body.dohUrl,'https://sift.test/dns-query');assert.equal(body.engineWritesEnabled,false);assert.equal(body.limits.devices,200);
  assert.ok(!JSON.stringify(body).includes(env.SIFT_ADMIN_PASSWORD));assert.equal(r.headers.get('X-Unified-D1-Calls'),'0');
});
