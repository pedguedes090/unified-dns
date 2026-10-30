import { ControlError, digest } from './control.mjs';

export const PREFIX = 'unified--';
const fields = ['id','name','deviceIds','filteringEnabled','blockedServices','ignoreQueryLog','ignoreStatistics'];
export function validateProfiles(value) {
  if (!Array.isArray(value) || value.length > 50) throw new ControlError('profiles', 'Expected at most 50 profiles');
  const ids = new Set(), devices = new Set();
  const profiles = value.map(p => {
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !fields.includes(k)) || fields.some(k => !Object.hasOwn(p,k))) throw new ControlError('profile_fields','Supply exactly the supported profile fields');
    if (typeof p.id !== 'string' || !/^[a-z][a-z0-9-]{0,38}[a-z0-9]$/.test(p.id) || ids.has(p.id)) throw new ControlError('profile_id','Profile IDs must be unique 2–40 character slugs');
    ids.add(p.id);
    if (typeof p.name !== 'string' || !p.name.trim() || p.name.length>80 || /[\u0000-\u001f\u007f]/u.test(p.name)) throw new ControlError('profile_name','Invalid profile name');
    if (!Array.isArray(p.deviceIds) || !p.deviceIds.length || p.deviceIds.length>100) throw new ControlError('devices','A profile needs 1–100 device ClientIDs');
    const deviceIds = p.deviceIds.map(id => {
      if (typeof id !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(id)) throw new ControlError('device_id','ClientID must be one DNS label');
      id=id.toLowerCase(); if (devices.has(id)) throw new ControlError('duplicate_device','A ClientID can belong to only one profile');
      devices.add(id);return id;
    });
    for (const k of ['filteringEnabled','ignoreQueryLog','ignoreStatistics']) if (typeof p[k] !== 'boolean') throw new ControlError('profile_boolean','Profile flags must be boolean');
    if (!Array.isArray(p.blockedServices) || p.blockedServices.length>128 || p.blockedServices.some(s=>typeof s!=='string'||!/^[a-z0-9_-]{1,80}$/.test(s))) throw new ControlError('services','Invalid blocked service IDs');
    return {id:p.id,name:p.name.trim(),deviceIds,filteringEnabled:p.filteringEnabled,blockedServices:[...new Set(p.blockedServices)],ignoreQueryLog:p.ignoreQueryLog,ignoreStatistics:p.ignoreStatistics};
  });
  if(devices.size>200)throw new ControlError('devices','At most 200 devices supported');
  return profiles;
}
export function clientFor(profile, previous={}) {
  return {...previous,name:PREFIX+profile.id,ids:profile.deviceIds,use_global_settings:false,
    filtering_enabled:profile.filteringEnabled,use_global_blocked_services:profile.blockedServices.length===0,
    blocked_services:profile.blockedServices,upstreams:[],tags:[],ignore_querylog:profile.ignoreQueryLog,ignore_statistics:profile.ignoreStatistics};
}
function inventory(clients) {
  if(!Array.isArray(clients))throw new ControlError('engine_schema','Invalid clients response',502);
  const map=new Map();
  for(const c of clients) {
    if(!c || typeof c.name!=='string' || !Array.isArray(c.ids) || c.ids.some(x=>typeof x!=='string') || map.has(c.name))throw new ControlError('engine_schema','Ambiguous persistent clients',502);
    map.set(c.name,c);
  }
  return map;
}
const stable = value => {
  if(Array.isArray(value))return value.map(stable);
  if(value && typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])]));
  return value;
};
export const inventoryHash = clients => digest(stable([...inventory(clients).values()].sort((a,b)=>a.name.localeCompare(b.name))));
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
// Compare owned fields, while retaining any unexposed fields returned by the engine.
export function matches(actual,expected) {
  return actual && Object.entries(expected).every(([key,value]) => same(actual[key],value));
}
export function planProfiles(profiles, clients) {
  profiles=validateProfiles(profiles); const map=inventory(clients), desired=new Map(), actions=[];
  const taken=new Map();
  for(const c of clients)for(const id of c.ids) {
    const key=id.toLowerCase();
    if(taken.has(key) && taken.get(key)!==c.name)throw new ControlError('engine_collision','Engine already has duplicate ClientIDs',409);
    taken.set(key,c.name);
  }
  for(const profile of profiles) {
    const name=PREFIX+profile.id, previous=map.get(name), next=clientFor(profile,previous);
    for(const id of profile.deviceIds) {
      const owner=taken.get(id);
      // Never steal an identifier from an unmanaged client. Transfers between
      // managed profiles require two explicitly reviewed syncs (remove then add).
      if(owner && owner!==name)throw new ControlError('device_collision','ClientID is already assigned on the engine',409);
    }
    desired.set(name,next);
    if(!previous)actions.push({type:'add',name,before:null,after:next});
    else if(!same(previous,next))actions.push({type:'update',name,before:previous,after:next});
  }
  for(const c of clients)if(c.name.startsWith(PREFIX)&&!desired.has(c.name))actions.push({type:'delete',name:c.name,before:c,after:null});
  return actions;
}
export async function checkedPlan(profiles,clients,engine) {
  profiles=validateProfiles(profiles);
  if(profiles.some(p=>p.blockedServices.length)) {
    if(typeof engine.listServices!=='function')throw new ControlError('engine_capability','Blocked-service catalogue required',503);
    const known=new Set(await engine.listServices());
    if(profiles.some(p=>p.blockedServices.some(s=>!known.has(s))))throw new ControlError('unknown_service','Blocked service not supported by this engine');
  }
  return planProfiles(profiles,clients);
}
export async function previewProfiles(profiles, engine) {
  const before=await engine.readClients();
  return {beforeHash:await inventoryHash(before),actions:await checkedPlan(profiles,before,engine)};
}
export async function applyProfiles(profiles, expectedHash, engine) {
  const original=await engine.readClients();
  if(!expectedHash || expectedHash!==await inventoryHash(original))throw new ControlError('drift','Clients changed since preview',409);
  const actions=await checkedPlan(profiles,original,engine),attempted=[],changes=[];let working=original;
  try {
    for(const action of actions) {
      const now=await engine.readClients();
      if(await inventoryHash(now)!==await inventoryHash(working))throw new ControlError('drift','Concurrent client edit',409);
      attempted.push(action);
      if(action.type==='add')await engine.addClient(action.after);
      else if(action.type==='update')await engine.updateClient(action.name,action.after);
      else await engine.deleteClient(action.name);
      const after=await engine.readClients(),actual=inventory(after).get(action.name);
      if(action.type==='delete' ? actual!==undefined : !matches(actual,action.after))throw new ControlError('readback','Client verification failed',502);
      // Detect unrelated external edits without masking them as part of our run.
      const expectedOthers=now.filter(c=>c.name!==action.name),actualOthers=after.filter(c=>c.name!==action.name);
      if(await inventoryHash(expectedOthers)!==await inventoryHash(actualOthers))throw new ControlError('drift','Concurrent unrelated client edit',409);
      working=after;changes.push({name:action.name,type:action.type});
    }
    if(actions.length)await engine.clearCache();
    return {state:'applied',changes,cachesCleared:actions.length>0};
  } catch(error) {
    const rollback=[];
    for(const action of attempted.reverse()) {
      try {
        const all=await engine.readClients(),current=inventory(all).get(action.name);
        if(action.before && matches(current,action.before)){rollback.push({name:action.name,state:'already_original'});continue;}
        if(!action.before && !current){rollback.push({name:action.name,state:'already_original'});continue;}
        if(action.type==='delete' ? current!==undefined : !matches(current,action.after)) {rollback.push({name:action.name,state:'manual_review_required'});continue;}
        if(action.before) {
          const collision=all.some(c=>c.name!==action.name && c.ids.some(id=>action.before.ids.some(old=>old.toLowerCase()===id.toLowerCase())));
          if(collision){rollback.push({name:action.name,state:'manual_review_required'});continue;}
          if(current)await engine.updateClient(action.name,action.before);else await engine.addClient(action.before);
        } else await engine.deleteClient(action.name);
        const restored=inventory(await engine.readClients()).get(action.name);
        rollback.push({name:action.name,state:action.before?matches(restored,action.before)?'restored':'manual_review_required':!restored?'restored':'manual_review_required'});
      } catch {rollback.push({name:action.name,state:'manual_review_required'});}
    }
    let cache='unchanged';if(attempted.length)try{await engine.clearCache();cache='cleared';}catch{cache='manual_review_required';}
    return {state:cache==='manual_review_required'||rollback.some(r=>r.state==='manual_review_required')?'partial_failure':'rolled_back',
      errorCode:error instanceof ControlError?error.code:'engine_error',changes,rollback,cache};
  }
}

