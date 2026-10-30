import {ControlError} from './control.mjs';
import {checkedPlan,inventoryHash,matches,planProfiles} from './profiles.mjs';

const terminal=new Set(['applied','rolled_back']);
export const jobSummary=job=>job?{id:job.id,revision:job.revision,state:job.state,version:job.version,
  completed:job.payload.cursor,total:job.payload.actions.length,errorCode:job.payload.error||null}:null;
const target=(all,name)=>all.find(c=>c.name===name);
const fits=(actual,expected)=>expected===null?actual===undefined:!!matches(actual,expected);
const sameOthers=(a,b,name)=>inventoryHash(a.filter(c=>c.name!==name)).then(async h=>h===await inventoryHash(b.filter(c=>c.name!==name)));
async function persist(store,job,state,payload){return store.saveJob(job,state,payload);}

export async function startProfileJob(store,engines,revision,expectedHash,{restore=false}={}) {
  if(!Number.isSafeInteger(revision)||revision<1)throw new ControlError('revision','Profile revision required');
  if(!restore&&(typeof expectedHash!=='string'||! /^[a-f0-9]{64}$/.test(expectedHash)))throw new ControlError('drift','Valid preview hash required',409);
  return store.withLease(async()=>{
    await store.assertNoActiveJob();
    const current=restore?await store.appliedProfiles():await store.currentProfiles();
    if(!current||current.id!==revision)throw new ControlError('revision','Profile revision changed',409);
    const bound=await store.fenceEngines(engines),working=await bound.sift.readClients();
    if(!restore&&await inventoryHash(working)!==expectedHash)throw new ControlError('drift','Clients changed since preview',409);
    const actions=await checkedPlan(current.profiles,working,bound.sift);
    const job=await store.createJob(revision,{profiles:current.profiles,actions,working,cursor:0,journal:[],pending:null,attempts:0,error:null});
    return jobSummary(job);
  });
}

async function checkpoint(store,job,all,index,direction) {
  const payload={...job.payload,working:all,pending:null,attempts:0,error:null,
    cursor:direction==='apply'?index+1:index};
  if(direction==='apply'){payload.journal=[...payload.journal];payload.journal[index]=target(all,payload.actions[index].name)||null;}
  return persist(store,job,job.state,payload);
}
async function manual(store,job,code){return persist(store,job,'manual_review',{...job.payload,error:code});}
async function mutate(engine,action,direction) {
  const type=direction==='apply'?action.type:({add:'delete',delete:'add',update:'update'})[action.type];
  const value=direction==='apply'?action.after:action.before;
  if(type==='add')await engine.addClient(value);
  else if(type==='update')await engine.updateClient(action.name,value);
  else await engine.deleteClient(action.name);
}

// At most two mutations per invocation. Intent is persisted BEFORE dispatch;
// after a crash the next fenced owner distinguishes committed vs uncommitted
// requests by read-back instead of blindly replaying an ambiguous mutation.
export async function stepProfileJob(store,engines,id,version) {
  return store.withLease(async()=>{
    let job=await store.jobAt(id);
    if(!job)throw new ControlError('job_missing','Profile job not found',404);
    if(job.version!==version)throw new ControlError('job_conflict','Refresh the profile job version',409);
    if(terminal.has(job.state)||job.state==='manual_review')return jobSummary(job);
    if((await store.activeJob())?.id!==id)throw new ControlError('job_conflict','Profile job is no longer active',409);
    const engine=(await store.fenceEngines(engines)).sift;
    for(let count=0;count<2;count++) {
      const all=await engine.readClients(),p=job.payload;
      if(p.pending) {
        const {index,direction}=p.pending,action=p.actions[index];
        const before=direction==='apply'?action.before:p.journal[index];
        const after=direction==='apply'?action.after:action.before;
        if(job.state==='applying'&&!await sameOthers(all,p.working,action.name))return jobSummary(await manual(store,job,'unrelated_drift'));
        if(fits(target(all,action.name),after)) {
          job=await checkpoint(store,job,all,index,direction);continue;
        }
        if(!fits(target(all,action.name),before))return jobSummary(await manual(store,job,'touched_client_drift'));
        if(job.state==='rolling_back'&&direction==='apply') {
          job=await persist(store,job,'rolling_back',{...p,working:all,pending:null,attempts:0});continue;
        }
        if(p.attempts>=3) {
          if(direction==='rollback')return jobSummary(await manual(store,job,'rollback_failed'));
          return jobSummary(await persist(store,job,'rolling_back',{...p,working:all,pending:null,attempts:0,error:'retry_exhausted'}));
        }
        job=await persist(store,job,job.state,{...p,working:all,attempts:p.attempts+1});
      } else {
        const rolling=job.state==='rolling_back';
        if(!rolling&&await inventoryHash(all)!==await inventoryHash(p.working))return jobSummary(await manual(store,job,'inventory_drift'));
        const done=rolling?p.cursor===0:p.cursor===p.actions.length;
        if(done) {
          if(!rolling&&planProfiles(p.profiles,all).length) return jobSummary(await manual(store,job,'final_verification'));
          if(p.actions.length)await engine.clearCache();
          if(await inventoryHash(await engine.readClients())!==await inventoryHash(all))return jobSummary(await manual(store,job,'final_drift'));
          job=await store.finishJob(job,rolling?'rolled_back':'applied');return jobSummary(job);
        }
        const index=rolling?p.cursor-1:p.cursor,direction=rolling?'rollback':'apply',action=p.actions[index];
        if(rolling&&fits(target(all,action.name),action.before)) {job=await checkpoint(store,job,all,index,direction);continue;}
        const expected=rolling?p.journal[index]:action.before;
        if(!fits(target(all,action.name),expected))return jobSummary(await manual(store,job,'touched_client_drift'));
        job=await persist(store,job,job.state,{...p,working:all,pending:{index,direction},attempts:1});
      }
      const {index,direction}=job.payload.pending,action=job.payload.actions[index];
      try {
        await mutate(engine,action,direction);
        const after=await engine.readClients(),expected=direction==='apply'?action.after:action.before;
        if(!await sameOthers(after,job.payload.working,action.name)||!fits(target(after,action.name),expected))return jobSummary(await manual(store,job,'readback_drift'));
        job=await checkpoint(store,job,after,index,direction);
      } catch(error) {
        // Persisted intent remains recoverable, even if saving this diagnostic
        // loses the lease. Never change the approved pointer on this path.
        job=await persist(store,job,job.state,{...job.payload,error:error instanceof ControlError?error.code:'engine_error'});
        return jobSummary(job);
      }
    }
    return jobSummary(job);
  });
}

export async function cancelProfileJob(store,id,version) {
  return store.withLease(async()=>{
    const job=await store.jobAt(id);
    if(!job)throw new ControlError('job_missing','Profile job not found',404);
    if(job.version!==version)throw new ControlError('job_conflict','Refresh the profile job version',409);
    if(terminal.has(job.state))return jobSummary(job);
    return jobSummary(await persist(store,job,'rolling_back',{...job.payload,error:null}));
  });
}
