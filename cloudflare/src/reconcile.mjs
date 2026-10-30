import {applyRules,digest,preview,ControlError} from './control.mjs';
import {previewProfiles} from './profiles.mjs';
import {startProfileJob,stepProfileJob} from './profile-jobs.mjs';

// Only previously successful, explicitly applied revisions may be restored.
// Saving a draft is not approval and must never change the running engines.
export async function reconcile(store,engines) {
  const active=await store.activeJob();
  if(active){
    const profiles=await stepProfileJob(store,engines,active.id,active.version);
    return {state:['manual_review','rolled_back'].includes(profiles.state)?'degraded':'reconciling',rules:null,profiles};
  }
  const approvedRules=await store.appliedRules();
  if(approvedRules) {
    const plan=await preview(approvedRules.config,engines);
    if(Object.values(plan.targets).some(t=>!t.unchanged))return store.withLease(async()=>{
      await store.assertNoActiveJob();
      if((await store.appliedRules())?.id!==approvedRules.id)throw new ControlError('revision','Approved rules changed',409);
      const bound=await store.fenceEngines(engines);
      const expected={sift:await digest(await bound.sift.readRules()),adguard:await digest(await bound.adguard.readRules())};
      const rules=await applyRules(approvedRules.config,expected,bound);await store.audit(approvedRules.id,rules);
      return {state:rules.state==='applied'?'reconciling':'degraded',rules,profiles:null};
    });
  }
  const approvedProfiles=await store.appliedProfiles();
  if(approvedProfiles) {
    const plan=await previewProfiles(approvedProfiles.profiles,engines.sift);
    if(plan.actions.length){
      const profiles=await startProfileJob(store,engines,approvedProfiles.id,null,{restore:true});
      return {state:'reconciling',rules:null,profiles};
    }
  }
  return {state:approvedRules||approvedProfiles?'reconciled':'uninitialized',rules:approvedRules?{state:'unchanged'}:null,profiles:approvedProfiles?{state:'unchanged'}:null};
}
