import test from 'node:test';
import assert from 'node:assert/strict';
import {handle} from '../src/index.mjs';
import {database,fencingFetcher} from './support.mjs';
const profile={id:'family',name:'Gia Ä‘Ã¬nh',deviceIds:['phone'],filteringEnabled:true,blockedServices:[],ignoreQueryLog:true,ignoreStatistics:true};
const token='test-admin-token-with-more-than-32-characters';
const request=(path,method='GET',body)=>new Request('https://admin.test'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
test('profile HTTP save, preview, apply, update, delete, audit and authentication',async()=>{
  const db=database();let clients=[];const calls=[];
  const env={ENABLE_ENGINE_WRITES:'true',ADMIN_TOKEN:token,CONFIG_DB:db,SIFT_BASE_URL:'https://sift.test',SIFT_ADMIN_USER:'admin',SIFT_ADMIN_PASSWORD:'secret',ADGUARD_BASE_URL:'https://agh.test',ADGUARD_ADMIN_USER:'admin',ADGUARD_ADMIN_PASSWORD:'secret'};
  const rawFetcher=async(url,init)=>{
    url=new URL(url);calls.push(url.pathname);if(init.method==='GET')return Response.json({clients:clients.length?clients:null});
    const b=JSON.parse(init.body);
    if(url.pathname.endsWith('/add'))clients.push(b);
    if(url.pathname.endsWith('/update'))clients=clients.map(c=>c.name===b.name?b.data:c);
    if(url.pathname.endsWith('/delete'))clients=clients.filter(c=>c.name!==b.name);
    return new Response(null,{status:200});
  };
  const fetcher=fencingFetcher(rawFetcher);
  // Profile data changes Sift only; both engines drain older global operations.
  const call=(path,method,body)=>handle(request(path,method,body),env,fetcher);
  assert.equal((await handle(new Request('https://admin.test/api/profiles'),env,fetcher)).status,401);
  const uninitialized=await call('/api/profiles/preview');assert.equal(uninitialized.status,409);
  assert.equal((await call('/api/profiles','PUT',{profiles:[profile],expectedRevision:null})).status,200);
  async function apply(){
    const plan=await(await call('/api/profiles/preview')).json();assert.ok(plan.beforeHash);
    let response=await call('/api/profiles/apply','POST',{revision:plan.revision,expectedHash:plan.beforeHash});
    for(let i=0;response.status===202&&i<110;i++){
      const job=await response.json();response=await call('/api/profile-jobs/'+job.id+'/step','POST',{expectedVersion:job.version});
    }return response;
  }
  let r=await apply();assert.equal(r.status,200);assert.equal(clients.length,1);assert.deepEqual(clients[0].upstreams,[]);
  assert.equal((await call('/api/profiles','PUT',{profiles:[{...profile,filteringEnabled:false}],expectedRevision:1})).status,200);
  r=await apply();assert.equal(r.status,200);assert.equal(clients[0].filtering_enabled,false);
  assert.equal((await call('/api/profiles','PUT',{profiles:[],expectedRevision:2})).status,200);
  r=await apply();assert.equal(r.status,200);assert.deepEqual(clients,[]);
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM profile_runs').get().n,3);
  assert.ok(calls.every(p=>p.startsWith('/control/')));db.sql.close();
});
