export function lines(text){return [...new Set(text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))];}
export function scopeTabIndex(key,current,count){
  if(key==='Home')return 0;if(key==='End')return count-1;
  if(key==='ArrowRight')return (current+1)%count;if(key==='ArrowLeft')return (current+count-1)%count;
  return null;
}
export function domainRule(input){
  const raw=input.trim().replace(/\.$/,'');
  if(!raw||/[\s/@:#?%\\]/u.test(raw)||!raw.includes('.'))throw new Error('Nhập một tên miền, không kèm URL hoặc đường dẫn.');
  let host;try{host=new URL('https://'+raw).hostname.toLowerCase();}catch{throw new Error('Tên miền không hợp lệ.');}
  if(host.length>253||host.split('.').some(s=>!s||s.length>63||! /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(s))||/^\d+(?:\.\d+){3}$/.test(host))throw new Error('Tên miền không hợp lệ.');
  return '||'+host+'^';
}
export function usageFrom(headers){
  const integer=name=>{const v=headers.get(name);return v!==null&&/^\d+$/.test(v)&&Number.isSafeInteger(Number(v))?Number(v):null;};
  const read=integer('X-Unified-D1-Rows-Read'),written=integer('X-Unified-D1-Rows-Written');
  return {calls:integer('X-Unified-D1-Calls'),read,written,complete:headers.get('X-Unified-D1-Meta-Complete')==='true'&&read!==null&&written!==null};
}
export function deviceDohUrl(base,id,controlOrigin=globalThis.location?.origin){
  if(typeof id!=='string'||! /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(id))return '';
  try{const u=new URL(base);if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.origin===controlOrigin||u.pathname!=='/dns-query')return '';return u.href+'/'+encodeURIComponent(id);}catch{return '';}
}
export class APIError extends Error{constructor(message,status,data){super(message);this.status=status;this.data=data;}}
export class AdminAPI{
  #token='';#epoch=0;#pending=new Set();
  constructor({fetcher=(...args)=>globalThis.fetch(...args),onUsage=()=>{},onUnauthorized=()=>{}}={}){this.fetcher=fetcher;this.onUsage=onUsage;this.onUnauthorized=onUnauthorized;}
  lock(){this.#epoch++;this.#token='';for(const c of this.#pending)c.abort();this.#pending.clear();}
  async login(token){this.lock();this.#token=typeof token==='string'?token.trim():'';if(this.#token.length<32){this.lock();throw new Error('Token quản trị cần ít nhất 32 ký tự.');}try{return await this.request('/api/system');}catch(error){this.lock();throw error;}}
  async request(path,{method='GET',body}={}){
    if(! /^\/api\/[a-z0-9/-]+$/.test(path)||path.startsWith('//'))throw new Error('Chỉ gọi API quản trị cùng origin.');
    if(!this.#token)throw new APIError('Cần đăng nhập lại.',401);
    const epoch=this.#epoch,controller=new AbortController(),timer=setTimeout(()=>controller.abort(),30000);this.#pending.add(controller);
    try{
      const r=await this.fetcher(path,{method,headers:{Authorization:'Bearer '+this.#token,...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body),signal:controller.signal,cache:'no-store',credentials:'omit',redirect:'manual'});
      if(epoch!==this.#epoch)throw new DOMException('Đã khóa giao diện.','AbortError');
      this.onUsage(usageFrom(r.headers));
      if(r.type==='opaqueredirect'||(r.status>=300&&r.status<400))throw new APIError('API chuyển hướng ngoài dự kiến. Dừng thao tác và kiểm tra lại.',502);
      let data;try{data=await r.json();}catch{throw new APIError('Máy chủ trả về phản hồi không hợp lệ.',r.status);}
      if(epoch!==this.#epoch)throw new DOMException('Đã khóa giao diện.','AbortError');
      if(r.status===401){this.lock();this.onUnauthorized();throw new APIError('Token không hợp lệ hoặc đã hết hiệu lực.',401,data);}
      if(!r.ok)throw new APIError(data.error||(data.state==='rolled_back'?'Thay đổi đã được hoàn tác.':data.state==='partial_failure'?'Có thay đổi chưa hoàn tác xong. Kiểm tra trước khi thử lại.':'Thao tác chưa hoàn thành.'),r.status,data);
      return data;
    }finally{clearTimeout(timer);this.#pending.delete(controller);}
  }
}

if(typeof document!=='undefined')boot();
function boot(){
  const $=id=>document.getElementById(id),scopes=['commonRules','siftRules','adguardRules'];
  const empty=()=>({schemaVersion:1,commonRules:[],siftRules:[],adguardRules:[]});
  const initial=()=>({draft:empty(),saved:null,applied:null,preview:null,system:null,scope:'commonRules',busy:false,dirty:false,profiles:[],profilesSaved:null,profileDirty:false,profilePreview:null,selected:null,services:[],activeJob:null,runningJob:false,pauseJob:false,view:'rules'});
  let state=initial(),epoch=0;
  const api=new AdminAPI({onUsage:updateUsage,onUnauthorized:()=>lock('Token không hợp lệ hoặc đã hết hiệu lực.')});
  function updateUsage(u){$('meter-read').textContent=u.complete?u.read.toLocaleString('vi-VN'):'—';$('meter-write').textContent=u.complete?u.written.toLocaleString('vi-VN'):'—';$('meter-calls').textContent=u.calls===null?'—':String(u.calls);$('meter-complete').textContent=u.calls===null?'—':u.complete?'Đầy đủ':'Chưa đủ';}
  function notice(text,error=false){$('notice-text').textContent=text;$('notice').classList.toggle('error',error);}
  function lock(message='',focus=true){
    epoch++;api.lock();state=initial();$('profile-select').replaceChildren();$('profile-name').value='';$('profile-ids').value='';$('profiles-preview').replaceChildren();$('job-panel').hidden=true;
    for(const id of ['device-url','main-doh'])$(id).value='';$('device-select').replaceChildren();$('profile-services').replaceChildren();$('job-text').textContent='';for(const name of ['sift','adguard']){$(name+'-status').textContent='Chưa kiểm tra';$(name+'-dot').className='status-dot';}
    $('rules').value='';$('domain').value='';$('rule-preview').replaceChildren();$('rule-preview').hidden=true;$('admin-token').value='';$('workspace').hidden=true;$('login').hidden=false;$('login-error').textContent=message;updateUsage({calls:null,complete:false});if(focus)$('admin-token').focus();
  }
  function lineNumbers(){$('line-numbers').textContent=Array.from({length:$('rules').value.split('\n').length},(_,i)=>i+1).join('\n');}
  function controls(){
    for(const id of ['domain','block-domain','rules','save-rules','preview-rules','refresh'])$(id).disabled=state.busy;
    $('preview-rules').disabled=state.busy||state.dirty||!state.saved;
    $('apply-rules').disabled=state.busy||state.dirty||!state.preview||!state.system?.engineWritesEnabled;
    if(state.activeJob)$('apply-rules').disabled=true;
    $('apply-rules').title=state.system?.engineWritesEnabled?'Chỉ áp dụng sau khi xem trước.':'Ghi xuống engine đang khóa an toàn.';
    $('rule-state').textContent=state.dirty?'Có thay đổi chưa lưu':state.saved&&state.applied?.rules?.id===state.saved.id?'Bản nháp đã duyệt':'Chưa áp dụng';
    for(const id of ['new-profile','profile-select','profile-name','profile-ids','profile-filter','profile-services','generate-device','delete-profile','save-profiles','import-engine-rules','export-config','restore-config'])$(id).disabled=state.busy||!!state.activeJob;
    $('preview-profiles').disabled=state.busy||state.profileDirty||!state.profilesSaved||!!state.activeJob;
    $('apply-profiles').disabled=state.busy||state.profileDirty||!state.profilePreview||!state.system?.engineWritesEnabled||!!state.activeJob;
    $('restore-config').disabled=state.busy||!state.system?.engineWritesEnabled||!!state.activeJob;
    $('job-resume').disabled=state.busy||!state.activeJob||state.activeJob.state==='manual_review'||!state.system?.engineWritesEnabled;
    $('job-cancel').disabled=state.busy||!state.activeJob||!state.system?.engineWritesEnabled;
    $('job-pause').disabled=!state.runningJob;
    $('profiles-state').textContent=state.profileDirty?'Profile có thay đổi chưa lưu':state.profilesSaved?'Bản nháp v'+state.profilesSaved.id:'Chưa có bản nháp';
  }
  function changed(){state.draft[state.scope]=lines($('rules').value);state.dirty=true;state.preview=null;$('rule-preview').hidden=true;lineNumbers();controls();}
  async function action(fn){if(state.busy)return;const current=epoch;state.busy=true;controls();try{await fn();}catch(error){if(current===epoch){if(error.status===401)lock(error.message);else notice(error.name==='AbortError'?'Request bị ngắt. Tải lại trạng thái trước khi thử lại.':error.data?.code==='revision'?'Bản nháp đã đổi ở nơi khác. Tải lại trước khi lưu; nội dung đang soạn vẫn giữ trên tab.':error.message,true);}}finally{if(current===epoch){state.busy=false;controls();}}}
  async function hydrate(){
    const [saved,applied,profiles,job]=await Promise.all([api.request('/api/config'),api.request('/api/applied'),api.request('/api/profiles'),api.request('/api/profile-jobs/active')]);state.saved=saved;state.applied=applied;state.draft=structuredClone(saved?.config||empty());state.dirty=false;state.preview=null;state.profilesSaved=profiles;state.profiles=structuredClone(profiles?.profiles||[]);state.profileDirty=false;state.profilePreview=null;state.activeJob=job;$('rules').value=state.draft[state.scope].join('\n');lineNumbers();renderProfiles();renderJob();renderSystem();
    notice(state.system.demoMode?'Dữ liệu minh hoạ — không phải trạng thái live.':state.system.engineWritesEnabled?'Thay đổi chỉ có hiệu lực sau khi bạn áp dụng.':'Ghi xuống engine đang khóa an toàn. Bạn vẫn có thể lưu nháp và xem trước.');
  }
  $('login-form').addEventListener('submit',async event=>{
    event.preventDefault();if($('login-button').disabled)return;$('login-button').disabled=true;$('login-error').textContent='';
    try{state.system=await api.login($('admin-token').value);$('admin-token').value='';await hydrate();switchView('rules');$('login').hidden=true;$('workspace').hidden=false;controls();}
    catch(error){api.lock();$('admin-token').value='';$('login-error').textContent=error.message;}finally{$('login-button').disabled=false;}
  });
  $('lock').addEventListener('click',()=>lock());
  window.addEventListener('pagehide',()=>lock('',false));
  window.addEventListener('beforeunload',event=>{if(state.dirty||state.profileDirty){event.preventDefault();event.returnValue='';}});
  $('rules').addEventListener('input',changed);$('rules').addEventListener('scroll',()=>{$('line-numbers').scrollTop=$('rules').scrollTop;});
  $('block-domain').addEventListener('click',()=>{try{const rule=domainRule($('domain').value);const current=lines($('rules').value);if(!current.includes(rule))current.push(rule);$('rules').value=current.join('\n');$('domain').value='';changed();notice('Đã thêm vào bản đang soạn. Lưu nháp rồi xem trước để tiếp tục.');}catch(error){notice(error.message,true);$('domain').focus();}});
  const scopeTabs=Array.from(document.querySelectorAll('[data-scope]'));
  function selectScope(tab){
    if(state.busy||!scopes.includes(tab.dataset.scope))return;state.scope=tab.dataset.scope;
    for(const b of scopeTabs){b.setAttribute('aria-selected',String(b===tab));b.tabIndex=b===tab?0:-1;}
    $('rule-panel').setAttribute('aria-labelledby',tab.id);$('rules').value=state.draft[state.scope].join('\n');lineNumbers();
  }
  for(const tab of scopeTabs){
    tab.tabIndex=tab.getAttribute('aria-selected')==='true'?0:-1;
    tab.addEventListener('click',()=>selectScope(tab));
    tab.addEventListener('keydown',event=>{const next=scopeTabIndex(event.key,scopeTabs.indexOf(tab),scopeTabs.length);if(next===null||state.busy)return;event.preventDefault();selectScope(scopeTabs[next]);scopeTabs[next].focus();});
  }
  $('save-rules').addEventListener('click',()=>action(async()=>{
    state.preview=null;const saved=await api.request('/api/config',{method:'PUT',body:{expectedRevision:state.saved?.id??null,config:state.draft}});state.saved=saved;state.draft=structuredClone(saved.config);state.dirty=false;$('rules').value=state.draft[state.scope].join('\n');lineNumbers();notice('Đã lưu bản nháp v'+saved.id+'. Chưa thay đổi cấu hình engine.');
  }));
  $('preview-rules').addEventListener('click',()=>action(async()=>{
    const plan=await api.request('/api/sync/preview');state.preview=plan;const root=$('rule-preview');root.replaceChildren();const heading=document.createElement('h3');heading.textContent='Thay đổi dự kiến';root.append(heading);const grid=document.createElement('div');grid.className='preview-grid';root.append(grid);
    for(const [id,label] of [['sift','Sift'],['adguard','AdGuard']]){const t=plan.targets[id],section=document.createElement('section'),title=document.createElement('h3'),summary=document.createElement('p'),details=document.createElement('details'),toggle=document.createElement('summary'),pre=document.createElement('pre');title.textContent=label;summary.textContent='Thêm '+t.additions.length+' / Xóa '+t.removals.length;toggle.textContent='Xem các rule thay đổi';pre.textContent=[...t.additions.map(x=>'+ '+x),...t.removals.map(x=>'- '+x)].join('\n')||'Không có thay đổi.';details.append(toggle,pre);section.append(title,summary,details);grid.append(section);}
    root.hidden=false;notice('Đã xem trước bản nháp v'+plan.revision+'. '+(state.system.engineWritesEnabled?'Kiểm tra diff trước khi áp dụng.':'Ghi xuống engine vẫn đang khóa.'));
  }));
  $('apply-rules').addEventListener('click',()=>{if(!state.preview||!state.system.engineWritesEnabled||!confirm('Áp dụng bản nháp đã xem trước cho cả hai engine?'))return;action(async()=>{
    const plan=state.preview;state.preview=null;const result=await api.request('/api/sync/apply',{method:'POST',body:{revision:plan.revision,expectedHashes:Object.fromEntries(Object.entries(plan.targets).map(([id,t])=>[id,t.beforeHash]))}});if(result.state!=='applied')throw new APIError('Máy chủ chưa xác nhận áp dụng thành công.',502,result);state.applied=await api.request('/api/applied');if(state.applied.rules?.id!==plan.revision)throw new APIError('Bản đã duyệt thay đổi. Xem trước lại trước khi tiếp tục.',409);$('rule-preview').hidden=true;notice('Đã áp dụng và đọc lại cấu hình cả hai engine.');
  });});
  $('refresh').addEventListener('click',()=>{if((state.dirty||state.profileDirty)&&!confirm('Bỏ nội dung chưa lưu và tải lại cấu hình?'))return;action(async()=>{
    state.system=await api.request('/api/system');await hydrate();const status=await api.request('/api/engines');
    for(const e of status.engines){const name=e.name==='sift'?'sift':'adguard';$(name+'-status').textContent=e.apiReachable?'API đang phản hồi':'API không phản hồi';$(name+'-dot').className='status-dot '+(e.apiReachable?'ok':'bad');}
  });});
  function switchView(view){if(!['rules','devices','system'].includes(view))view='rules';state.view=view;for(const v of ['rules','devices','system'])$(v+'-view').hidden=v!==view;$('page-title').textContent={rules:'Rule chặn',devices:'Thiết bị & profile',system:'Hệ thống'}[view];for(const link of document.querySelectorAll('[data-view]')){if(link.dataset.view===view)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');}if(view==='devices'&&!state.services.length)action(async()=>{state.services=(await api.request('/api/services')).services;renderProfileForm();});}
  for(const link of document.querySelectorAll('[data-view]'))link.addEventListener('click',event=>{event.preventDefault();switchView(link.dataset.view);});
  function selected(){return state.profiles.find(p=>p.id===state.selected);}
  function renderProfiles(){const root=$('profile-select');root.replaceChildren();if(!selected())state.selected=state.profiles[0]?.id||null;for(const p of state.profiles){const option=document.createElement('option');option.value=p.id;option.textContent=(p.name||'Profile mới')+' · '+p.deviceIds.length+' thiết bị';root.append(option);}root.value=state.selected||'';$('profile-count').textContent=state.profiles.length+'/50 profile · '+state.profiles.reduce((n,p)=>n+p.deviceIds.length,0)+'/200 thiết bị';renderProfileForm();}
  function renderProfileForm(){const p=selected();$('profile-form').hidden=!p;if(!p)return;$('profile-name').value=p.name;$('profile-ids').value=p.deviceIds.join('\n');$('profile-filter').checked=p.filteringEnabled;$('profile-services').replaceChildren();for(const id of [...new Set([...state.services,...p.blockedServices])].sort()){const o=document.createElement('option');o.value=id;o.textContent=id;o.selected=p.blockedServices.includes(id);$('profile-services').append(o);}renderDeviceLinks();}
  function renderDeviceLinks(){const p=selected(),previous=$('device-select').value;$('device-select').replaceChildren();for(const id of p?.deviceIds||[]){const o=document.createElement('option');o.value=id;o.textContent=id;$('device-select').append(o);}if(p?.deviceIds.includes(previous))$('device-select').value=previous;$('device-url').value=deviceDohUrl(state.system?.dohUrl,$('device-select').value);}
  function profileChanged(){const p=selected();if(!p)return;p.name=$('profile-name').value;p.deviceIds=lines($('profile-ids').value).map(x=>x.toLowerCase());p.filteringEnabled=$('profile-filter').checked;p.blockedServices=Array.from($('profile-services').selectedOptions,o=>o.value);state.profileDirty=true;state.profilePreview=null;$('profiles-preview').hidden=true;renderDeviceLinks();controls();}
  $('profile-select').addEventListener('change',()=>{state.selected=$('profile-select').value;renderProfileForm();});
  for(const id of ['profile-name','profile-ids','profile-filter','profile-services'])$(id).addEventListener('input',profileChanged);
  $('profile-form').addEventListener('submit',event=>event.preventDefault());
  $('new-profile').addEventListener('click',()=>{if(state.profiles.length>=50){notice('Tối đa 50 profile.',true);return;}const id='profile-'+crypto.randomUUID().slice(0,8);state.profiles.push({id,name:'Profile mới',deviceIds:['device-'+crypto.randomUUID().slice(0,12).replace(/-/g,'')],filteringEnabled:true,blockedServices:[],ignoreQueryLog:true,ignoreStatistics:true});state.selected=id;state.profileDirty=true;state.profilePreview=null;renderProfiles();controls();});
  $('generate-device').addEventListener('click',()=>{$('profile-ids').value=[$('profile-ids').value,'device-'+crypto.randomUUID().slice(0,12).replace(/-/g,'')].filter(Boolean).join('\n');profileChanged();});
  $('delete-profile').addEventListener('click',()=>{if(!selected()||!confirm('Xóa profile khỏi nháp? Engine chỉ thay đổi khi bạn áp dụng.'))return;state.profiles=state.profiles.filter(p=>p.id!==state.selected);state.profileDirty=true;state.profilePreview=null;renderProfiles();controls();});
  $('device-select').addEventListener('change',()=>{$('device-url').value=deviceDohUrl(state.system?.dohUrl,$('device-select').value);});
  async function copy(value){if(!value)throw new Error('Chưa có URL hợp lệ.');try{await navigator.clipboard.writeText(value);notice('Đã sao chép URL.');}catch{notice('Không sao chép được. Bạn có thể chọn và sao chép ô URL.',true);}}
  $('copy-device').addEventListener('click',()=>action(()=>copy($('device-url').value)));$('copy-main-doh').addEventListener('click',()=>action(()=>copy($('main-doh').value)));
  $('save-profiles').addEventListener('click',()=>action(async()=>{state.profilesSaved=await api.request('/api/profiles',{method:'PUT',body:{expectedRevision:state.profilesSaved?.id??null,profiles:state.profiles}});state.profiles=structuredClone(state.profilesSaved.profiles);state.profileDirty=false;state.profilePreview=null;renderProfiles();notice('Đã lưu nháp profile. Chưa thay đổi engine.');}));
  $('preview-profiles').addEventListener('click',()=>action(async()=>{const plan=await api.request('/api/profiles/preview');state.profilePreview=plan;const root=$('profiles-preview');root.replaceChildren();const heading=document.createElement('h3');heading.textContent='Thay đổi profile dự kiến';root.append(heading);for(const a of plan.actions){const p=document.createElement('p');p.textContent=({add:'Thêm',update:'Cập nhật',delete:'Xóa'})[a.type]+' · '+a.name;root.append(p);}if(!plan.actions.length)root.append(document.createTextNode('Không có thay đổi dữ liệu; bạn vẫn có thể duyệt bản này.'));root.hidden=false;notice('Đã xem trước '+plan.actions.length+' thay đổi profile.');}));
  function renderJob(){const j=state.activeJob;$('job-panel').hidden=!j;if(!j)return;$('job-text').textContent=(j.state==='rolling_back'?'Đang hoàn tác, còn ':j.state==='manual_review'?'Cần kiểm tra thủ công: ':'Đã xác minh ')+j.completed+'/'+j.total+(j.errorCode?' · '+j.errorCode:'');$('job-progress').max=Math.max(j.total,1);$('job-progress').value=j.state==='rolling_back'?j.total-j.completed:j.completed;}
  async function runJob(job){state.runningJob=true;state.pauseJob=false;state.activeJob=job;try{for(let i=0;i<110&&!state.pauseJob;i++){
    if(['applied','rolled_back'].includes(job.state)){state.activeJob=null;state.applied=await api.request('/api/applied');renderJob();renderSystem();notice(job.state==='applied'?'Đã đồng bộ và xác minh profile.':'Đã hoàn tác tác vụ profile.');return;}
    if(job.state==='manual_review')throw new Error('Tác vụ cần kiểm tra thủ công. Không tự ghi đè thay đổi bên ngoài.');
    renderJob();controls();try{job=await api.request('/api/profile-jobs/'+job.id+'/step',{method:'POST',body:{expectedVersion:job.version}});}catch(error){if(error.data?.id){job=error.data;state.activeJob=job;renderJob();}throw error;}state.activeJob=job;
  }notice('Tiến độ đã lưu. Bạn có thể tiếp tục hoặc hoàn tác tác vụ.');}finally{state.runningJob=false;renderJob();}}
  $('apply-profiles').addEventListener('click',()=>{if(!state.profilePreview||!confirm('Áp dụng bản profile đã xem trước?'))return;action(async()=>{const p=state.profilePreview;state.profilePreview=null;const job=await api.request('/api/profiles/apply',{method:'POST',body:{revision:p.revision,expectedHash:p.beforeHash}});await runJob(job);});});
  $('job-pause').addEventListener('click',()=>{state.pauseJob=true;notice('Sẽ dừng gửi bước mới sau bước hiện tại.');});
  $('job-resume').addEventListener('click',()=>action(async()=>{const job=await api.request('/api/profile-jobs/active');if(job)await runJob(job);else{state.activeJob=null;renderJob();notice('Không còn tác vụ đang chạy.');}}));
  $('job-cancel').addEventListener('click',()=>{if(!state.activeJob||!confirm('Hoàn tác những thay đổi đã xác minh của tác vụ này?'))return;action(async()=>{const j=await api.request('/api/profile-jobs/'+state.activeJob.id);await runJob(await api.request('/api/profile-jobs/'+j.id+'/cancel',{method:'POST',body:{expectedVersion:j.version,confirm:true}}));});});
  function renderSystem(){$('main-doh').value=state.system?.dohUrl||'';$('system-writes').textContent=state.system?.engineWritesEnabled?'Được phép':'Đang khóa';$('system-restore').textContent=state.system?.automaticReconcileEnabled?'Được phép':'Chưa bật';$('system-rule-revision').textContent=state.applied?.rules?.id??'Chưa duyệt';$('system-profile-revision').textContent=state.applied?.profiles?.id??'Chưa duyệt';}
  $('import-engine-rules').addEventListener('click',()=>{if(state.dirty&&!confirm('Thay nội dung đang soạn bằng rule từ engine?'))return;action(async()=>{state.draft=(await api.request('/api/import/preview')).config;state.dirty=true;state.preview=null;$('rules').value=state.draft[state.scope].join('\n');lineNumbers();switchView('rules');notice('Đã đọc rule vào nháp trên tab. Lưu nháp và xem trước trước khi áp dụng.');});});
  $('export-config').addEventListener('click',()=>action(async()=>{const [config,profiles,applied]=await Promise.all([api.request('/api/config'),api.request('/api/profiles'),api.request('/api/applied')]);const blob=new Blob([JSON.stringify({schemaVersion:1,exportedAt:new Date().toISOString(),config,profiles,applied},null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='unified-dns-config.json';a.click();URL.revokeObjectURL(url);notice('Đã tạo bản cấu hình JSON; không chứa token quản trị.');}));
  $('restore-config').addEventListener('click',()=>{if(!confirm('Khôi phục cấu hình đã duyệt? Bản nháp chưa duyệt sẽ không được áp dụng.'))return;action(async()=>{for(let i=0;i<110;i++){const r=await api.request('/api/reconcile',{method:'POST',body:{confirm:true}});if(['reconciled','uninitialized'].includes(r.state)){await hydrate();notice(r.state==='uninitialized'?'Chưa có bản đã duyệt để phục hồi.':'Đã kiểm tra và phục hồi bản đã duyệt.');return;}if(r.profiles?.id){state.activeJob=r.profiles;renderJob();}if(r.state==='degraded')throw new Error('Phục hồi chưa hoàn tất; cần kiểm tra trạng thái.');}notice('Đã lưu tiến độ phục hồi; có thể tiếp tục.');});});
  lineNumbers();
}
