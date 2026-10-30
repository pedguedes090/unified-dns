import {handle} from '../src/index.mjs';
import {database,fencingFetcher} from './support.mjs';

export const profile=i=>({id:'family-'+i,name:'Family '+i,deviceIds:['device-'+i],filteringEnabled:true,blockedServices:[],ignoreQueryLog:true,ignoreStatistics:true});
export function jobFixture({handler=handle,databaseFactory=database,initial=[],filename,limit=50,nativeFetch,password='test'}={}) {
  const raw=databaseFactory(filename),token='test-admin-token-with-more-than-32-characters';
  const state={clients:structuredClone(initial),writes:0,failNext:null,failName:null,failCache:false};
  let stats={dbCalls:0,external:0,mutations:0};const history=[];
  const changed=()=>Number(raw.sql.prepare('SELECT total_changes() AS n').get().n);
  const use=()=>{if(++stats.dbCalls>limit)throw new Error('fixture invocation D1 call limit');};
  const measured=async fn=>{use();const before=changed();try{return await fn();}finally{stats.sqliteChangedRows=(stats.sqliteChangedRows||0)+changed()-before;}};
  const db={prepare(query){const s=raw.prepare(query);const out={bind(...args){s.bind(...args);return out;},first:()=>measured(()=>s.first()),all:()=>measured(()=>s.all()),run:()=>measured(()=>s.run()),_run:()=>s._run()};return out;},batch:s=>measured(()=>raw.batch(s))};
  const backend=fencingFetcher(async(url,init)=>{
    const u=new URL(url);
    if(init.method==='GET')return u.pathname.endsWith('/services')?Response.json(['youtube']):Response.json({clients:state.clients});
    if(u.pathname.endsWith('/cache_clear'))return new Response(null,{status:state.failCache?503:200});
    const b=JSON.parse(init.body),name=b.name;
    if(state.failNext==='before'||state.failName===name){state.failNext=null;throw new Error('fixture before dispatch');}
    stats.mutations++;state.writes++;
    if(u.pathname.endsWith('/add')){
      if(state.clients.some(c=>c.name===name))return new Response(null,{status:409});
      state.clients.push({...b,native_default:false});
    }
    if(u.pathname.endsWith('/update'))state.clients=state.clients.map(c=>c.name===name?{...b.data,native_default:false}:c);
    if(u.pathname.endsWith('/delete'))state.clients=state.clients.filter(c=>c.name!==name);
    if(state.failNext==='after'){state.failNext=null;throw new Error('fixture response lost after commit');}
    return new Response(null,{status:200});
  });
  const fetcher=async(...args)=>{
    if(++stats.external>50)throw new Error('fixture external fetch limit');
    if(state.holdNext&&new URL(args[0]).pathname.endsWith('/clients/add')){
      const hold=state.holdNext;state.holdNext=null;hold.started();await hold.release;
    }
    return nativeFetch?nativeFetch(...args):backend(...args);
  };
  const env={CONFIG_DB:db,ADMIN_TOKEN:token,ENABLE_ENGINE_WRITES:'true',SIFT_BASE_URL:'https://sift.test',ADGUARD_BASE_URL:'https://agh.test',SIFT_ADMIN_USER:'admin',SIFT_ADMIN_PASSWORD:password,ADGUARD_ADMIN_USER:'admin',ADGUARD_ADMIN_PASSWORD:password};
  async function call(path,method='GET',body,headers={}) {
    stats={dbCalls:0,external:0,mutations:0,sqliteChangedRows:0};
    const response=await handler(new Request('https://admin.test'+path,{method,headers:{Authorization:'Bearer '+token,...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},body:body===undefined?undefined:JSON.stringify(body)}),env,fetcher);
    const result={status:response.status,body:await response.json(),stats:{...stats}};history.push(result.stats);return result;
  }
  async function start(){const plan=await call('/api/profiles/preview');return call('/api/profiles/apply','POST',{revision:plan.body.revision,expectedHash:plan.body.beforeHash});}
  async function step(job){return call('/api/profile-jobs/'+job.id+'/step','POST',{expectedVersion:job.version});}
  async function drive(job,max=110){let r={status:202,body:job};for(let i=0;r.status===202&&i<max;i++)r=await step(r.body);return r;}
  return {raw,db,env,fetcher,token,state,history,call,start,step,drive,close(){raw.sql.close();}};
}
