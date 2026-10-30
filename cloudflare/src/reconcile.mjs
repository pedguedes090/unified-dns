import {applyRules,digest} from './control.mjs';
import {applyProfiles,inventoryHash} from './profiles.mjs';

// Only previously successful, explicitly applied revisions may be restored.
// Saving a draft is not approval and must never change the running engines.
export async function reconcile(store,engines) {
  return store.withLease(async()=>{
    const approvedRules=await store.appliedRules(),approvedProfiles=await store.appliedProfiles();
    if(!approvedRules&&!approvedProfiles)return {state:'uninitialized',rules:null,profiles:null};
    engines=await store.fenceEngines(engines);
    let rules=null,profiles=null;
    if(approvedRules) {
      const expected={sift:await digest(await engines.sift.readRules()),adguard:await digest(await engines.adguard.readRules())};
      rules=await applyRules(approvedRules.config,expected,engines);await store.audit(approvedRules.id,rules);
      if(rules.state!=='applied')return {state:'degraded',rules,profiles:null};
    }
    if(approvedProfiles) {
      profiles=await applyProfiles(approvedProfiles.profiles,await inventoryHash(await engines.sift.readClients()),engines.sift);
      await store.auditProfiles(approvedProfiles.id,profiles);
      if(profiles.state!=='applied')return {state:'degraded',rules,profiles};
    }
    return {state:'reconciled',rules,profiles};
  });
}
