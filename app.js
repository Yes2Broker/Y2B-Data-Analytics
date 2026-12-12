/* ================================================================
   YES2BROKER — app.js  v8
   Multi-select filters | URL state | Card drill-down | Lifecycle
   Revisit metric | Closure/Visit rates | Totals
   ================================================================ */

// ── CONFIG ────────────────────────────────────────────────────
// All data flows through the authenticated server proxy (/api/db). No Supabase
// keys live in the browser — the dashboard returns nothing without a valid session.
const DB_PROXY = '/api/db';

const STATUS_ORDER = ['Inactive','New','Call Not Received','Active','Site Visit Schedule','Site Visit Done','Cold','Warm','Hot'];
const STATUS_COLORS = {
  'Inactive':'#ef4444','New':'#2563eb','Call Not Received':'#f59e0b',
  'Active':'#8b5cf6','Site Visit Schedule':'#06b6d4','Site Visit Done':'#10b981',
  'Cold':'#64748b','Warm':'#f97316','Hot':'#dc2626','Converted':'#10b981',
};
const PALETTE   = ['#2563eb','#059669','#d97706','#dc2626','#7c3aed','#0891b2','#db2777','#65a30d','#ea580c','#0284c7','#4f46e5','#0d9488','#b45309','#9333ea','#16a34a'];
const FY_MONTHS = ['Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec','Jan','Feb','Mar'];
const FONT      = 'Plus Jakarta Sans';
const Y2B_ID    = 'y2b';

// ── STATE ─────────────────────────────────────────────────────
let masterCache    = [];
let visitsCache    = [];
let convertedCache = [];
let hotCache       = [];   // hot_leads table (CRM Activity Report) — no longer used on Home
let hwCache        = [];   // hot_warm_clients table (ePanel Hot & Warm export) — source of Hot/Warm
let companies      = [];
let visitSourceConfig = {};   // normName(user) -> 'site_visit' | 'master_data' (overrides)
let activeCompany  = Y2B_ID;
let chartInstances = {};
let granularity    = 'monthly';
let compSelected   = new Set();
let allOwners=[], allSources=[], allStatuses=[], allProjects=[];

// Multi-select filter state
let fOwners  = new Set(); // empty = all
let fSources = new Set();
let fStatuses= new Set();
let fFrom='', fTo='';

// Table drill filter (set when KPI card clicked)
let drillFilter = null; // { field, value } or null
let activeDrillSection = null;

let _searchTimer = null;
const pgState = {};
const sectionRendered = {};

function getPg(id)   { if(!pgState[id]) pgState[id]={page:1,size:10}; return pgState[id]; }
function resetPg(id) { getPg(id).page=1; }
function invalidate(){ Object.keys(sectionRendered).forEach(k=>delete sectionRendered[k]); }

// ── NORMALISATION ─────────────────────────────────────────────
function normaliseValue(v){ return v?v.trim().replace(/\s+/g,' '):''; }
function titleCase(s){ return s.replace(/\w\S*/g,w=>w.charAt(0).toUpperCase()+w.slice(1).toLowerCase()); }
const CANONICAL = {
  'inactive':'Inactive','new':'New','call not received':'Call Not Received','cnr':'Call Not Received',
  'active':'Active','site visit schedule':'Site Visit Schedule','site visit scheduled':'Site Visit Schedule',
  'site visit done':'Site Visit Done','cold':'Cold','warm':'Warm','hot':'Hot','converted':'Converted',
  'booked':'Converted','booking':'Converted','booking done':'Converted',   // Booked = Converted
  '99acres':'99 Acres','99 acres':'99 Acres','magicbricks':'Magicbricks','magic bricks':'Magicbricks',
  'housing':'Housing','housing.com':'Housing','walk in':'Walk In','walkin':'Walk In',
  'facebook':'Facebook/Digital Marketing','facebook/digital marketing':'Facebook/Digital Marketing',
  'paid data':'Paid Data','paid':'Paid Data','channel partner':'Channel Partner',
  'just dial':'Just Dial','justdial':'Just Dial','sulekha':'Sulekha',
  'india property':'India Property','99 acres':'99 Acres',
  'refrence':'Reference','reference':'Reference',
};
function canon(v){
  if(!v) return '';
  const t=normaliseValue(v);
  const l=t.toLowerCase();
  return CANONICAL[t]||CANONICAL[l]||titleCase(t);
}
function callCount(r){
  const c=parseInt(r['Make Call Count']);
  if(!isNaN(c)&&c>0)return c;
  // null/0/empty: default to 1 UNLESS status is "New" (then keep 0)
  const status=(r['Status Name']||'').toLowerCase();
  return status==='new'?0:1;
}
function normaliseRow(r){
  const o={...r};
  if(o['Status Name']) o['Status Name']=canon(o['Status Name']);
  if(o['Source Name']) o['Source Name']=canon(o['Source Name']);
  if(o['Owner Name'])  o['Owner Name'] =titleCase(normaliseValue(o['Owner Name']));
  if(o['Project Name'])o['Project Name']=normaliseValue(o['Project Name']);
  return o;
}
// site_visit rows: canonicalise Source so it merges with the same vocabulary as
// leads' Source Name (e.g. "facebook" / "Facebook" -> "Facebook/Digital Marketing"),
// and clean up text fields so identical values don't appear as case-variant duplicates
// in filters/drills (e.g. "ZUNDAL" vs "Zundal").
function normaliseVisitRow(r){
  const o={...r};
  if(o['Source'])           o['Source']          =canon(o['Source']);
  if(o['Visit Done By'])    o['Visit Done By']   =titleCase(normaliseValue(o['Visit Done By']));
  if(o['Location'])         o['Location']        =titleCase(normaliseValue(o['Location']));
  if(o['CustomerName'])     o['CustomerName']    =normaliseValue(o['CustomerName']);
  if(o['Visited Project'])  o['Visited Project'] =normaliseValue(o['Visited Project']);
  return o;
}

// ── DATA ACCESS (via authenticated /api/db proxy) ─────────────
// Cookies are sent automatically on these same-origin requests. A 401 means
// the session expired -> bounce back to the login gate.
async function dbProxy(resource,method='GET',query='',body=null){
  const ctrl=new AbortController();
  const t=setTimeout(()=>ctrl.abort(),20000);
  try{
    const res=await fetch(DB_PROXY,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({resource,method,query,body}),signal:ctrl.signal});
    clearTimeout(t);
    if(res.status===401){showLogin();throw new Error('Session expired — please log in again.');}
    return res;
  }catch(e){clearTimeout(t);if(e.name==='AbortError')throw new Error(`Timeout on ${resource}`);throw e;}
}
async function sbFetch(table,params=''){
  const res=await dbProxy(table,'GET',params,null);
  if(!res.ok){let b='';try{b=await res.text();}catch(_){}throw new Error(`HTTP ${res.status}: ${b||res.statusText}`);}
  return res.json();
}
async function sbPost(table,body){
  const res=await dbProxy(table,'POST','',body);
  if(!res.ok){let b='';try{b=await res.text();}catch(_){}throw new Error(`[${res.status}] ${b}`);}
  return res.json();
}
async function sbDelete(table,filter){
  const res=await dbProxy(table,'DELETE',filter,null);
  if(!res.ok){let b='';try{b=await res.text();}catch(_){}throw new Error(`[${res.status}] ${b}`);}
  return true;
}
// Fetch a whole table 1,000 rows per request, several requests at a time.
// Ordered by id so pages never overlap or skip rows.
async function sbFetchAll(table,select='*',filter='',onProgress=null){
  const PAGE=1000,PARALLEL=4;let all=[],offset=0;
  while(true){
    const offs=Array.from({length:PARALLEL},(_,k)=>offset+k*PAGE);
    const pages=await Promise.all(offs.map(o=>{
      const parts=[`select=${select}`,'order=id.asc',`limit=${PAGE}`,`offset=${o}`];
      if(filter)parts.push(filter);
      return sbFetch(table,parts.join('&'));
    }));
    let done=false;
    for(const batch of pages){
      if(!Array.isArray(batch))throw new Error(`Bad response from ${table}`);
      all=all.concat(batch);
      if(batch.length<PAGE){done=true;break;}
    }
    if(onProgress)onProgress(all.length);
    if(done)break;
    offset+=PARALLEL*PAGE;
  }
  return all;
}

// ── BOOT ──────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded',()=>{
  Chart.register(ChartDataLabels);
  setupNav();
  loadFromURL();
  initAuthGate();
});

// ── AUTH GATE ─────────────────────────────────────────────────
async function initAuthGate(){
  try{
    const r=await fetch('/api/me');
    const d=await r.json();
    if(d.ok){ hideLogin(); loadAll(); }
    else     { showLogin(); }
  }catch(_){ showLogin(); }
}
function showLogin(){
  const el=document.getElementById('loginOverlay');
  if(el){el.style.display='flex';if(window.lucide)lucide.createIcons();setTimeout(()=>document.getElementById('loginPw')?.focus(),60);}
}
function hideLogin(){
  const el=document.getElementById('loginOverlay');
  if(el)el.style.display='none';
}
async function doLogin(){
  const inp=document.getElementById('loginPw');
  const err=document.getElementById('loginErr');
  const btn=document.getElementById('loginBtn');
  const pw=inp.value;
  if(!pw){err.textContent='Please enter the password.';return;}
  btn.disabled=true;btn.textContent='Signing in…';err.textContent='';
  try{
    const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pw})});
    const d=await r.json();
    if(d.ok){ inp.value=''; hideLogin(); openHomeOnLoad(); loadAll(); }
    else if(r.status===500){ err.textContent='Server auth is not configured. Contact the admin.'; }
    else { err.textContent='Incorrect password.'; inp.value=''; inp.focus(); }
  }catch(_){ err.textContent='Could not reach the server. Check your connection.'; }
  btn.disabled=false;btn.textContent='Unlock Dashboard';
}
// A fresh login always lands on Home (drop any remembered section)
function openHomeOnLoad(){
  const p=new URLSearchParams(window.location.search);p.delete('s');
  history.replaceState(null,'',p.toString()?`?${p}`:location.pathname);
}
async function doLogout(){
  try{ await fetch('/api/logout',{method:'POST'}); }catch(_){}
  location.reload();
}

// ── NAV ───────────────────────────────────────────────────────
function setupNav(){
  document.querySelectorAll('.nav-item').forEach(el=>{
    el.addEventListener('click',e=>{
      e.preventDefault();
      switchSection(el.dataset.section);
      if(window.innerWidth<=900)closeSidebar();
    });
  });
}
const TITLES={home:'Home',overview:'Lead Summary',platform:'Platform & Source',owner:'Owner-wise Leads',
  status:'Lead Status',calls:'Call Analytics',visits:'Site Visits',budget:'Budget & Property',
  converted:'Converted Leads',comparison:'Employee Comparison',lifecycle:'Lead Lifecycle',
  'leads-table':'All Leads',admin:'Admin',configuration:'Configuration'};

function switchSection(sec){
  document.querySelectorAll('.nav-item').forEach(n=>n.classList.toggle('active',n.dataset.section===sec));
  document.querySelectorAll('.section').forEach(s=>s.classList.remove('active'));
  const el=document.getElementById(`section-${sec}`);
  if(el)el.classList.add('active');
  document.getElementById('pageTitle').textContent=TITLES[sec]||sec;
  window.scrollTo({top:0,behavior:'smooth'});
  pushURL(sec);
  if(!sectionRendered[sec])renderSection(sec);
}
function toggleSidebar(){document.getElementById('sidebar').classList.toggle('open');document.getElementById('sidebarOverlay').classList.toggle('show');}
function closeSidebar(){document.getElementById('sidebar').classList.remove('open');document.getElementById('sidebarOverlay').classList.remove('show');}
function setGranularity(g,btn){granularity=g;document.querySelectorAll('.tg').forEach(b=>b.classList.toggle('active',b===btn));invalidate();const sec=document.querySelector('.section.active')?.id?.replace('section-','');if(sec)renderSection(sec);}

// ── URL STATE ─────────────────────────────────────────────────
function pushURL(sec){
  const p=new URLSearchParams(window.location.search);
  p.set('s',sec);
  if(fFrom)p.set('from',fFrom);else p.delete('from');
  if(fTo)p.set('to',fTo);else p.delete('to');
  if(fOwners.size)p.set('owners',[...fOwners].join(','));else p.delete('owners');
  if(fSources.size)p.set('sources',[...fSources].join(','));else p.delete('sources');
  if(fStatuses.size)p.set('statuses',[...fStatuses].join(','));else p.delete('statuses');
  history.replaceState(null,'',`?${p.toString()}`);
}
function loadFromURL(){
  const p=new URLSearchParams(window.location.search);
  if(p.get('from'))fFrom=p.get('from');
  if(p.get('to'))fTo=p.get('to');
  if(p.get('owners'))p.get('owners').split(',').forEach(v=>fOwners.add(v));
  if(p.get('sources'))p.get('sources').split(',').forEach(v=>fSources.add(v));
  if(p.get('statuses'))p.get('statuses').split(',').forEach(v=>fStatuses.add(v));
}

// ── MULTI-SELECT FILTER DROPDOWNS — EXCEL STYLE ──────────────
// Persistent state model: fOwners/fSources/fStatuses are Sets.
//   empty Set        = no filter (everything included)
//   non-empty Set    = ONLY those items included
// Excel UI: everything checked by default. Unchecking hides rows.
// A temporary "working set" is used while dropdown is open so Cancel can revert.

let msWorking = {};   // wrapperId -> Set of CHECKED (included) items while open

function buildFilterDropdowns(){
  buildMultiSelect('filterOwnerWrap',  allOwners,   fOwners,   'Owners');
  buildMultiSelect('filterSourceWrap', allSources,  fSources,  'Sources');
  buildMultiSelect('filterStatusWrap', allStatuses, fStatuses, 'Statuses');
  document.getElementById('filterFrom').value = fFrom;
  document.getElementById('filterTo').value   = fTo;
}

// Convert persistent set -> "checked items" set (empty persistent = all checked)
function checkedSetFor(persistentSet, allOpts){
  if (persistentSet.size === 0) return new Set(allOpts); // empty filter = all checked
  return new Set([...persistentSet]);
}

function buildMultiSelect(wrapperId, options, persistentSet, label) {
  const wrap = document.getElementById(wrapperId);
  if (!wrap) return;
  const filterActive = persistentSet.size > 0 && persistentSet.size < options.length;
  const btnTxt = filterActive
    ? `${label} <span class="ms-count">${persistentSet.size}</span>`
    : label;
  wrap.innerHTML = `
    <div class="ms-wrap" onclick="event.stopPropagation()">
      <button class="ms-btn${filterActive ? ' ms-active' : ''}"
              onclick="openMsDropdown('${wrapperId}', event)">
        <i data-lucide="filter" style="width:11px;height:11px;flex-shrink:0;pointer-events:none;opacity:.7"></i>
        ${btnTxt}
        <i data-lucide="chevron-down" class="ms-chevron" id="msChev_${wrapperId}"
           style="width:11px;height:11px;flex-shrink:0;pointer-events:none"></i>
      </button>
      <div class="ms-dropdown" id="ms_${wrapperId}" onclick="event.stopPropagation()">
        <div class="ms-search-wrap">
          <i data-lucide="search" style="position:absolute;left:10px;top:50%;transform:translateY(-50%);width:12px;height:12px;color:#94a3b8;pointer-events:none"></i>
          <input class="ms-search" type="text" placeholder="Search…"
                 oninput="filterMsOptions('${wrapperId}',this.value)"
                 onclick="event.stopPropagation()"/>
        </div>
        <div class="ms-options" id="mso_${wrapperId}"></div>
        <div class="ms-footer">
          <span class="ms-sel-count" id="msc_${wrapperId}"></span>
          <button class="ms-cancel" onclick="cancelMsDropdown('${wrapperId}');event.stopPropagation()">Cancel</button>
          <button class="ms-apply"  onclick="okMsDropdown('${wrapperId}');event.stopPropagation()">OK</button>
        </div>
      </div>
    </div>`;
  lucide.createIcons();
}

// Render option rows. Working set = currently checked items.
function renderMsOptions(allOpts, workingSet, wrapperId, filter = '') {
  const list = filter
    ? allOpts.filter(o => o.toLowerCase().includes(filter.toLowerCase()))
    : allOpts;

  // Tri-state for "Select All" based on VISIBLE list
  const visChecked = list.filter(o => workingSet.has(o)).length;
  const allVisChecked  = list.length > 0 && visChecked === list.length;
  const noneVisChecked = visChecked === 0;
  const partial = !allVisChecked && !noneVisChecked;

  const tick = '<svg viewBox="0 0 12 12"><polyline points="2,6 5,9 10,3" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const dash = '<svg viewBox="0 0 12 12"><line x1="3" y1="6" x2="9" y2="6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

  let html = `
    <div class="ms-opt ms-opt-all${allVisChecked ? ' ms-checked' : ''}${partial ? ' ms-partial' : ''}"
         onclick="toggleMsAll('${wrapperId}');event.stopPropagation()">
      <span class="ms-chk-box">${allVisChecked ? tick : (partial ? dash : '')}</span>
      <span class="ms-opt-label">(Select All${filter ? ' — Results' : ''})</span>
      <span class="ms-opt-badge">${list.length}</span>
    </div>
    <div class="ms-divider"></div>`;

  if (list.length === 0) {
    html += `<div class="ms-empty">No matches</div>`;
    return html;
  }

  list.forEach(o => {
    const checked = workingSet.has(o);
    html += `
      <div class="ms-opt${checked ? ' ms-checked' : ''}"
           onclick="toggleMsOption('${wrapperId}','${o.replace(/\\/g,'\\\\').replace(/'/g,"\\'")}');event.stopPropagation()">
        <span class="ms-chk-box">${checked ? tick : ''}</span>
        <span class="ms-opt-label">${escHtml(o)}</span>
      </div>`;
  });
  return html;
}

function openMsDropdown(wrapperId, event) {
  if (event) event.stopPropagation();
  const d = document.getElementById(`ms_${wrapperId}`);
  const isOpen = d.classList.contains('open');
  // Close all others (revert their working state silently)
  document.querySelectorAll('.ms-dropdown.open').forEach(el => {
    el.classList.remove('open');
    const id = el.id.replace('ms_','');
    const chev = document.getElementById(`msChev_${id}`);
    if (chev) chev.style.transform = '';
  });
  if (isOpen) return;

  // Initialise working set from persistent state
  const { set, all } = getMsState(wrapperId);
  msWorking[wrapperId] = checkedSetFor(set, all);

  d.classList.add('open');
  const chev = document.getElementById(`msChev_${wrapperId}`);
  if (chev) chev.style.transform = 'rotate(180deg)';

  // Render fresh options
  const optC = document.getElementById(`mso_${wrapperId}`);
  if (optC) optC.innerHTML = renderMsOptions(all, msWorking[wrapperId], wrapperId);
  updateMsCounter(wrapperId);

  const s = d.querySelector('.ms-search');
  if (s) { s.value=''; setTimeout(()=>s.focus(), 50); }
}

function closeMsDropdownUI(wrapperId){
  document.getElementById(`ms_${wrapperId}`)?.classList.remove('open');
  const chev = document.getElementById(`msChev_${wrapperId}`);
  if (chev) chev.style.transform = '';
}

// OK = commit working set to persistent, apply filters
function okMsDropdown(wrapperId){
  const { set, all } = getMsState(wrapperId);
  const working = msWorking[wrapperId] || new Set(all);
  set.clear();
  // If all checked -> empty persistent (no filter). Else store checked items.
  if (working.size < all.length) {
    working.forEach(v => set.add(v));
  }
  closeMsDropdownUI(wrapperId);
  buildFilterDropdowns();   // refresh button label/active state
  applyFilters();
}

// Cancel = discard working set, no change
function cancelMsDropdown(wrapperId){
  delete msWorking[wrapperId];
  closeMsDropdownUI(wrapperId);
}

// Outside click = same as Cancel for any open dropdown
document.addEventListener('click', () => {
  document.querySelectorAll('.ms-dropdown.open').forEach(el => {
    const id = el.id.replace('ms_','');
    delete msWorking[id];
    el.classList.remove('open');
    const chev = document.getElementById(`msChev_${id}`);
    if (chev) chev.style.transform = '';
  });
});

function getMsState(wrapperId) {
  if (wrapperId.includes('Owner'))  return { set: fOwners,  all: allOwners };
  if (wrapperId.includes('Source')) return { set: fSources, all: allSources };
  if (wrapperId.includes('Status')) return { set: fStatuses,all: allStatuses };
  return { set: new Set(), all: [] };
}

function getCurrentSearch(wrapperId){
  return document.querySelector(`#ms_${wrapperId} .ms-search`)?.value || '';
}

// Select All toggles only the VISIBLE (searched) items, Excel-style
function toggleMsAll(wrapperId) {
  const { all } = getMsState(wrapperId);
  const working = msWorking[wrapperId] || (msWorking[wrapperId] = new Set(all));
  const search = getCurrentSearch(wrapperId);
  const visible = search ? all.filter(o => o.toLowerCase().includes(search.toLowerCase())) : all;
  const allVisChecked = visible.every(o => working.has(o));
  if (allVisChecked) {
    visible.forEach(o => working.delete(o)); // uncheck all visible
  } else {
    visible.forEach(o => working.add(o));     // check all visible
  }
  rerenderMsOptions(wrapperId);
}

function toggleMsOption(wrapperId, val) {
  const { all } = getMsState(wrapperId);
  const working = msWorking[wrapperId] || (msWorking[wrapperId] = new Set(all));
  if (working.has(val)) working.delete(val);
  else working.add(val);
  rerenderMsOptions(wrapperId);
}

function rerenderMsOptions(wrapperId){
  const { all } = getMsState(wrapperId);
  const working = msWorking[wrapperId] || new Set(all);
  const search = getCurrentSearch(wrapperId);
  const optC = document.getElementById(`mso_${wrapperId}`);
  if (optC) optC.innerHTML = renderMsOptions(all, working, wrapperId, search);
  updateMsCounter(wrapperId);
}

function updateMsCounter(wrapperId){
  const { all } = getMsState(wrapperId);
  const working = msWorking[wrapperId] || new Set(all);
  const c = document.getElementById(`msc_${wrapperId}`);
  if (c) {
    c.textContent = working.size === all.length
      ? 'All selected'
      : working.size === 0
        ? 'None selected'
        : `${working.size} of ${all.length} selected`;
  }
}

function filterMsOptions(wrapperId, search) {
  rerenderMsOptions(wrapperId);
}

function applyFilters(){
  fFrom=document.getElementById('filterFrom')?.value||'';
  fTo  =document.getElementById('filterTo')?.value||'';
  drillFilter=null; activeDrillSection=null;
  invalidate();
  const sec=document.querySelector('.section.active')?.id?.replace('section-','');
  pushURL(sec||'home');
  if(sec)renderSection(sec);
}
function clearFilters(){
  fOwners.clear();fSources.clear();fStatuses.clear();
  fFrom='';fTo='';
  drillFilter=null;activeDrillSection=null;
  document.getElementById('filterFrom').value='';
  document.getElementById('filterTo').value='';
  buildFilterDropdowns();
  invalidate();
  const sec=document.querySelector('.section.active')?.id?.replace('section-','');
  pushURL(sec||'home');
  if(sec)renderSection(sec);
}

// ── DATA ACCESS ───────────────────────────────────────────────
function getCompanyLeads(){
  if(activeCompany===Y2B_ID){
    const claimed=new Set(companies.flatMap(c=>c.projects));
    return masterCache.filter(r=>!claimed.has(r['Project Name']));
  }
  const co=companies.find(c=>String(c.id)===String(activeCompany));
  if(!co)return[];
  const ps=new Set(co.projects);
  return masterCache.filter(r=>ps.has(r['Project Name']));
}

// Owners belonging to current company (for linking convertion/visits)
function getCompanyOwners(){
  return new Set(getCompanyLeads().map(r=>r['Owner Name']).filter(Boolean));
}

// ── CONVERSIONS (always from convertion table) ────────────────
// Scoped by PROJECT (same rule as leads), NOT by owner — because
// owners are shared across companies. A conversion belongs to the
// company that owns its "Project Name".
//   Y2B    : conversions whose project is NOT claimed by any custom company
//   Custom : conversions whose project is in that company's project list
function getCompanyConverted(){
  if(activeCompany===Y2B_ID){
    const claimed=new Set(companies.flatMap(c=>c.projects));
    return convertedCache.filter(r=>!claimed.has(r['Project Name']));
  }
  const co=companies.find(c=>String(c.id)===String(activeCompany));
  if(!co)return[];
  const ps=new Set(co.projects);
  return convertedCache.filter(r=>ps.has(r['Project Name']));
}
function getFilteredConverted(){
  const owners=getCompanyOwners();
  return getCompanyConverted().filter(r=>{
    if(fOwners.size   && !fOwners.has(r['Owner Name']))   return false;
    if(fSources.size  && !fSources.has(r['Source Name'])) return false;
    if(fFrom||fTo){
      const d=parseDate(r['Converted Date']);if(!d)return false;
      if(fFrom&&d<new Date(fFrom+'T00:00:00'))return false;
      if(fTo  &&d>new Date(fTo+'T23:59:59'))return false;
    }
    return true;
  });
}

// ── SITE VISITS ───────────────────────────────────────────────
// Each visit is sourced PER USER, controlled from the Configuration page:
//   'site_visit'  → read from the site_visit table (attributed by "Visit Done By")
//   'master_data' → derived from master_data leads (IsSiteVisitDone='Yes', by Owner)
// When a user has no override, the company DEFAULT applies, which reproduces the
// original behaviour exactly:
//   yes2broker (Y2B) → site_visit ;  custom company → master_data
// Returns a normalised list: {mobile, owner, by, date, location, project, name, _raw}
function visitSourceFor(user){
  return visitSourceConfig[normName(user)] || (activeCompany===Y2B_ID ? 'site_visit' : 'master_data');
}
function getCompanyVisits(){
  const isY2B=activeCompany===Y2B_ID;
  const out=[];

  // (a) master_data-derived visits — for users routed to 'master_data'
  getCompanyLeads().forEach(r=>{
    if(r['IsSiteVisitDone']!=='Yes')return;
    const owner=normName(r['Owner Name']);
    if(visitSourceFor(owner)!=='master_data')return;
    out.push({
      mobile:normMobile(r['Mobile No.']), owner, by:owner,
      date:r['Latest Site Visit Done Date']||'', location:r['Property Location']||'',
      project:r['Project Name']||'', name:`${r['FirstName']||''} ${r['LastName']||''}`.trim(),
      source:r['Source Name']||'', _raw:r
    });
  });

  // (b) site_visit-table visits — for users routed to 'site_visit'
  // For a custom company, scope these rows to that company's projects.
  let companyProjSet=null;
  if(!isY2B){
    companyProjSet=new Set((companies.find(c=>String(c.id)===String(activeCompany))?.projects)||[]);
  }
  visitsCache.forEach(r=>{
    const by=normName(r['Visit Done By']);
    if(visitSourceFor(by)!=='site_visit')return;
    if(companyProjSet){
      const projs=splitProjects(r['Visited Project']);
      if(!projs.some(p=>companyProjSet.has(p)))return;
    }
    out.push({
      mobile:normMobile(r['Mobile No.']), owner:by, by,
      date:r['Date']||'', location:r['Location']||'', project:r['Visited Project']||'',
      name:r['CustomerName']||'', source:r['Source']||'', _raw:r
    });
  });
  return out;
}
// Normalize phone: strip non-digits, keep last 10
function normMobile(v){
  const digits=String(v||'').replace(/\D/g,'');
  return digits.length>10?digits.slice(-10):digits;
}
// mobile -> Owner Name index from active company's leads (memoized)
let _mobileOwnerIndex=null,_mobileOwnerKey='';
function getMobileOwnerIndex(){
  const key=activeCompany+':'+masterCache.length;
  if(_mobileOwnerIndex&&_mobileOwnerKey===key)return _mobileOwnerIndex;
  const idx={};
  getCompanyLeads().forEach(r=>{const m=normMobile(r['Mobile No.']);if(m&&!idx[m])idx[m]=r['Owner Name']||'Unknown';});
  _mobileOwnerIndex=idx;_mobileOwnerKey=key;return idx;
}
function invalidateMobileIndex(){_mobileOwnerIndex=null;}
// Canonical person-name: trim, collapse spaces, Title Case. Blank -> 'Unknown'.
function normName(v){
  const t=normaliseValue(v);
  return t?titleCase(t):'Unknown';
}
// Filter visits by Date + Owner + Source — all read straight off each visit's own
// fields ("Date", "Visit Done By", "Source"), independent of any lead data.
// Owner/Source sets are normalised the same way the visit fields themselves are
// (normName / canon) so a selection like "Ravi Patel" or "Facebook/Digital
// Marketing" matches regardless of the exact casing stored in the row.
function getFilteredVisits(){
  const ownerSet =fOwners.size ?new Set([...fOwners].map(normName)) :null;
  const sourceSet=fSources.size?new Set([...fSources].map(canon))   :null;
  return getCompanyVisits().filter(v=>{
    if(ownerSet  && !ownerSet.has(v.owner))       return false;
    if(sourceSet && !sourceSet.has(v.source||'')) return false;
    if(fFrom||fTo){
      const d=parseDate(v.date);
      if(!d)return false;
      if(fFrom&&d<new Date(fFrom+'T00:00:00'))return false;
      if(fTo  &&d>new Date(fTo+'T23:59:59'))return false;
    }
    return true;
  }).sort((a,b)=>{
    const da=parseDate(a.date),db=parseDate(b.date);
    if(da&&db) return db-da;      // most recent visit first
    if(da) return -1;             // rows with a valid date sort before undated ones
    if(db) return 1;
    return 0;
  });
}
function getVisitsDoneCount(){ return getFilteredVisits().length; }
// Revisits = unique mobiles appearing 2+ times in the date-filtered visit list
function getRevisitCount(){
  const counts={};
  getFilteredVisits().forEach(v=>{if(v.mobile){counts[v.mobile]=(counts[v.mobile]||0)+1;}});
  return Object.values(counts).filter(c=>c>1).length;
}

function getFiltered(){
  return getCompanyLeads().filter(r=>{
    if(fOwners.size   && !fOwners.has(r['Owner Name']))   return false;
    if(fSources.size  && !fSources.has(r['Source Name'])) return false;
    if(fStatuses.size && !fStatuses.has(r['Status Name']))return false;
    if(fFrom||fTo){
      const d=parseDate(r['Created Date']);if(!d)return false;
      if(fFrom&&d<new Date(fFrom+'T00:00:00'))return false;
      if(fTo  &&d>new Date(fTo+'T23:59:59'))return false;
    }
    return true;
  });
}

// ── LOAD ──────────────────────────────────────────────────────
async function loadAll(){
  showLoading();
  document.getElementById('refreshBtn')?.classList.add('refreshing');
  try{
    updateLoadText('Connecting…');
    const test=await sbFetch('master_data','select=id&limit=1');
    if(!Array.isArray(test))throw new Error('Unexpected response — check API key');
    // Load all tables at the same time; the optional ones fail softly with a message.
    const prog={leads:0,visits:0,conversions:0,activity:0};
    const showProg=()=>updateLoadText(`Loading… ${prog.leads.toLocaleString()} leads · ${prog.visits.toLocaleString()} visits · ${prog.activity.toLocaleString()} activity rows`);
    showProg();
    const soft=(p,label,fallback)=>p.catch(e=>{console.error(label+' load failed:',e);showToast(`Could not load ${label}: ${e.message}`,'error');return fallback;});
    const hwP=soft(sbFetchAll('hot_warm_clients','*',''),'Hot & Warm clients',[]);
    const [mRows,vRows,cRows,hRows]=await Promise.all([
      sbFetchAll('master_data','*','',n=>{prog.leads=n;showProg();}),
      soft(sbFetchAll('site_visit','*','',n=>{prog.visits=n;showProg();}),'Site Visits',[]),
      soft(sbFetchAll('convertion','*','',n=>{prog.conversions=n;showProg();}),'Conversions',[]),
      soft(sbFetchAll('hot_leads','*','',n=>{prog.activity=n;showProg();}),'Hot Leads activity data',[]),
    ]);
    masterCache=mRows.map(normaliseRow);
    visitsCache=vRows.map(normaliseVisitRow);
    convertedCache=cRows.map(normaliseRow);
    hotCache=hRows;
    hwCache=await hwP;
    companies     =await loadCompanies();
    visitSourceConfig = await loadVisitSourceConfig();
    allProjects =[...new Set(masterCache.map(r=>r['Project Name']).filter(Boolean))].sort();
    // Owners list = lead owners + visit staff + conversion owners (so the filter
    // covers every name that appears anywhere, including Site Visits "Visit Done By")
    {
      const set=new Set(masterCache.map(r=>r['Owner Name']).filter(Boolean));
      visitsCache.forEach(r=>{const n=normName(r['Visit Done By']);if(n&&n!=='Unknown')set.add(n);});
      convertedCache.forEach(r=>{if(r['Owner Name'])set.add(r['Owner Name']);});
      allOwners=[...set].sort();
    }
    // Sources list = lead sources + site-visit sources (both canonicalised, so they
    // merge into the same labels instead of appearing as separate near-duplicates)
    allSources  =[...new Set([...masterCache.map(r=>r['Source Name']),...visitsCache.map(r=>r['Source'])].filter(Boolean))].sort();
    allStatuses =[...new Set(masterCache.map(r=>r['Status Name']).filter(Boolean))].sort();
    buildCompanySwitcher();updateCompanyBadge();buildFilterDropdowns();buildCompCheckboxes();
    showDashboard();
    const urlSec=new URLSearchParams(window.location.search).get('s')||'home';
    switchSection(urlSec);
    document.getElementById('lastUpdated').textContent='Updated '+new Date().toLocaleTimeString()+' · '+masterCache.length.toLocaleString()+' leads';
  }catch(err){showError(err.message);console.error(err);}
  finally{document.getElementById('refreshBtn')?.classList.remove('refreshing');}
}
async function loadData(){_properNouns=null;hwCache=[];masterCache=[];visitsCache=[];convertedCache=[];hotCache=[];companies=[];invalidate();invalidateMobileIndex();await loadAll();}
function updateLoadText(m){const el=document.querySelector('.load-text');if(el)el.textContent=m;}

// ── COMPANY CRUD ──────────────────────────────────────────────
async function loadCompanies(){
  try{
    const[cos,projs]=await Promise.all([sbFetch('companies','select=*&order=created_at'),sbFetch('company_projects','select=*')]);
    return cos.map(c=>({...c,projects:projs.filter(p=>p.company_id===c.id).map(p=>p.project_name)}));
  }catch(_){return[];}
}
// Load the per-user visit-source overrides from Supabase. Keyed by normName.
async function loadVisitSourceConfig(){
  try{
    const rows=await sbFetch('visit_source_config','select=*');
    const map={};
    (rows||[]).forEach(r=>{
      if(r.user_name && (r.source==='site_visit'||r.source==='master_data')){
        map[normName(r.user_name)]=r.source;
      }
    });
    return map;
  }catch(_){ return {}; }
}
function buildCompanySwitcher(){
  const wrap=document.getElementById('companySwitcher');if(!wrap)return;
  const list=[{id:Y2B_ID,name:'yes2broker (Y2B)'},...companies];
  wrap.innerHTML=list.map(c=>`<div class="cs-item${c.id===activeCompany?' active':''}" onclick="switchCompany('${c.id}')"><span class="cs-dot"></span>${escHtml(c.name)}</div>`).join('');
}
function switchCompany(id){
  activeCompany=id;drillFilter=null;activeDrillSection=null;
  fOwners.clear();fSources.clear();fStatuses.clear();fFrom='';fTo='';
  invalidate();invalidateMobileIndex();buildCompanySwitcher();updateCompanyBadge();buildFilterDropdowns();
  const sec=document.querySelector('.section.active')?.id?.replace('section-','');
  renderSection(sec||'home');
}
function updateCompanyBadge(){const b=document.getElementById('activeCompanyBadge');if(b)b.textContent=activeCompany===Y2B_ID?'yes2broker':companies.find(c=>c.id==activeCompany)?.name||'';}
function openCompanyModal(editId=null){
  const ex=editId?companies.find(c=>String(c.id)===String(editId)):null;
  document.getElementById('modalTitle').textContent=ex?`Edit — ${ex.name}`:'Create Company';
  document.getElementById('companyNameInput').value=ex?.name||'';
  document.getElementById('modalEditId').value=editId||'';
  document.getElementById('projectSearch').value='';
  renderProjectPicker(ex?.projects||[]);
  document.getElementById('companyModal').classList.add('open');lucide.createIcons();
}
function closeCompanyModal(){document.getElementById('companyModal').classList.remove('open');}
function renderProjectPicker(selected=[]){
  const search=(document.getElementById('projectSearch')?.value||'').toLowerCase().trim();
  const wrap=document.getElementById('projectPicker');if(!wrap)return;
  const checked=new Set([...selected,...[...document.querySelectorAll('#projectPicker input:checked')].map(i=>i.value)]);
  const ck=allProjects.filter(p=>checked.has(p)&&(!search||p.toLowerCase().includes(search)));
  const un=allProjects.filter(p=>!checked.has(p)&&(!search||p.toLowerCase().includes(search)));
  const item=(p,c)=>`<label class="proj-check${c?' checked':''}" data-project="${escHtml(p)}"><input type="checkbox" value="${escHtml(p)}"${c?' checked':''} onchange="this.closest('.proj-check').classList.toggle('checked',this.checked);updateProjCount()"/><span class="proj-name">${escHtml(p)}</span></label>`;
  wrap.innerHTML=[ck.length?`<div class="proj-section-label">Selected (${ck.length})</div>`:'', ...ck.map(p=>item(p,true)), ck.length&&un.length?`<div class="proj-section-divider"></div>`:'', un.length?`<div class="proj-section-label">Available</div>`:'', ...un.map(p=>item(p,false))].join('')||'<p style="padding:12px;color:#94a3b8;font-size:13px">No projects</p>';
  lucide.createIcons();
  updateProjCount();
}
function updateProjCount(){
  const el=document.getElementById('projSelCount');
  if(el)el.textContent=`${getSelectedProjects().length} of ${allProjects.length} selected`;
}
// Select All / Clear All — respects current search (only affects visible items if searching)
function selectAllProjects(checkAll){
  const search=(document.getElementById('projectSearch')?.value||'').toLowerCase().trim();
  // start from current selection
  const checked=new Set(getSelectedProjects());
  allProjects.forEach(p=>{
    if(search && !p.toLowerCase().includes(search))return; // only touch visible when searching
    if(checkAll)checked.add(p);else checked.delete(p);
  });
  renderProjectPicker([...checked]);
}
function getSelectedProjects(){return[...document.querySelectorAll('#projectPicker input:checked')].map(i=>i.value);}
function getSelectedProjectValues(){return getSelectedProjects();}
async function saveCompany(){
  const name=document.getElementById('companyNameInput').value.trim();
  const editId=document.getElementById('modalEditId').value;
  const sel=getSelectedProjects();
  if(!name){showToast('Enter a company name','error');return;}
  const btn=document.getElementById('saveCompanyBtn');btn.disabled=true;btn.textContent='Saving…';
  try{
    let cid=editId;
    if(!editId){const[c]=await sbPost('companies',{name});cid=c.id;}
    else await dbProxy('companies','PATCH',`id=eq.${editId}`,{name});
    await sbDelete('company_projects',`company_id=eq.${cid}`);
    if(sel.length)await sbPost('company_projects',sel.map(p=>({company_id:cid,project_name:p})));
    companies=await loadCompanies();buildCompanySwitcher();updateCompanyBadge();invalidate();buildFilterDropdowns();
    const sec=document.querySelector('.section.active')?.id?.replace('section-','');if(sec)renderSection(sec);
    closeCompanyModal();showToast(`"${name}" saved`,'success');
  }catch(err){showToast('Error: '+err.message,'error');}
  finally{btn.disabled=false;btn.textContent='Save Company';}
}
async function deleteCompany(id){
  const co=companies.find(c=>String(c.id)===String(id));
  showConfirm(`Delete "${co?.name||'this company'}"?`,'Leads return to yes2broker.',async()=>{
    try{
      await sbDelete('companies',`id=eq.${id}`);
      if(String(activeCompany)===String(id))activeCompany=Y2B_ID;
      companies=await loadCompanies();buildCompanySwitcher();updateCompanyBadge();invalidate();buildFilterDropdowns();
      const sec=document.querySelector('.section.active')?.id?.replace('section-','');if(sec)renderSection(sec);
      showToast('Company deleted','success');
    }catch(err){showToast('Error: '+err.message,'error');}
  });
}

// ── DATE / BUCKET ─────────────────────────────────────────────
function parseDate(s){
  if(s==null)return null;
  let t=String(s).trim();
  if(!t)return null;

  // Strip any time component: "2025-07-05 14:30:00", "5/7/2025 2:30 PM", "5-7-2025T10:00"
  t=t.split(/[ T]/)[0].trim();

  let day,month,year;

  // ISO: YYYY-MM-DD  (year first, 4 digits)
  let m=t.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
  if(m){ year=+m[1]; month=+m[2]; day=+m[3]; }
  else{
    // DD-MM-YYYY or DD/MM/YYYY  (day first — Indian format, our canonical)
    m=t.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2,4})$/);
    if(m){
      day=+m[1]; month=+m[2]; year=+m[3];
      if(year<100) year+=2000;          // 2-digit year → 20xx
      // If "day" > 12 it must be the day (unambiguous). If month>12 the
      // values are swapped (file was M-D-YYYY), so swap them back.
      if(month>12 && day<=12){ const tmp=day; day=month; month=tmp; }
    }
  }

  if(year==null||month==null||day==null) return null;
  if(month<1||month>12||day<1||day>31)   return null;

  const d=new Date(year,month-1,day);
  if(isNaN(d)) return null;
  // Reject impossible roll-overs (e.g. day=31 in a 30-day month became next month)
  if(d.getFullYear()!==year || d.getMonth()!==month-1 || d.getDate()!==day) return null;
  return d;
}
// Format ANY date input as DD-MM-YYYY. Returns '—' if unparseable/empty.
function fmtDate(s){
  const d=parseDate(s);
  if(!d)return '—';
  const dd=String(d.getDate()).padStart(2,'0');
  const mm=String(d.getMonth()+1).padStart(2,'0');
  return `${dd}-${mm}-${d.getFullYear()}`;
}
function bucketKey(d){
  if(!d)return null;
  if(granularity==='monthly')return`${d.toLocaleString('en-US',{month:'short'})} '${String(d.getFullYear()).slice(2)}`;
  if(granularity==='weekly'){const j=new Date(d.getFullYear(),0,1);const w=Math.ceil(((d-j)/86400000+j.getDay()+1)/7);return`W${String(w).padStart(2,'0')} '${String(d.getFullYear()).slice(2)}`;}
  return`${String(d.getDate()).padStart(2,'0')} ${d.toLocaleString('en-US',{month:'short'})} '${String(d.getFullYear()).slice(2)}`;
}
function bucketDate(k){
  if(!k)return new Date(0);
  try{
    const m1=k.match(/^([A-Z][a-z]{2})\s+'(\d{2})$/);if(m1)return new Date(2000+parseInt(m1[2]),new Date(`${m1[1]} 1`).getMonth(),1);
    const m2=k.match(/^(\d{2})\s+([A-Z][a-z]{2})\s+'(\d{2})$/);if(m2)return new Date(2000+parseInt(m2[3]),new Date(`${m2[2]} 1`).getMonth(),parseInt(m2[1]));
    const m3=k.match(/^W(\d{2})\s+'(\d{2})$/);if(m3)return new Date(2000+parseInt(m3[2]),0,1+(parseInt(m3[1])-1)*7);
  }catch(_){}
  return new Date(0);
}
function sortBuckets(keys){return[...keys].sort((a,b)=>bucketDate(a)-bucketDate(b));}
function buildTimeSeries(rows,dateCol='Created Date',groupCol=null){
  const map={};
  const minD=new Date('2020-01-01'),maxD=new Date(new Date().getFullYear()+2,11,31);
  rows.forEach(r=>{
    const d=parseDate(r[dateCol]);
    if(!d||d<minD||d>maxD)return;
    const k=bucketKey(d);if(!k)return;
    if(groupCol){const g=r[groupCol]||'Unknown';if(!map[k])map[k]={};map[k][g]=(map[k][g]||0)+1;}
    else map[k]=(map[k]||0)+1;
  });
  return map;
}

// ── CHART FACTORIES ───────────────────────────────────────────
// Make the x-axis label names ("Facebook/Digital Marketing", "Unknown", …)
// clickable so users can drill in even when the bar is too small to hit.
// Chart.js doesn't expose tick-label clicks reliably, so we bind native
// listeners straight to the canvas and snap the pointer to the nearest tick.
//   canvas    : the chart's <canvas>
//   getChart  : () => current Chart instance (re-read each event; survives redraws)
//   getLabels : () => current category labels
//   cb        : (label, index) => void  — same drill handler used by bars
function attachLabelInteract(canvas, getChart, getLabels, cb){
  if(!canvas || !cb) return;
  // Keep the latest refs on the element so a single listener set always uses
  // current data even after the chart is destroyed & rebuilt on the same canvas.
  canvas._lblChart  = getChart;
  canvas._lblLabels = getLabels;
  canvas._lblCb     = cb;
  if(canvas._lblBound) return;            // listeners already attached once
  canvas._lblBound = true;

  // Which category sits under (clientX,clientY)? -1 if not in the label strip.
  const hitIndex = (clientX, clientY) => {
    const chart  = canvas._lblChart && canvas._lblChart();
    const labels = canvas._lblLabels ? canvas._lblLabels() : [];
    if(!chart || !labels || !labels.length) return -1;
    const xScale = chart.scales && chart.scales.x;
    if(!xScale) return -1;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left, y = clientY - rect.top;
    // Vertical band: from just below the plot down to the canvas bottom, but
    // stop above a bottom legend so legend toggles aren't hijacked.
    const top = xScale.top - 2;
    let bottom = rect.height;
    const lg = chart.legend;
    if(lg && lg.options && lg.options.display && typeof lg.top==='number' && lg.top>xScale.top){
      bottom = Math.min(bottom, lg.top);
    }
    if(y < top || y > bottom) return -1;
    // Snap to nearest tick centre (rotation-proof, forgiving).
    let best=-1, bestDist=Infinity;
    for(let i=0;i<labels.length;i++){
      const px = xScale.getPixelForTick ? xScale.getPixelForTick(i) : xScale.getPixelForValue(i);
      const d = Math.abs(px - x);
      if(d < bestDist){ bestDist=d; best=i; }
    }
    return best;
  };

  canvas.addEventListener('click', (e)=>{
    const chart = canvas._lblChart && canvas._lblChart();
    if(!chart) return;
    // If a bar/point was clicked, Chart.js's own onClick handles it — skip.
    const onEl = chart.getElementsAtEventForMode(e,'nearest',{intersect:true},false);
    if(onEl && onEl.length) return;
    const idx = hitIndex(e.clientX, e.clientY);
    if(idx >= 0){
      const labels = canvas._lblLabels(), fn = canvas._lblCb;
      if(fn) fn(labels[idx], idx);
    }
  });

  // Pointer cursor when hovering a label (runs after Chart.js's own onHover,
  // so it wins for the label strip without disturbing bar-hover behaviour).
  canvas.addEventListener('mousemove', (e)=>{
    if(hitIndex(e.clientX, e.clientY) >= 0) canvas.style.cursor = 'pointer';
  });
}

function mkChart(id,type,labels,data,opts={}){
  if(chartInstances[id])chartInstances[id].destroy();
  const ctx=document.getElementById(id);if(!ctx)return;
  const isRound=type==='pie'||type==='doughnut';
  // Round charts must render in a fixed-height, centered box so they stay perfect
  // circles (otherwise the global canvas max-height clips them into ovals).
  if(isRound&&!ctx.parentElement.classList.contains('pie-box')){
    const box=document.createElement('div');
    box.className='pie-box';
    ctx.parentNode.insertBefore(box,ctx);
    box.appendChild(ctx);
  }
  const isMulti=Array.isArray(data)&&data.length&&typeof data[0]==='object'&&'data' in data[0];
  // Default datalabels for bar charts
  const defaultDl = type==='bar'
    ? {display:true,anchor:'end',align:'end',color:'#334155',font:{weight:'700',size:11,family:FONT},formatter:v=>v>0?v.toLocaleString():''}
    : {display:false};
  chartInstances[id]=new Chart(ctx,{
    type,
    data:{labels,datasets:isMulti?data:[{data,
      backgroundColor:opts.single?(type==='line'?'rgba(37,99,235,.08)':PALETTE[0]):PALETTE.slice(0,Math.max(labels.length,1)),
      borderColor:opts.single?(type==='line'?'#2563eb':undefined):undefined,
      borderWidth:type==='line'?2:(type==='bar'?0:1.5),
      fill:type==='line',tension:.4,pointRadius:type==='line'?3:0,pointHoverRadius:5,
      label:opts.label||'',
      ...opts.ds
    }]},
    options:{responsive:true,maintainAspectRatio:!isRound,animation:{duration:400,easing:'easeOutQuart'},
      layout:{padding:{top: type==='bar'?22:0}},
      onClick:(opts.onBarClick||opts.onSliceClick)?(evt,els)=>{
        if(els&&els.length){const idx=els[0].index;const cb=opts.onBarClick||opts.onSliceClick;cb(labels[idx],idx);}
      }:undefined,
      onHover:(opts.onBarClick||opts.onSliceClick)?(e,el)=>{e.native.target.style.cursor=el.length?'pointer':'default';}:undefined,
      plugins:{
        legend:{
          // Pie/doughnut: show a clickable legend so users can toggle (show/hide)
          // each slice. Chart.js handles the toggle + recalculates the chart.
          display:isRound||(isMulti&&type!=='bar'),
          position:'bottom',
          labels:{font:{family:FONT,size:11},padding:10,usePointStyle:true},
          onHover:isRound?(e)=>{e.native.target.style.cursor='pointer';}:undefined,
          onLeave:isRound?(e)=>{e.native.target.style.cursor='default';}:undefined,
        },
        datalabels:opts.dl||defaultDl,
        tooltip:{bodyFont:{family:FONT,size:12},titleFont:{family:FONT,size:12,weight:'600'}},
      },
      scales:(type==='bar'||type==='line')?{
        x:{stacked:!!opts.stacked,grid:{display:false},ticks:{font:{family:FONT,size:10},maxRotation:45}},
        y:{stacked:!!opts.stacked,beginAtZero:true,grid:{color:'#f1f5f9'},ticks:{font:{family:FONT,size:10}}}
      }:{},
      ...opts.extra}
  });
  // Make the x-axis label names clickable too (drill in even when the bar is tiny)
  if(opts.onBarClick) attachLabelInteract(ctx, ()=>chartInstances[id], ()=>labels, opts.onBarClick);
}

function mkScrollChart(wrapperId,type,allLabels,datasets,opts={}){
  const wrap=document.getElementById(wrapperId);if(!wrap)return;
  const id='sc_'+wrapperId;
  if(chartInstances[id]){chartInstances[id].destroy();delete chartInstances[id];}
  wrap.innerHTML='';
  wrap.style.cssText='overflow-x:auto;overflow-y:hidden;width:100%;padding-bottom:6px;-webkit-overflow-scrolling:touch;';
  const CHART_H=280;
  const PER=type==='bar'?56:44;
  const wW=wrap.offsetWidth||700;
  const totalW=Math.max(allLabels.length*PER,wW);
  const inner=document.createElement('div');
  inner.style.cssText=`width:${totalW}px;min-width:${totalW}px;height:${CHART_H}px;`;
  wrap.appendChild(inner);
  const canvas=document.createElement('canvas');
  canvas.width=totalW;canvas.height=CHART_H;
  canvas.style.cssText=`display:block;width:${totalW}px;height:${CHART_H}px;`;
  inner.appendChild(canvas);
  const isMulti=Array.isArray(datasets)&&datasets.length&&typeof datasets[0]==='object'&&'data' in datasets[0];
  const showLegend=isMulti&&datasets.length>1;

  // For stacked % view (source trend fix)
  let chartDatasets=isMulti?datasets:[{data:datasets,label:opts.label||'Value',
    backgroundColor:type==='line'?'rgba(37,99,235,.08)':PALETTE.slice(0,allLabels.length),
    borderColor:type==='line'?'#2563eb':undefined,
    borderWidth:type==='line'?2:0,fill:type==='line',tension:.4,
    pointRadius:type==='line'?3:0,pointHoverRadius:5,pointBackgroundColor:'#2563eb',
    ...opts.ds
  }];

  // Default datalabels for bar scroll charts — but NOT for stacked (they overlap and become unreadable)
  const defaultDl = (type==='bar' && !opts.stacked)
    ? {display:true,anchor:'end',align:'end',color:'#334155',font:{weight:'700',size:10,family:FONT},formatter:v=>v>0?v:undefined}
    : {display:false};

  // Click handler — fires with the clicked label when a bar/segment OR its
  // x-axis label (the bar "name") is clicked
  const onClickHandler = opts.onBarClick
    ? (evt, elements) => {
        if(elements && elements.length){
          opts.onBarClick(allLabels[elements[0].index], elements[0].index);
        }
      }
    : undefined;

  // Rich tooltip: for stacked charts show ALL segments at once on hover, sorted, with totals
  const stackedTooltip = opts.stacked ? {
    enabled:true,
    mode:'index',
    intersect:false,
    bodyFont:{family:FONT,size:12},
    titleFont:{family:FONT,size:13,weight:'700'},
    padding:12,
    boxPadding:5,
    itemSort:(a,b)=>b.raw-a.raw,            // sort segments high→low
    filter:(item)=>item.raw>0,              // hide zero segments
    callbacks:{
      title:(items)=>{
        if(!items.length) return '';
        const idx=items[0].dataIndex;
        if(opts.pct){
          // total = sum of raw counts for this period (if available)
          const totalRaw=chartDatasets.reduce((s,ds)=>s+((ds.rawCounts&&ds.rawCounts[idx])||0),0);
          return totalRaw>0
            ? `${allLabels[idx]}  ·  Total: ${totalRaw.toLocaleString()}`
            : `${allLabels[idx]}`;
        }
        const total=chartDatasets.reduce((s,ds)=>s+(ds.data[idx]||0),0);
        return `${allLabels[idx]}  ·  Total: ${total.toLocaleString()}`;
      },
      label:(ctx)=>{
        const idx=ctx.dataIndex;
        if(opts.pct){
          const ds=ctx.dataset;
          const cnt=(ds.rawCounts&&ds.rawCounts[idx]!=null)?ds.rawCounts[idx]:null;
          return cnt!=null
            ? `  ${ds.label}: ${cnt.toLocaleString()} (${ctx.raw}%)`
            : `  ${ds.label}: ${ctx.raw}%`;
        }
        const total=chartDatasets.reduce((s,dset)=>s+(dset.data[idx]||0),0);
        const share=total?Math.round(ctx.raw/total*100):0;
        return `  ${ctx.dataset.label}: ${ctx.raw.toLocaleString()} (${share}%)`;
      },
      labelColor:(ctx)=>({borderColor:ctx.dataset.backgroundColor,backgroundColor:ctx.dataset.backgroundColor,borderWidth:2,borderRadius:3}),
    }
  } : {
    enabled:true,
    bodyFont:{family:FONT,size:12},
    titleFont:{family:FONT,size:12,weight:'600'},
    callbacks:opts.pct?{label:ctx=>`${ctx.dataset.label}: ${ctx.raw}%`}:undefined
  };

  chartInstances[id]=new Chart(canvas,{
    type,data:{labels:allLabels,datasets:chartDatasets},
    options:{
      responsive:false,maintainAspectRatio:false,animation:{duration:300},
      layout:{padding:{top: type==='bar'?22:0}},
      interaction: opts.stacked ? {mode:'index',intersect:false} : {intersect:true},
      onClick: onClickHandler,
      onHover: opts.onBarClick ? (e,el)=>{ e.native.target.style.cursor = el.length ? 'pointer' : 'default'; } : undefined,
      plugins:{
        legend:{display:showLegend,position:'bottom',labels:{font:{family:FONT,size:11},padding:8,usePointStyle:true,boxWidth:8}},
        datalabels:opts.dl||defaultDl,
        tooltip:stackedTooltip,
      },
      scales:{
        x:{stacked:!!opts.stacked,grid:{display:false},ticks:{font:{family:FONT,size:10},maxRotation:45,autoSkip:false}},
        y:{stacked:!!opts.stacked,beginAtZero:true,grid:{color:'#f1f5f9'},ticks:{font:{family:FONT,size:10},
          callback:opts.pct?(v)=>v+'%':undefined
        }}
      }
    }
  });
  // x-axis label names clickable too (each scroll chart builds a fresh canvas)
  if(opts.onBarClick) attachLabelInteract(canvas, ()=>chartInstances[id], ()=>allLabels, opts.onBarClick);
  requestAnimationFrame(()=>{wrap.scrollLeft=totalW;});
}

// ── UI HELPERS ────────────────────────────────────────────────
function escHtml(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function setBadge(id,n){const el=document.getElementById(id);if(el)el.textContent=`${Number(n).toLocaleString()} records`;}
function pct(a,b){return b?Math.round(a/b*100)+'%':'0%';}
// Rate as text: "—" when nothing to divide by; one decimal under 1% (0.4%), else whole %
function fmtRate(a,b){if(!b)return'—';const v=a/b*100;if(v>0&&v<1){const t=v.toFixed(1);return(t==='1.0'?'1':t)+'%';}return Math.round(v)+'%';}
function badge(s){
  const l=(s||'').toLowerCase();
  if(l==='site visit done')    return`<span class="badge b-green">${escHtml(s)}</span>`;
  if(l==='site visit schedule')return`<span class="badge b-amber">${escHtml(s)}</span>`;
  if(l==='inactive')  return`<span class="badge b-red">${escHtml(s)}</span>`;
  if(l==='converted') return`<span class="badge b-green">${escHtml(s)}</span>`;
  if(l==='hot')       return`<span class="badge b-red">${escHtml(s)}</span>`;
  if(l==='warm')      return`<span class="badge b-amber">${escHtml(s)}</span>`;
  if(l==='cold')      return`<span class="badge b-grey">${escHtml(s)}</span>`;
  return`<span class="badge b-blue">${escHtml(s||'—')}</span>`;
}
function kpiCard(icon,val,label,cls='',drillFn=null){
  // Normalise the handler so inner double-quotes don't break the onclick="" attribute
  const handler = drillFn ? drillFn.replace(/"/g, "'") : null;
  const click = handler ? ` onclick="${handler}" title="Click to view details"` : '';
  return`<div class="kpi-card ${cls}"${click}><div class="kpi-icon-wrap"><i data-lucide="${icon}"></i></div><div class="kpi-val">${val}</div><div class="kpi-lbl">${label}${handler?'<span class="kpi-drill-hint">↗</span>':''}</div></div>`;
}
function fillTable(id,headers,rows,totals=null){
  const el=document.getElementById(id);if(!el)return;
  el.innerHTML='';
  const thead=el.createTHead(),hr=thead.insertRow();
  headers.forEach(h=>{const th=document.createElement('th');th.innerHTML=h;hr.appendChild(th);});
  const tb=el.createTBody();
  if(!rows.length){const tr=tb.insertRow(),td=tr.insertCell();td.colSpan=headers.length;td.style.cssText='padding:20px;text-align:center;color:#94a3b8;font-size:13px';td.textContent='No records';return;}
  rows.forEach(row=>{const tr=tb.insertRow();row.forEach(c=>{const td=tr.insertCell();td.innerHTML=c!=null?String(c):'—';});});
  if(totals){const tfoot=el.createTFoot(),tr=tfoot.insertRow();tr.style.cssText='background:#f1f5f9;font-weight:700;';totals.forEach(c=>{const td=tr.insertCell();td.style.cssText='padding:9px 13px;font-size:12.5px;color:#0a1628;';td.innerHTML=c!=null?String(c):'';});}
}
function renderPagination(cid,pgId,total){
  const pg=getPg(pgId),pages=Math.ceil(total/pg.size)||1;
  const wrap=document.getElementById(cid);if(!wrap)return;
  const sizes=[10,20,50,100,500];
  let h=`<div class="pg-wrap"><div class="pg-info">Showing ${Math.min((pg.page-1)*pg.size+1,total).toLocaleString()}–${Math.min(pg.page*pg.size,total).toLocaleString()} of ${total.toLocaleString()}</div>`;
  h+=`<div class="pg-size-wrap">Rows:${sizes.map(s=>`<button class="pg-size-btn${pg.size===s?' active':''}" onclick="setPgSize('${pgId}',${s})">${s}</button>`).join('')}</div>`;
  h+=`<div class="pg-btns"><button onclick="goPg('${pgId}',${pg.page-1})"${pg.page===1?' disabled':''}>&#8249;</button>`;
  getPageRange(pg.page,pages).forEach(p=>{h+=p==='...'?`<button disabled style="border:none;background:none;color:#94a3b8">…</button>`:`<button class="${p===pg.page?'active':''}" onclick="goPg('${pgId}',${p})">${p}</button>`;});
  h+=`<button onclick="goPg('${pgId}',${pg.page+1})"${pg.page===pages?' disabled':''}>&#8250;</button></div></div>`;
  wrap.innerHTML=h;
}
function getPageRange(c,t){if(t<=7)return Array.from({length:t},(_,i)=>i+1);if(c<=4)return[1,2,3,4,5,'...',t];if(c>=t-3)return[1,'...',t-4,t-3,t-2,t-1,t];return[1,'...',c-1,c,c+1,'...',t];}
function goPg(pgId,p){if(p<1)return;getPg(pgId).page=p;const sec=document.querySelector('.section.active')?.id?.replace('section-','');if(sec)renderSection(sec);lucide.createIcons();}
function setPgSize(pgId,s){getPg(pgId).size=s;getPg(pgId).page=1;const sec=document.querySelector('.section.active')?.id?.replace('section-','');if(sec)renderSection(sec);lucide.createIcons();}
function scrollToTable(id){setTimeout(()=>{const el=document.getElementById(id);if(el)el.scrollIntoView({behavior:'smooth',block:'start'});},80);}

// Lead row helpers
const LEAD_H=['Name','Mobile','Project','Status','Source','Owner','Calls','Created'];
function leadRow(r){return[`${r['FirstName']||''} ${r['LastName']||''}`.trim()||'—',`<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,escHtml(r['Project Name']||'—'),badge(r['Status Name']),escHtml(r['Source Name']||'—'),escHtml(r['Owner Name']||'—'),`<span class="mono">${callCount(r)}</span>`,`<span class="mono">${fmtDate(r['Created Date'])}</span>`];}

// Visit drill row (works on normalised visit objects {date,by,name,mobile,location,project})
const VISIT_H=['Date','Staff','Customer','Mobile','Location','Project','Source'];
function visitRowFmt(v){return[`<span class="mono">${fmtDate(v.date)}</span>`,escHtml(v.by||'—'),escHtml(v.name||'—'),`<span class="mono">${escHtml(v.mobile||'—')}</span>`,escHtml(v.location||'—'),v.project?escHtml(v.project):'—',v.source?escHtml(v.source):'—'];}

// Split a "A / B / C" visited-project string into individual project names
function splitProjects(s){
  if(!s)return['Unknown'];
  return String(s).split('/').map(p=>p.trim()).filter(Boolean);
}

// ── DRILL-DOWN MODAL ──────────────────────────────────────────
let _drillData = { title:'', headers:[], rows:[] };

function stripHtml(s){
  if(s==null) return '';
  const tmp=document.createElement('div');
  tmp.innerHTML=String(s);
  return (tmp.textContent||tmp.innerText||'').trim();
}

function showDrill(title,rows,headers){
  // store clean data for export (strip any HTML in cells)
  _drillData = {
    title,
    headers: headers.map(h=>stripHtml(h)),
    rows: rows.map(r=>r.map(c=>stripHtml(c)))
  };
  let m=document.getElementById('drilldownModal');
  if(!m){
    m=document.createElement('div');m.id='drilldownModal';m.className='modal-overlay';
    m.innerHTML=`<div class="modal" style="max-width:960px;max-height:88vh">
      <div class="modal-header">
        <h3 id="drillTitle"></h3>
        <button class="modal-close" onclick="document.getElementById('drilldownModal').classList.remove('open')"><i data-lucide="x"></i></button>
      </div>
      <div class="modal-body" style="padding:0;overflow-y:auto"><div class="tbl-scroll"><table id="drillTable"></table></div></div>
      <div class="modal-footer">
        <span id="drillCount" style="font-size:12px;color:#94a3b8;margin-right:auto"></span>
        <button class="btn-export" onclick="exportDrillToExcel()"><i data-lucide="download" style="width:14px;height:14px"></i> Export to Excel</button>
        <button class="btn-secondary" onclick="document.getElementById('drilldownModal').classList.remove('open')">Close</button>
      </div>
    </div>`;
    document.body.appendChild(m);
  }
  document.getElementById('drillTitle').textContent=title;
  document.getElementById('drillCount').textContent=`${rows.length.toLocaleString()} records`;
  fillTable('drillTable',headers,rows);
  m.classList.add('open');
  lucide.createIcons();
}

function exportDrillToExcel(){
  if(!_drillData.rows.length){ showToast('No data to export','error'); return; }
  try{
    const aoa=[_drillData.headers, ..._drillData.rows];
    const ws=XLSX.utils.aoa_to_sheet(aoa);
    // Auto column widths
    ws['!cols']=_drillData.headers.map((h,i)=>{
      const maxLen=Math.max(h.length, ..._drillData.rows.map(r=>String(r[i]||'').length));
      return {wch:Math.min(Math.max(maxLen+2,10),50)};
    });
    const wb=XLSX.utils.book_new();
    const sheetName=(_drillData.title||'Data').replace(/[\\/?*\[\]:]/g,'').slice(0,28)||'Data';
    XLSX.utils.book_append_sheet(wb,ws,sheetName);
    const company=activeCompany===Y2B_ID?'yes2broker':(companies.find(c=>c.id==activeCompany)?.name||'company');
    const date=new Date().toISOString().split('T')[0];
    const fname=`${company}_${(_drillData.title||'export').replace(/[^a-z0-9]+/gi,'_')}_${date}.xlsx`.toLowerCase();
    XLSX.writeFile(wb,fname);
    showToast(`Exported ${_drillData.rows.length} records`,'success');
  }catch(err){ showToast('Export failed: '+err.message,'error'); }
}

// ── CUSTOM DIALOGS ────────────────────────────────────────────
function showToast(msg,type='success'){
  let t=document.getElementById('toastEl');
  if(!t){t=document.createElement('div');t.id='toastEl';document.body.appendChild(t);}
  t.className=`toast toast-${type}`;
  t.innerHTML=`<i data-lucide="${type==='success'?'check-circle':'alert-circle'}" style="width:15px;height:15px;flex-shrink:0"></i><span>${escHtml(msg)}</span>`;
  t.classList.add('show');lucide.createIcons();
  clearTimeout(t._t);t._t=setTimeout(()=>t.classList.remove('show'),3500);
}
function showConfirm(title,msg,onOk){
  let m=document.getElementById('confirmModal');
  if(!m){m=document.createElement('div');m.id='confirmModal';m.className='modal-overlay';
    m.innerHTML=`<div class="modal" style="max-width:400px"><div class="modal-header"><h3 id="confirmTitle"></h3></div><div class="modal-body"><p id="confirmMsg" style="font-size:14px;color:#475569"></p></div><div class="modal-footer"><button class="btn-secondary" onclick="document.getElementById('confirmModal').classList.remove('open')">Cancel</button><button class="btn-danger" id="confirmOk">Delete</button></div></div>`;
    document.body.appendChild(m);}
  document.getElementById('confirmTitle').textContent=title;
  document.getElementById('confirmMsg').textContent=msg;
  document.getElementById('confirmOk').onclick=()=>{m.classList.remove('open');onOk();};
  m.classList.add('open');
}

// ── SECTION ROUTER ────────────────────────────────────────────
const RENDERERS={home:renderHome,overview:renderOverview,platform:renderPlatform,owner:renderOwner,
  status:renderStatus,calls:renderCalls,visits:renderVisits,budget:renderBudget,
  converted:renderConverted,comparison:renderComparison,lifecycle:renderLifecycle,
  'leads-table':renderLeadsTable,admin:renderAdmin,configuration:renderConfiguration};
function renderSection(sec){if(!masterCache.length&&sec!=='admin')return;sectionRendered[sec]=true;try{if(RENDERERS[sec])RENDERERS[sec]();lucide.createIcons();}catch(e){console.error('Render error',sec,e);}}
async function loadSection(sec){renderSection(sec);}

function drillByStatus(status){
  // These two are sourced authoritatively in the Status section, so their drills
  // come from the same places (configured visits / convertion table), not master_data.
  if(status==='Site Visit Done'){ drillVisits('all'); return; }
  if(status==='Converted'){
    const conv=getFilteredConverted();
    const getName=r=>(`${r['FirstName']||''} ${r['LastName']||''}`.trim())||r['CustomerName']||'—';
    const rows=conv.map(r=>[
      escHtml(getName(r)),
      `<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,
      escHtml(r['Project Name']||'—'),
      escHtml(r['Owner Name']||'—'),
      escHtml(r['Source Name']||'—'),
      `<span class="mono">${fmtDate(r['Converted Date']||r['Created Date'])}</span>`
    ]);
    showDrill(`Converted (${conv.length})`,rows,['Customer','Mobile','Project','Owner','Source','Date']);
    return;
  }
  const d=getFiltered().filter(r=>r['Status Name']===status);
  showDrill(`${status} Leads (${d.length})`,d.map(leadRow),LEAD_H);
}
function drillBySource(src){
  const d=getFiltered().filter(r=>r['Source Name']===src);
  showDrill(`${src} Leads (${d.length})`,d.map(leadRow),LEAD_H);
}
// Conversion drills (by owner / source) — from filtered conversions
function drillConvByOwner(owner){
  const rows=getFilteredConverted().filter(r=>r['Owner Name']===owner);
  const getName=r=>(`${r['FirstName']||''} ${r['LastName']||''}`.trim())||r['CustomerName']||'—';
  showDrill(`Conversions by ${owner} (${rows.length})`,
    rows.map(r=>[escHtml(getName(r)),`<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,escHtml(r['Project Name']||'—'),escHtml(r['Source Name']||'—'),`<span class="mono">${fmtDate(r['Converted Date']||r['Created Date'])}</span>`]),
    ['Customer','Mobile','Project','Source','Date']);
}
function drillConvBySource(src){
  const rows=getFilteredConverted().filter(r=>r['Source Name']===src);
  const getName=r=>(`${r['FirstName']||''} ${r['LastName']||''}`.trim())||r['CustomerName']||'—';
  showDrill(`Conversions from ${src} (${rows.length})`,
    rows.map(r=>[escHtml(getName(r)),`<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,escHtml(r['Project Name']||'—'),escHtml(r['Owner Name']||'—'),`<span class="mono">${fmtDate(r['Converted Date']||r['Created Date'])}</span>`]),
    ['Customer','Mobile','Project','Owner','Date']);
}
// Budget drills
function drillByProperty(prop){
  const d=getFiltered().filter(r=>(r['Property']||'Unknown')===prop);
  showDrill(`${prop} Leads (${d.length})`,d.map(leadRow),LEAD_H);
}
function drillByBhk(bhk){
  const d=getFiltered().filter(r=>(r['Property Type']||'Unknown')===bhk);
  showDrill(`${bhk} Leads (${d.length})`,d.map(leadRow),LEAD_H);
}

// Status breakdown for a single owner — clean count table
function showOwnerStatusBreakdown(owner){
  const d=getFiltered().filter(r=>r['Owner Name']===owner);
  const sm={};d.forEach(r=>{const s=r['Status Name']||'Unknown';sm[s]=(sm[s]||0)+1;});
  const ordered=[...STATUS_ORDER,...Object.keys(sm).filter(s=>!STATUS_ORDER.includes(s))].filter(s=>sm[s]);
  const total=d.length;
  const rows=ordered.map(s=>[
    badge(s),
    `<span class="mono">${sm[s].toLocaleString()}</span>`,
    `<span class="mono">${total?Math.round(sm[s]/total*100):0}%</span>`
  ]);
  showDrill(`${owner} — Status Breakdown (${total.toLocaleString()} leads)`,rows,['Status','Count','Share %']);
}

// Trend-chart period click → show the FULL lead list for that period (the bar's
// total), not a category breakdown. Used by both the Source Trend and Status
// Trend charts, where each bar's total is the leads created in that period.
function drillPeriodLeads(period){
  const d=getFiltered().filter(r=>{
    const dt=parseDate(r['Created Date']);
    return dt && bucketKey(dt)===period;
  });
  showDrill(`${period} — Leads (${d.length.toLocaleString()})`,d.map(leadRow),LEAD_H);
}

// ── METRICS ───────────────────────────────────────────────────
function getMetrics(d){
  const totalLeads  =d.length;
  const totalCalls  =d.reduce((s,r)=>s+callCount(r),0);
  // Visits & closures come from dedicated sources via helper functions
  const visitsDone  =getVisitsDoneCount();
  const revisits    =getRevisitCount();
  const converted   =getFilteredConverted().length;
  const inactive    =d.filter(r=>r['Status Name']==='Inactive').length;
  const warm        =d.filter(r=>r['Status Name']==='Warm').length;
  const hot         =d.filter(r=>r['Status Name']==='Hot').length;
  const active      =d.filter(r=>!['Inactive','Converted'].includes(r['Status Name']));
  const visitRate   =totalCalls>0?Math.round(visitsDone/totalCalls*100):0;
  const closureRate =visitsDone>0?Math.round(converted/visitsDone*100):0;
  const revisitRate =visitsDone>0?Math.round(revisits/visitsDone*100):0;
  return{totalLeads,totalCalls,visitsDone,revisits,converted,inactive,warm,hot,active:active.length,visitRate,closureRate,revisitRate};
}

// ── HOT LEADS (hot_leads table = CRM Activity Report) ─────────
// Each upload row is one status change. A client counts as Hot only if their
// LATEST status change (by Created Date, per mobile) is Hot. A hot client whose
// mobile appears in the conversion table is shown as Closed.
const HOT_DETAILS_RE=/^\s*([^:]*):\s*([^,]*),\s*(.*?)\s*\(([^)]*)\)\s*,\s*Description:\s*([\s\S]*)$/;
function parseHotDetails(s){
  const m=HOT_DETAILS_RE.exec(String(s||''));
  if(!m)return{propertyFor:'',property:'',bhk:'',status:'',description:''};
  return{propertyFor:m[1].trim(),property:m[2].trim(),bhk:m[3].trim(),status:m[4].trim(),description:m[5].trim()};
}
// Full timestamp for "DD/MM/YYYY hh:mm:ss AM" (parseDate drops the time)
function parseDateTime(s){
  const d=parseDate(s);if(!d)return null;
  const m=/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?/i.exec(String(s));
  if(m){let h=+m[1];const ap=(m[4]||'').toUpperCase();if(ap==='PM'&&h<12)h+=12;if(ap==='AM'&&h===12)h=0;d.setHours(h,+m[2],+(m[3]||0));}
  return d;
}
// ── NOTE CLEANUP (free, no AI) ────────────────────────────────
// Tidies the employee's free-text note for display: spelling fixes for words
// common in our CRM notes, frequent grammar slips, real-estate formatting,
// proper capitalisation of projects/areas (taken from our own data), and
// sentence punctuation. The original text is never changed in the database.
const NOTE_SPELLING={
  prefernce:'preference',preferance:'preference',prefrence:'preference',
  requirment:'requirement',requirmnet:'requirement',
  intrested:'interested',intersted:'interested',interseted:'interested',intrest:'interest',
  bunglow:'bungalow',bunglows:'bungalows',banglow:'bungalow',
  willl:'will',wil:'will',tommorow:'tomorrow',tomorow:'tomorrow',tmrw:'tomorrow',tmr:'tomorrow',
  recieved:'received',recieve:'receive',definately:'definitely',
  propety:'property',proprty:'property',propery:'property',
  vist:'visit',visted:'visited',sitevisit:'site visit',
  famliy:'family',familly:'family',freind:'friend',budjet:'budget',buget:'budget',
  loaction:'location',locaton:'location',availble:'available',avilable:'available',
  posession:'possession',possesion:'possession',posesion:'possession',
  pluss:'plus',panthouse:'penthouse',penthous:'penthouse',
  confrim:'confirm',confirmd:'confirmed',discus:'discuss',dicussion:'discussion',
  becuase:'because',becasue:'because',bcz:'because',bcoz:'because',coz:'because',
  abt:'about',pls:'please',plz:'please',ur:'your',wth:'with',
  msg:'message',govt:'government',walkin:'walk-in',setelite:'satellite',sattelite:'satellite',satelite:'satellite',
  orrisa:'Orissa',saphire:'sapphire',
};
const NOTE_PHRASES=[
  [/\b(client|customer)\s+(like|want|need|prefer|say|ask)\b/gi,(m,w,v)=>`${w} ${v}s`],
  [/\b(client|customer)\s+(is\s+)?confuse\b/gi,'$1 is confused'],
  [/\b(he|she|they)\s+let\s+me\s+know\b/gi,'$1 will let me know'],
  [/\bint in\b/gi,'interested in'],
  [/\bmake\s+call\s*:?\s*-?\s*(?=\d)/gi,'Make call on '],
  [/\bcnr\b\s*:?\s*-?\s*(?=\d)/gi,'Call not received on '],[/\bcnr\b/gi,'call not received'],
  [/\b(requirement|budget|area|location|possession)\s*[-:]\s*/gi,(m,w)=>w[0].toUpperCase()+w.slice(1).toLowerCase()+': '],
  [/^walking$/i,'walk-in'],
  [/\bre\s+visit\b/gi,'revisit'],
  [/\bnot\s+pick(ing)?\s+(up\s+)?(the\s+)?call\b/gi,'not picking up the call'],
  [/\bready\s+to\s+move\s+in\b/gi,'ready-to-move-in'],
  [/\bpre\s*lease(d)?\b/gi,'pre-lease$1'],
  [/\s*@\s*/g,' at '],
  [/\b([A-Z])block\b/gi,(m,l)=>`${l.toUpperCase()} Block`],
  [/\b([A-Z])\s*-?\s*(\d{3,4})\b/g,'$1-$2'],
  [/(\d)\s*bhk\b/gi,'$1 BHK'],[/\bbhk\b/gi,'BHK'],
  [/(\d)\s*(cr|crore)\b/gi,'$1 Cr'],[/(\d)\s*(l|lac|lakh|lakhs)\b/gi,'$1 L'],
  [/\bsq\.?\s*(ft|feet)\b\.?/gi,'sq ft'],[/\bsq\.?\s*(yd|yrd|yrds|yard|yards)\b\.?/gi,'sq yd'],
  [/(\d)\.\s+(sq (ft|yd))/gi,'$1 $2'],
  [/(\d),(\d)\s*Cr\b/g,'$1.$2 Cr'],
  [/(\d)\s*-\s*(\d)\s+time\b/gi,'$1-$2 times'],
  [/(\d)([A-Z][a-z])/g,'$1 $2'],
  [/:\s*-\s*(?=\d)/g,': '],
  [/\s+\/\s*(?=[A-Za-z])/g,'. '],
  [/\(\s+/g,'('],[/\s+\)/g,')'],
  [/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi,w=>w[0].toUpperCase()+w.slice(1).toLowerCase()],
  [/\bnew\s+c\s*\.?\s*g\.?\s+road\b/gi,'New CG Road'],[/\bc\s*\.?\s*g\.?\s+road\b/gi,'CG Road'],[/\bs\s*\.?\s*g\.?\s+(highway|road)\b/gi,(m,w)=>'SG '+w[0].toUpperCase()+w.slice(1).toLowerCase()],
  [/\b(pdpu|gift city|sbi|hdfc|icici|emi|nri|rera)\b/gi,w=>w.toUpperCase().replace('GIFT CITY','GIFT City')],
  [/\b(\d{1,2})(st|nd|rd|th)\s+([a-z]+)/gi,(m,d,s,mo)=>{const M=['january','february','march','april','may','june','july','august','september','october','november','december'];const i=M.findIndex(x=>x.startsWith(mo.toLowerCase())&&mo.length>=3);return i<0?m:`${d}${s.toLowerCase()} ${M[i][0].toUpperCase()+M[i].slice(1)}`;}],
];
let _properNouns=null,_properKey='';
function getProperNouns(){
  const key=masterCache.length+':'+hotCache.length;
  if(_properNouns&&_properKey===key)return _properNouns;
  const map={};
  const add=v=>{v=normaliseValue(v);if(!v||v.length<3||/^\d/.test(v))return;const k=v.toLowerCase();
    if(!map[k])map[k]=(v===v.toUpperCase()||v===v.toLowerCase())?titleCase(v):v;};
  masterCache.forEach(r=>{add(r['Project Name']);add(r['Property Location']);});
  hotCache.forEach(r=>add(r['Locations']));
  visitsCache.forEach(r=>{add(r['Location']);splitProjects(r['Visited Project']).forEach(add);});
  ['Ahmedabad','Gandhinagar','Gujarat','Mumbai','Pune','Vadodara','Surat','Motera','Chandkheda','Koteshwar','Zundal',
   'Raysan','Kudasan','Sargasan','Sabarmati','Satellite','Vastrapur','Bopal','South Bopal','Gota','Thaltej','Prahlad Nagar',
   'Bodakdev','Vaishnodevi','Tragad','Naroda','Nikol','Maninagar','Navrangpura','Science City','Shela','Shilaj',
   'Diwali','Navratri','Uttarayan','Holi','Dussehra','Janmashtami','Ganesh Chaturthi'].forEach(add);
  // longest first so "Savya Sky 2" wins over "Savya Sky"
  _properNouns=Object.keys(map).sort((a,b)=>b.length-a.length).map(k=>[new RegExp('\\b'+k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\b','gi'),map[k]]);
  _properKey=key;return _properNouns;
}
function tidyNote(t){
  t=String(t||'').replace(/^"+|"+$/g,'')
    .replace(/\s*[\r\n]+\s*/g,(m,off,str)=>/[.!?,;:]$/.test(str.slice(0,off).trimEnd())?' ':'. ')  // line breaks -> sentence breaks
    .replace(/\s+/g,' ').trim();
  if(!t||/^[.\-:,\s]*$/.test(t))return'';
  // spelling (whole words, keep a leading capital)
  t=t.replace(/\b[A-Za-z]+\b/g,w=>{const f=NOTE_SPELLING[w.toLowerCase()];if(!f)return w;return /^[A-Z]/.test(w)?f[0].toUpperCase()+f.slice(1):f;});
  NOTE_PHRASES.forEach(([re,to])=>{t=t.replace(re,to);});
  getProperNouns().forEach(([re,to])=>{t=t.replace(re,to);});
  t=t.replace(/\bi\b/g,'I')
     .replace(/\s+([.,!?;:])/g,'$1')                 // no space before punctuation
     .replace(/([,;!?])(?=[^\s\d])/g,'$1 ')           // space after , ; ! ?
     .replace(/\.(?=[A-Za-z]{2})/g,'. ')             // "done.client" -> "done. client"
     .replace(/\.{2,}/g,'.').replace(/\s{2,}/g,' ').trim();
  t=t.replace(/(^|[.!?]\s+)([a-z])/g,(_,p,c)=>p+c.toUpperCase());  // sentence case
  // drop repeated sentences (CRM auto-notes often repeat "Make call on …")
  const seen=new Set();
  t=t.split(/(?<=[.!?])\s+/).filter(x=>{const k=x.toLowerCase().replace(/[.!?:\s]+$/,'');if(seen.has(k))return false;seen.add(k);return true;}).join(' ');
  t=t.replace(/\s*[:;,\-–]+\s*(?=[.!?]?$)/,'').trim();          // "Not received:" -> "Not received"
  if(!t)return'';
  return /[.!?]$/.test(t)?t:t+'.';
}
// Hot list — two sources, each used for what it is reliable at:
//  • master_data "Status Name" = the CRM's CURRENT status of every lead (a full
//    snapshot on each upload). This decides WHO is hot.
//  • hot_leads (Activity Report) = history of status changes. It adds the note,
//    when the lead was marked Hot and by whom. The CRM's activity export can
//    silently drop date ranges, so it is never trusted to decide current status
//    for a lead that master_data knows about.
//  • A client found only in the Activity Report (not in master_data) counts as hot
//    when their latest status change is Hot.
const HOT_STATUSES=['Hot','Warm'];   // statuses shown in the Hot & Warm list (Hot first)
function getHotLeads(){
  // latest change, and latest change INTO each status (Hot / Warm), per mobile
  const latest={},lastIn={Hot:{},Warm:{}};
  hotCache.forEach((r,i)=>{
    const mob=normMobile(r['Mobile No.']);if(!mob)return;
    const t=(parseDateTime(r['Created Date'])||new Date(0)).getTime();
    const d=parseHotDetails(r['Activity Details']);
    const rec={r,t,i,d};
    const cur=latest[mob];
    if(!cur||t>cur.t||(t===cur.t&&i>cur.i))latest[mob]=rec;
    const st=canon(d.status);
    if(lastIn[st]){const h=lastIn[st][mob];if(!h||t>h.t||(t===h.t&&i>h.i))lastIn[st][mob]=rec;}
  });
  const allLeadByMob={};masterCache.forEach(r=>{const m=normMobile(r['Mobile No.']);if(m&&!allLeadByMob[m])allLeadByMob[m]=r;});
  const companyLeadByMob={};getCompanyLeads().forEach(r=>{const m=normMobile(r['Mobile No.']);if(m&&!companyLeadByMob[m])companyLeadByMob[m]=r;});
  const convByMob={};getCompanyConverted().forEach(r=>{const m=normMobile(r['Mobile No.']);if(m)convByMob[m]=r;});

  // candidates: master_data Hot leads (company-scoped) + activity-only hot clients
  const cand=new Map();
  // every lead row counts (a client can have several projects): Hot beats Warm, then newest row
  getCompanyLeads().forEach(lead=>{
    const st=lead['Status Name'];if(!HOT_STATUSES.includes(st))return;
    const m=normMobile(lead['Mobile No.']);if(!m)return;
    const cur=cand.get(m);
    const better=!cur||HOT_STATUSES.indexOf(st)<HOT_STATUSES.indexOf(cur.status)||
      (st===cur.status&&(parseDateTime(lead['Created Date'])||0)>(parseDateTime(cur.lead['Created Date'])||0));
    if(better)cand.set(m,{lead,source:'crm',status:st});
  });
  if(activeCompany===Y2B_ID){
    Object.entries(latest).forEach(([m,rec])=>{
      const st=canon(rec.d.status);
      if(!allLeadByMob[m]&&HOT_STATUSES.includes(st))cand.set(m,{lead:null,source:'activity',status:st});
    });
  }

  const ownerSet=fOwners.size?new Set([...fOwners].map(normName)):null;
  const now=Date.now(),out=[];
  cand.forEach(({lead,source,status},mob)=>{
    const h=lastIn[status][mob];                 // may be missing (CRM export gap)
    const by=h?normName(h.r['User']):normName(lead?.['Owner Name']);
    const owner=lead?normName(lead['Owner Name']):by;
    if(ownerSet&&!ownerSet.has(by)&&!ownerSet.has(owner))return;
    if(fSources.size&&!(lead&&fSources.has(lead['Source Name'])))return;
    if(fFrom||fTo){
      const dt=h?parseDate(h.r['Created Date']):parseDate(lead?.['Created Date']);if(!dt)return;
      if(fFrom&&dt<new Date(fFrom+'T00:00:00'))return;
      if(fTo&&dt>new Date(fTo+'T23:59:59'))return;
    }
    const d=h?h.d:{bhk:'',property:'',propertyFor:'',description:''};
    const leadName=lead?`${lead['FirstName']||''} ${lead['LastName']||''}`.trim():'';
    const conv=convByMob[mob];
    out.push({
      mobile:mob, source, status,
      name:normaliseValue(h?.r['Name'])||leadName||'—', by,
      requirement:[d.bhk,d.property].filter(Boolean).join(' ')||[lead?.['Property Type'],lead?.['Property']].filter(Boolean).join(' ')||d.propertyFor||'—',
      location:normaliseValue(h?.r['Locations'])||lead?.['Property Location']||'',
      project:lead?.['Project Name']||'',
      ...(()=>{                                  // Hot note, else latest call note from the CRM
        const n=tidyNote(d.description);if(n||!lead)return{note:n,noteSource:n?'hot':''};
        const calls=[1,2,3].map(k=>{const o=['1st','2nd','3rd'][k-1];const ds=lead[`Latest ${o} Call Date`];return{t:normaliseValue(lead[`Latest ${o} Call Details`]),d:parseDateTime(ds),ds};})
          .filter(c=>c.t&&!/^[.\-:,\s]*$/.test(c.t)).sort((a,b)=>(b.d||0)-(a.d||0));
        return calls.length?{note:tidyNote(calls[0].t),noteSource:'call',noteDate:calls[0].ds}:{note:'',noteSource:''};
      })(),
      hasHistory:!!h,
      markedAt:h?h.r['Created Date']:'', t:h?h.t:0,
      days:h&&h.t?Math.max(0,Math.floor((now-h.t)/86400000)):null,
      closed:!!conv, closedOn:conv?(conv['Converted Date']||''):'', closedBy:conv?(conv['Owner Name']||''):''
    });
  });
  // Hot first, then Warm; newest first within each
  return out.sort((a,b)=>HOT_STATUSES.indexOf(a.status)-HOT_STATUSES.indexOf(b.status)||b.t-a.t);
}
// Which dates the uploaded Activity Report actually covers. The CRM can drop
// whole periods from long exports, so report any gap of 7+ days with no rows.
function getActivityCoverage(rows){
  rows=rows||hotCache;
  const days=[...new Set(rows.map(r=>{const d=parseDate(r['Created Date']);return d?d.getTime():null;}).filter(Boolean))].sort((a,b)=>a-b);
  if(!days.length)return null;
  const DAY=86400000,gaps=[];
  // Known holiday breaks with no CRM activity — not reported as missing data
  const IGNORED_GAPS=[['2026-11-07','2026-11-13']];   // Diwali 2026
  const ignored=([a,b])=>IGNORED_GAPS.some(([f,t])=>a>=new Date(f+'T00:00:00').getTime()&&b<=new Date(t+'T00:00:00').getTime());
  for(let i=1;i<days.length;i++)if(days[i]-days[i-1]>7*DAY){const g=[days[i-1]+DAY,days[i]-DAY];if(!ignored(g))gaps.push(g);}
  const today=new Date();today.setHours(0,0,0,0);
  const staleDays=Math.round((today-days[days.length-1])/DAY);
  return{first:days[0],last:days[days.length-1],gaps,staleDays};
}
function fmtDay(t){return new Date(t).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'});}
function activityCoverageWarning(){
  const c=getActivityCoverage();if(!c)return'';
  const parts=c.gaps.map(([a,b])=>`${fmtDay(a)} – ${fmtDay(b)}`);
  if(c.staleDays>3)parts.push(`after ${fmtDay(c.last)}`);
  if(!parts.length)return'';
  return`<div class="hm-cov-warn"><i data-lucide="alert-triangle" style="width:13px;height:13px;flex-shrink:0"></i><span>Activity Report has no data for <b>${parts.join(', ')}</b>. Hot leads still come from the CRM status, but their notes and dates may be missing. Export those dates from the CRM in monthly parts and upload them in Admin.</span></div>`;
}
function drillHotLeads(which){
  const all=getHotLeads();
  const list=which==='closed'?all.filter(h=>h.closed):which==='open'?all.filter(h=>!h.closed):all;
  const rows=list.map(h=>[escHtml(h.name),badge(h.status),`<span class="mono">${escHtml(h.mobile)}</span>`,escHtml(h.requirement),escHtml(h.location||'—'),
    escHtml(h.by),h.markedAt?`<span class="mono">${fmtDate(h.markedAt)}</span>`:'—',h.days==null?'—':h.days,
    `<span class="note-cell">${h.noteSource==='call'?`<b>Last call${h.noteDate?' ('+fmtDate(h.noteDate)+')':''}:</b> `:''}${escHtml(h.note||'—')}</span>`,
    h.closed?`<span class="badge b-green">Closed ${fmtDate(h.closedOn)}</span>`:'<span class="badge b-red">Open</span>']);
  const title=which==='closed'?'Hot & Warm Leads — Closed':which==='open'?'Hot & Warm Leads — Open':'Hot & Warm Leads';
  showDrill(`${title} (${list.length})`,rows,['Client','Hot / Warm','Mobile','Requirement','Location','Marked By','Marked On','Days in Status','Note','Status']);
}

// ── HOT & WARM CLIENTS (uploaded ePanel export = the only source) ─
// Not linked to master_data or the Activity Report. Each upload replaces the list.
// Status (case-insensitive): Active = open · Won/Booked = booked ·
// Lost/Not interested = not interested · anything else = treated as open.
function hwState(raw){
  const s=String(raw||'').trim().toLowerCase();
  if(s==='won'||s==='booked')return'booked';
  if(s==='lost'||s==='not interested')return'lost';
  return'open';
}
function getHWClients(){
  const ownerSet=fOwners.size?new Set([...fOwners].map(normName)):null;
  const today=new Date();today.setHours(0,0,0,0);
  return hwCache.map(r=>{
    const type=String(r['Type']||'').trim().toLowerCase()==='hot'?'Hot':'Warm';
    const closure=parseDate(r['Expected closure']);
    const daysLeft=closure?Math.round((closure-today)/86400000):null;
    return{
      employee:normaliseValue(r['Employee'])||'—', type,
      customer:normaliseValue(r['Customer'])||'—', contact:String(r['Contact']||'').trim(),
      project:normaliseValue(r['Project'])||'', remarks:String(r['Remarks']||'').trim(),   // shown exactly as written
      statusRaw:String(r['Status']||'').trim(), state:hwState(r['Status']),
      closure:r['Expected closure']||'', closureDate:closure, daysLeft,
      added:r['Added']||'', closedOn:r['Booked / not interested on']||''
    };
  }).filter(c=>{
    if(!ownerSet)return true;
    // owner filter uses first names ("Pavan"); the list has full names ("Pavan Gelotar")
    const full=normName(c.employee),first=normName(c.employee.split(' ')[0]);
    return ownerSet.has(full)||ownerSet.has(first);
  }).sort((a,b)=>(a.type===b.type?0:a.type==='Hot'?-1:1)
    ||((a.closureDate||Infinity)-(b.closureDate||Infinity))
    ||a.customer.localeCompare(b.customer));
}
function hwCounts(){
  const all=getHWClients(),open=all.filter(c=>c.state==='open');
  return{all,open,hot:open.filter(c=>c.type==='Hot').length,warm:open.filter(c=>c.type==='Warm').length,
    booked:all.filter(c=>c.state==='booked').length,lost:all.filter(c=>c.state==='lost').length};
}
function hwDueTag(c){
  if(c.daysLeft==null)return'';
  if(c.daysLeft<0)return'<span class="hw-due hw-due-over">Overdue</span>';
  if(c.daysLeft<=7)return'<span class="hw-due hw-due-week">This week</span>';
  return'';
}
// which: 'open' | 'Hot' | 'Warm' | 'booked' | 'lost' | 'all'
function drillHW(which){
  const all=getHWClients();
  const list=which==='all'?all:which==='Hot'||which==='Warm'?all.filter(c=>c.state==='open'&&c.type===which):all.filter(c=>c.state===which);
  const stLbl={open:'Active',booked:'Booked',lost:'Not interested'};
  const rows=list.map(c=>[escHtml(c.employee),badge(c.type),escHtml(c.customer),`<span class="mono">${escHtml(c.contact||'—')}</span>`,escHtml(c.project||'—'),
    c.closure?`<span class="mono">${fmtDate(c.closure)}</span> ${c.state==='open'?hwDueTag(c):''}`:'—',
    `<span class="note-cell" style="white-space:pre-line">${escHtml(c.remarks||'—')}</span>`,
    escHtml(c.statusRaw||stLbl[c.state]),c.added?`<span class="mono">${fmtDate(c.added)}</span>`:'—',c.closedOn?`<span class="mono">${fmtDate(c.closedOn)}</span>`:'—']);
  const titles={open:'Hot & Warm Clients — Active',Hot:'Hot Clients',Warm:'Warm Clients',booked:'Booked',lost:'Not Interested',all:'Hot & Warm Clients — All'};
  showDrill(`${titles[which]||'Hot & Warm Clients'} (${list.length})`,rows,
    ['Employee','Type','Customer','Contact','Project','Expected closure','Remarks','Status','Added','Booked / not interested on']);
}

// ── HOME (default landing page) ───────────────────────────────
// A calm, at-a-glance page: lifecycle funnel, hot leads, and the employee
// performance table. Uses the exact same numbers as Lead Lifecycle and
// Employee Comparison, and respects the topbar filters.
function homeRangeText(){
  const f=s=>new Date(s+'T00:00:00').toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'});
  if(fFrom&&fTo)return`${f(fFrom)} – ${f(fTo)}`;
  if(fFrom)return`Since ${f(fFrom)}`;
  if(fTo)return`Up to ${f(fTo)}`;
  return'All time';
}
function renderHome(){
  const el=document.getElementById('section-home');if(!el)return;
  const {stages,total,converted}=getLifecycleData();
  const overallRaw=total?converted/total*100:0;
  const overall=overallRaw>0&&overallRaw<10?overallRaw.toFixed(1).replace(/\.0$/,''):Math.round(overallRaw);
  const n=v=>Number(v||0).toLocaleString();

  // 1 — Lifecycle
  const maxVal=Math.max(...stages.map(s=>s.val),1);
  const stageRows=stages.map(s=>{
    const w=Math.max(Math.round(s.val/maxVal*100),s.val?2:0);
    return`<button class="hm-stage" onclick="${s.drillFn.replace(/"/g,"'")}" style="--c:${s.color}">
      <span class="hm-dot"></span>
      <span class="hm-stage-txt"><span class="hm-stage-lbl">${s.label}</span><span class="hm-bar"><span style="width:${w}%"></span></span></span>
      <span class="hm-stage-pct">${s.pct!==null?s.pct+'%':''}</span>
      <span class="hm-stage-val">${n(s.val)}</span>
    </button>`;
  }).join('');

  // 2 — Hot & Warm clients: only from the uploaded Hot & Warm list
  const hwc=hwCounts(),hot=hwc.open,nHot=hwc.hot,nWarm=hwc.warm;
  let hotList=hwc.open.slice(0,8).map(c=>`<div class="hm-hot-row hm-hot-rich">
      <div class="hm-hot-main">
        <div class="hm-hot-name">${escHtml(c.customer)} <span class="hm-st hm-st-${c.type.toLowerCase()}">${c.type}</span></div>
        <div class="hm-hot-sub">${escHtml(c.project||'—')}</div>
        ${c.remarks?`<div class="hm-hot-note" style="white-space:pre-line">${escHtml(c.remarks)}</div>`:''}
      </div>
      <div class="hm-hot-side"><div class="hm-hot-owner">${escHtml(c.employee)}</div>${c.closure?`<div class="hm-hot-age">Close by ${fmtDate(c.closure)}</div>${hwDueTag(c)}`:''}</div>
    </div>`).join('');
  hotList=hotList||`<div class="hm-empty">${hwCache.length?'No active hot or warm clients for this selection':'No Hot &amp; Warm list uploaded yet — upload it in Admin → Database'}</div>`;
  const hotDrillAll=`drillHW('open')`;
  const hotFoot=`<div class="hm-hot-foot"><span><b>${nHot.toLocaleString()}</b> hot · <b>${nWarm.toLocaleString()}</b> warm</span>
      <span><button class="hm-link" onclick="drillHW('booked')"><b>${hwc.booked.toLocaleString()}</b> booked</button> · <button class="hm-link" onclick="drillHW('lost')"><b>${hwc.lost.toLocaleString()}</b> not interested</button></span></div>`;

  // 3 — Employee performance
  const d=getFiltered();
  const {leadsByOwner,callsByOwner,visByOwner,revisitByOwner,convByOwner}=getEmployeeMaps(d);
  const rate=(a,b)=>b?Math.round(a/b*100):0;
  const emps=getCompEmployees().filter(o=>o&&o!=='Unknown').map(o=>{
    const leads=(leadsByOwner[o]||[]).length,calls=callsByOwner[o]||0,vis=visByOwner[o]||0,rev=revisitByOwner[o]||0,conv=convByOwner[o]||0;
    const pc=fmtRate;
    return{o,leads,calls,vis,rev,conv,vr:pc(vis,calls),rr:pc(rev,vis),cr:pc(conv,vis)};
  }).filter(e=>e.leads||e.calls||e.vis||e.conv)
    .sort((a,b)=>b.conv-a.conv||b.vis-a.vis||b.leads-a.leads);
  const T=emps.reduce((t,e)=>{t.leads+=e.leads;t.calls+=e.calls;t.vis+=e.vis;t.rev+=e.rev;t.conv+=e.conv;return t;},{leads:0,calls:0,vis:0,rev:0,conv:0});
  const topConv=emps[0]?.conv||0;
  const q=o=>escHtml(o).replace(/'/g,"\\'");
  const empRows=emps.map((e,i)=>`<tr>
      <td class="hm-rank">${i+1}</td>
      <td class="hm-emp"><a onclick="drillByOwner('${q(e.o)}')">${escHtml(e.o)}</a>${e.conv&&e.conv===topConv?'<span class="hm-top">Top</span>':''}</td>
      <td>${n(e.leads)}</td><td>${n(e.calls)}</td><td>${n(e.vis)}</td><td>${n(e.rev)}</td>
      <td class="hm-strong">${e.conv?`<a onclick="drillConvByOwner('${q(e.o)}')">${n(e.conv)}</a>`:'0'}</td>
      <td class="hm-muted">${e.vr}</td><td class="hm-muted">${e.rr}</td><td class="hm-strong">${e.cr}</td>
    </tr>`).join('')||`<tr><td colspan="10" class="hm-empty">No employee activity for this selection</td></tr>`;

  el.innerHTML=`
    <div class="hm-head">
      <div><h2 class="hm-title">Home</h2><div class="hm-range"><i data-lucide="calendar" style="width:13px;height:13px"></i>${homeRangeText()}</div></div>
    </div>

    <div class="hm-summary">
      <div class="hm-sum"><div class="hm-sum-lbl">Leads in</div><div class="hm-sum-val">${n(total)}</div></div>
      <div class="hm-sum"><div class="hm-sum-lbl">Site visits</div><div class="hm-sum-val">${n(stages.find(s=>s.id==='lc-visited')?.val)}</div></div>
      <div class="hm-sum hm-sum-hot" onclick="${hotDrillAll}"><div class="hm-sum-lbl">Hot / Warm clients</div><div class="hm-sum-val">${n(nHot)}<span class="hm-sum-sep"> / </span><span class="hm-sum-warm">${n(nWarm)}</span></div></div>
      <div class="hm-sum hm-sum-win"><div class="hm-sum-lbl">Closures</div><div class="hm-sum-val">${n(converted)}</div><div class="hm-sum-note">${overall}% of leads</div></div>
    </div>

    <div class="hm-grid">
      <div class="hm-card">
        <div class="hm-card-head"><h3>Lead Lifecycle</h3><span class="hm-hint">Tap a stage for details</span></div>
        <div class="hm-stages">${stageRows}</div>
      </div>
      <div class="hm-card">
        <div class="hm-card-head"><h3>Hot &amp; Warm Clients <span class="hm-count">${n(hot.length)}</span></h3>${hot.length?`<button class="hm-link" onclick="${hotDrillAll}">View all</button>`:''}</div>
        <div class="hm-hot">${hotList}</div>${hotFoot}
      </div>
    </div>

    <div class="hm-card">
      <div class="hm-card-head"><h3>Employee Performance</h3><span class="hm-hint">Sorted by closures · tap a name for leads</span></div>
      <div class="hm-tbl-wrap"><table class="hm-tbl">
        <thead><tr><th>#</th><th class="hm-emp">Employee</th><th>Leads</th><th>Calls</th><th>Visits</th><th>Revisits</th><th>Closed</th><th>Visit %</th><th>Revisit %</th><th>Closure %</th></tr></thead>
        <tbody>${empRows}</tbody>
        ${emps.length?`<tfoot><tr><td></td><td class="hm-emp">Total</td><td>${n(T.leads)}</td><td>${n(T.calls)}</td><td>${n(T.vis)}</td><td>${n(T.rev)}</td><td>${n(T.conv)}</td><td>${fmtRate(T.vis,T.calls)}</td><td>${fmtRate(T.rev,T.vis)}</td><td>${fmtRate(T.conv,T.vis)}</td></tr></tfoot>`:''}
      </table></div>
    </div>`;
}

// ── OVERVIEW ──────────────────────────────────────────────────
function renderOverview(){
  const d=getFiltered();
  setBadge('overviewCount',d.length);
  const m=getMetrics(d);
  document.getElementById('kpiGrid').innerHTML=[
    kpiCard('target',m.totalLeads.toLocaleString(),'Total Leads','','drillOv("all")'),
    kpiCard('phone',m.totalCalls.toLocaleString(),'Total Calls','green','drillOv("calls")'),
    kpiCard('map-pin',m.visitsDone.toLocaleString(),'Site Visits','amber','drillOv("visited")'),
    kpiCard('users',new Set(d.map(r=>r['Owner Name']).filter(Boolean)).size,'Active Owners','purple','drillOv("owners")'),
    kpiCard('x-circle',m.inactive.toLocaleString(),'Inactive','red','drillOv("inactive")'),
    kpiCard('flame',m.hot.toLocaleString(),'Hot Clients','red',`drillByStatus('Hot')`),
    kpiCard('repeat',m.revisits.toLocaleString(),'Revisits','cyan',`drillVisits('revisit')`),
    kpiCard('percent',m.visitRate+'%','Visit Rate','cyan','drillOv("visited")'),
    kpiCard('check-circle',m.closureRate+'%','Closure Rate','green','drillOv("closure")'),
    kpiCard('refresh-cw',m.revisitRate+'%','Revisit Rate','blue','drillVisits("revisit")'),
  ].join('');

  // Owner-wise bar chart (replaces Lead Trend)
  const ownerMap={};
  d.forEach(r=>{const o=r['Owner Name']||'Unknown';ownerMap[o]=(ownerMap[o]||0)+1;});
  const oLbl=Object.keys(ownerMap).sort((a,b)=>ownerMap[b]-ownerMap[a]);
  mkScrollChart('timelineChartWrap','bar',oLbl,oLbl.map(l=>ownerMap[l]),{
    single:false,label:'Leads',
    ds:{backgroundColor:oLbl.map((_,i)=>PALETTE[i%PALETTE.length]),borderWidth:0},
    onBarClick:(o)=>drillByOwner(o)
  });

  const srcMap={};d.forEach(r=>{const s=r['Source Name']||'Unknown';srcMap[s]=(srcMap[s]||0)+1;});
  mkChart('overviewSourceChart','doughnut',Object.keys(srcMap),Object.values(srcMap),{onSliceClick:(s)=>drillBySource(s),
    dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:11}}
  });

  const pg=getPg('overviewTable');
  const slice=d.slice((pg.page-1)*pg.size,pg.page*pg.size);
  const tots=['Total: '+d.length,'','','','','',d.reduce((s,r)=>s+callCount(r),0),''];
  fillTable('overviewTable',LEAD_H,slice.map(leadRow),tots);
  renderPagination('overviewPg','overviewTable',d.length);
}
function drillOv(type){
  if(type==='visited'){ drillVisits('all'); return; }
  const d=getFiltered();
  // Active Owners card -> show the owners themselves (count + share), not raw leads
  if(type==='owners'){
    const om={};
    d.forEach(r=>{const o=r['Owner Name'];if(o)om[o]=(om[o]||0)+1;});
    const owners=Object.keys(om).sort((a,b)=>om[b]-om[a]);
    const total=d.length;
    const rows=owners.map(o=>[
      `<span style="cursor:pointer;color:var(--blue-600);font-weight:600" onclick="drillByOwner('${escHtml(o).replace(/'/g,"\\'")}')">${escHtml(o)}</span>`,
      `<span class="mono">${om[o].toLocaleString()}</span>`,
      `<span class="mono">${total?Math.round(om[o]/total*100):0}%</span>`
    ]);
    showDrill(`Active Owners (${owners.length})`,rows,['Owner','Leads','Share %']);
    return;
  }
  // Total Calls card -> called leads with their call counts, reconciled to the card's total
  if(type==='calls'){
    const called=d.filter(r=>callCount(r)>0).sort((a,b)=>callCount(b)-callCount(a));
    const totalCalls=d.reduce((s,r)=>s+callCount(r),0);
    showDrill(`Total Calls: ${totalCalls.toLocaleString()} across ${called.length.toLocaleString()} leads`,called.map(leadRow),LEAD_H);
    return;
  }
  // Closure Rate card -> the actual closures (converted leads), matching converted/visits
  if(type==='closure'){
    const conv=getFilteredConverted();
    const getName=r=>(`${r['FirstName']||''} ${r['LastName']||''}`.trim())||r['CustomerName']||'—';
    const rows=conv.map(r=>[
      escHtml(getName(r)),
      `<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,
      escHtml(r['Project Name']||'—'),
      escHtml(r['Owner Name']||'—'),
      escHtml(r['Source Name']||'—'),
      `<span class="mono">${fmtDate(r['Converted Date']||r['Created Date'])}</span>`
    ]);
    showDrill(`Closures (${conv.length})`,rows,['Customer','Mobile','Project','Owner','Source','Date']);
    return;
  }
  let rows=[],title='';
  switch(type){
    case 'all':     rows=d;title='All Leads';break;
    case 'inactive':rows=d.filter(r=>r['Status Name']==='Inactive');title='Inactive Leads';break;
  }
  showDrill(title+` (${rows.length})`,rows.map(leadRow),LEAD_H);
}

// ── PLATFORM ──────────────────────────────────────────────────
function renderPlatform(){
  const d=getFiltered();setBadge('platformCount',d.length);
  const srcMap={};d.forEach(r=>{const s=r['Source Name']||'Unknown';srcMap[s]=(srcMap[s]||0)+1;});
  const lbl=Object.keys(srcMap).sort((a,b)=>srcMap[b]-srcMap[a]),val=lbl.map(l=>srcMap[l]);
  mkChart('sourceBarChart','bar',lbl,val,{onBarClick:(s)=>drillBySource(s)});
  mkChart('sourcePieChart','pie',lbl,val,{onSliceClick:(s)=>drillBySource(s),dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:11}}});
  // Source trend — % stacked
  const tMap=buildTimeSeries(d,'Created Date','Source Name'),tKeys=sortBuckets(Object.keys(tMap));
  const tDS=lbl.map((s,i)=>({
    label:s,
    data:tKeys.map(k=>{const total=Object.values(tMap[k]||{}).reduce((a,b)=>a+b,0);return total?Math.round(((tMap[k]&&tMap[k][s])||0)/total*100):0;}),
    rawCounts:tKeys.map(k=>(tMap[k]&&tMap[k][s])||0),   // actual lead counts for tooltip
    backgroundColor:PALETTE[i%PALETTE.length],borderWidth:0,
  }));
  mkScrollChart('sourceTrendWrap','bar',tKeys,tDS,{stacked:true,pct:true,dl:{display:false},onBarClick:(period)=>drillPeriodLeads(period)});
  const pg=getPg('sourceTable');
  const totVal=val.reduce((a,b)=>a+b,0);
  const rows=lbl.slice((pg.page-1)*pg.size,pg.page*pg.size).map(l=>[
    `<span style="cursor:pointer;color:var(--blue-600)" onclick="drillBySource('${escHtml(l)}')">${escHtml(l)}</span>`,
    srcMap[l].toLocaleString(),Math.round(srcMap[l]/d.length*100)+'%'
  ]);
  fillTable('sourceTable',['Source','Total Leads','Share %'],rows,['Total',totVal.toLocaleString(),'100%']);
  renderPagination('sourcePg','sourceTable',lbl.length);
}

// ── OWNER ─────────────────────────────────────────────────────
function renderOwner(){
  const d=getFiltered();setBadge('ownerCount',d.length);
  const m=getMetrics(d);

  // Per-owner visits from the proper visit source
  const visits=getFilteredVisits();
  const visitsByOwner={};       // owner -> visit count
  const visitMobByOwner={};     // owner -> {mobile: count} for revisits
  visits.forEach(v=>{
    visitsByOwner[v.owner]=(visitsByOwner[v.owner]||0)+1;
    if(!visitMobByOwner[v.owner])visitMobByOwner[v.owner]={};
    if(v.mobile)visitMobByOwner[v.owner][v.mobile]=(visitMobByOwner[v.owner][v.mobile]||0)+1;
  });
  const revisitsByOwner={};
  Object.keys(visitMobByOwner).forEach(o=>{
    revisitsByOwner[o]=Object.values(visitMobByOwner[o]).filter(c=>c>1).length;
  });
  // Per-owner conversions from conversion table (filtered)
  const convByOwner={};
  getFilteredConverted().forEach(r=>{const o=r['Owner Name']||'Unknown';convByOwner[o]=(convByOwner[o]||0)+1;});

  const om={};
  d.forEach(r=>{
    const o=r['Owner Name']||'Unknown';
    if(!om[o])om[o]={leads:0,calls:0,visits:0,revisits:0,inactive:0,scheduled:0,converted:0};
    om[o].leads++;om[o].calls+=callCount(r);
    if(r['Status Name']==='Inactive')om[o].inactive++;
    if(r['Status Name']==='Site Visit Schedule')om[o].scheduled++;
  });
  // Ensure every visit-staff and conversion owner has a row (so visits/closures reconcile)
  const ensure=o=>{if(!om[o])om[o]={leads:0,calls:0,visits:0,revisits:0,inactive:0,scheduled:0,converted:0};};
  Object.keys(visitsByOwner).forEach(ensure);
  Object.keys(convByOwner).forEach(ensure);
  // Attach visits/revisits/converted from proper sources
  Object.keys(om).forEach(o=>{
    om[o].visits=visitsByOwner[o]||0;
    om[o].revisits=revisitsByOwner[o]||0;
    om[o].converted=convByOwner[o]||0;
  });
  const lbl=Object.keys(om).sort((a,b)=>om[b].leads-om[a].leads);
  lbl.forEach(o=>{
    om[o].visitRate =om[o].calls>0?Math.round(om[o].visits/om[o].calls*100):0;
    om[o].closureRate=om[o].visits>0?Math.round(om[o].converted/om[o].visits*100):0;
    om[o].revisitRate=om[o].visits>0?Math.round(om[o].revisits/om[o].visits*100):0;
  });

  // KPI cards
  const ownerKpiEl=document.getElementById('ownerKpiGrid');
  if(ownerKpiEl) ownerKpiEl.innerHTML=[
    kpiCard('target',d.length.toLocaleString(),'Total Leads','','drillOwner("all")'),
    kpiCard('users',lbl.length,'Active Owners','purple','drillOwner("owners")'),
    kpiCard('map-pin',m.visitsDone.toLocaleString(),'Site Visits','amber','drillOwner("visited")'),
    kpiCard('repeat',m.revisits.toLocaleString(),'Revisits','cyan','drillOwner("revisit")'),
    kpiCard('percent',m.visitRate+'%','Visit Rate','green','drillOwner("visited")'),
    kpiCard('percent',m.closureRate+'%','Closure Rate','green','drillOwner("closure")'),
    kpiCard('refresh-cw',m.revisitRate+'%','Revisit Ratio','blue','drillOwner("revisit")'),
  ].join('');

  mkChart('ownerBarChart','bar',lbl,lbl.map(l=>om[l].leads),{onBarClick:(o)=>drillByOwner(o)});
  mkChart('ownerPieChart','doughnut',lbl,lbl.map(l=>om[l].leads),{onSliceClick:(o)=>drillByOwner(o),dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:12}}});

  const pg=getPg('ownerTable');
  const slice=lbl.slice((pg.page-1)*pg.size,pg.page*pg.size);
  const rows=slice.map(l=>[
    `<span style="cursor:pointer;color:var(--blue-600);font-weight:600" onclick="drillByOwner('${escHtml(l)}')">${escHtml(l)}</span>`,
    om[l].leads,om[l].calls,om[l].visits,
    `<span class="badge b-blue">${om[l].revisits}</span>`,
    om[l].inactive,om[l].scheduled,om[l].converted,
    // "—" when there is nothing to divide by (no calls / no visits)
    om[l].calls>0?`<span class="badge ${om[l].visitRate>=30?'b-green':om[l].visitRate>=15?'b-amber':'b-red'}">${fmtRate(om[l].visits,om[l].calls)}</span>`:'—',
    om[l].visits>0?`<span class="badge ${om[l].closureRate>=20?'b-green':om[l].closureRate>=10?'b-amber':'b-red'}">${fmtRate(om[l].converted,om[l].visits)}</span>`:'—',
    om[l].visits>0?`<span class="badge b-blue">${fmtRate(om[l].revisits,om[l].visits)}</span>`:'—',
    Math.round(om[l].leads/d.length*100)+'%'
  ]);
  const totalConverted=getFilteredConverted().length;
  // Totals = exact sum of per-owner displayed values (guarantees reconciliation)
  const sumVisits=lbl.reduce((s,l)=>s+om[l].visits,0);
  const sumRevisits=lbl.reduce((s,l)=>s+om[l].revisits,0);
  const sumConverted=lbl.reduce((s,l)=>s+om[l].converted,0);
  const sumCalls=d.reduce((s,r)=>s+callCount(r),0);
  const totVisitRate=sumCalls>0?Math.round(sumVisits/sumCalls*100):0;
  const totClosureRate=sumVisits>0?Math.round(sumConverted/sumVisits*100):0;
  const totRevisitRate=sumVisits>0?Math.round(sumRevisits/sumVisits*100):0;
  const totals=['Total',d.length,sumCalls,sumVisits,sumRevisits,
    d.filter(r=>r['Status Name']==='Inactive').length,'',sumConverted,
    fmtRate(sumVisits,sumCalls),fmtRate(sumConverted,sumVisits),fmtRate(sumRevisits,sumVisits),'100%'];
  fillTable('ownerTable',['Owner','Leads','Calls','Visits','Revisits','Inactive','Scheduled','Converted','Visit Rate','Closure Rate','Revisit Rate','Share'],rows,totals);
  // Reconciliation note: confirm visits sum equals the site_visit total
  const note=document.getElementById('ownerVisitNote');
  if(note){
    const diff=m.visitsDone-sumVisits;
    note.innerHTML = diff!==0
      ? `<i data-lucide="info" style="width:12px;height:12px"></i> Showing ${sumVisits.toLocaleString()} of ${m.visitsDone.toLocaleString()} visits (filtered).`
      : '';
    lucide.createIcons();
  }
  renderPagination('ownerPg','ownerTable',lbl.length);
}
function drillOwner(type){
  if(type==='visited'){ drillVisits('all'); return; }
  if(type==='revisit'){ drillVisits('revisit'); return; }
  if(type==='closure'){
    const conv=getFilteredConverted();
    const getName=r=>(`${r['FirstName']||''} ${r['LastName']||''}`.trim())||r['CustomerName']||'—';
    const rows=conv.map(r=>[
      escHtml(getName(r)),
      `<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,
      escHtml(r['Project Name']||'—'),
      escHtml(r['Owner Name']||'—'),
      escHtml(r['Source Name']||'—'),
      `<span class="mono">${fmtDate(r['Converted Date']||r['Created Date'])}</span>`
    ]);
    showDrill(`Closures (${conv.length})`,rows,['Customer','Mobile','Project','Owner','Source','Date']);
    return;
  }
  const d=getFiltered();let rows=[],title='';
  switch(type){
    case 'all':     rows=d;title='All Leads';break;
    case 'owners':  rows=d;title='Leads by Owner';break;
  }
  showDrill(title+` (${rows.length})`,rows.map(leadRow),LEAD_H);
}
function drillByOwner(owner){
  const d=getFiltered().filter(r=>r['Owner Name']===owner);
  showDrill(`Leads for ${owner} (${d.length})`,d.map(leadRow),LEAD_H);
}

// ── STATUS ────────────────────────────────────────────────────
// 'Site Visit Done' is sourced from the configured site-visit data (Configuration
// page decides each user's table) and 'Converted' from the convertion table.
// All other statuses come from master_data's Status Name as usual.
function renderStatus(){
  const d=getFiltered();setBadge('statusCount',d.length);

  // Configured site visits — count every visit event (matches the Site Visits page)
  const visits=getFilteredVisits();
  // Conversions straight from the convertion table
  const convList=getFilteredConverted();
  const SRC=['Site Visit Done','Converted'];   // statuses we source authoritatively

  // Status counts
  const sm={};
  d.forEach(r=>{const s=r['Status Name']||'Unknown';if(SRC.includes(s))return;sm[s]=(sm[s]||0)+1;});
  if(visits.length)   sm['Site Visit Done']=visits.length;
  if(convList.length) sm['Converted']=convList.length;

  const ordered=[...STATUS_ORDER,...Object.keys(sm).filter(s=>!STATUS_ORDER.includes(s))];
  const lbl=ordered.filter(s=>sm[s]),val=lbl.map(l=>sm[l]);
  const colors=lbl.map(l=>STATUS_COLORS[l]||PALETTE[lbl.indexOf(l)%PALETTE.length]);
  const total=val.reduce((a,b)=>a+b,0)||1;

  // KPI cards for each status — exclude the two site-visit statuses, and always
  // end with a dedicated Hot Leads card.
  const statusKpiEl=document.getElementById('statusKpiGrid');
  if(statusKpiEl){
    const HIDE=['Site Visit Schedule','Site Visit Done','Hot'];
    const dyn=lbl.filter(s=>!HIDE.includes(s)).slice(0,5);
    const cards=dyn.map(s=>{
      const cls=s==='Inactive'?'red':s==='Converted'?'green':s==='Warm'?'amber':s==='Cold'?'':'blue';
      return kpiCard('activity',sm[s].toLocaleString(),s,cls,`drillByStatus('${escHtml(s)}')`);
    });
    cards.push(kpiCard('flame',(sm['Hot']||0).toLocaleString(),'Hot Leads','red',`drillByStatus('Hot')`));
    statusKpiEl.innerHTML=cards.join('');
  }

  mkChart('statusDoughnutChart','doughnut',lbl,val,{onSliceClick:(s)=>drillByStatus(s),dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:11}}});
  if(chartInstances['statusDoughnutChart']){chartInstances['statusDoughnutChart'].data.datasets[0].backgroundColor=colors;chartInstances['statusDoughnutChart'].update();}

  // Status by Owner — same per-user sourcing
  const byOS={};
  const addOS=(s,o)=>{o=o||'Unknown';if(!byOS[s])byOS[s]={};byOS[s][o]=(byOS[s][o]||0)+1;};
  d.forEach(r=>{const s=r['Status Name']||'Unknown';if(SRC.includes(s))return;addOS(s,r['Owner Name']);});
  visits.forEach(v=>addOS('Site Visit Done',v.owner));
  convList.forEach(r=>addOS('Converted',r['Owner Name']));
  const owners=[...new Set(Object.values(byOS).flatMap(o=>Object.keys(o)))].sort();
  const sOwnerDS=ordered.filter(s=>byOS[s]).map(s=>({label:s,data:owners.map(o=>(byOS[s]&&byOS[s][o])||0),backgroundColor:STATUS_COLORS[s]||'#94a3b8',borderWidth:0}));
  mkScrollChart('statusOwnerWrap','bar',owners,sOwnerDS,{stacked:true,onBarClick:(owner)=>drillByOwner(owner)});

  // Status Trend — leads by Created Date, visits by visit date, conversions by Converted Date
  const tMap={};
  const bump=(key,s)=>{if(!key)return;if(!tMap[key])tMap[key]={};tMap[key][s]=(tMap[key][s]||0)+1;};
  d.forEach(r=>{const s=r['Status Name']||'Unknown';if(SRC.includes(s))return;const dt=parseDate(r['Created Date']);if(dt)bump(bucketKey(dt),s);});
  visits.forEach(v=>{const dt=parseDate(v.date);if(dt)bump(bucketKey(dt),'Site Visit Done');});
  convList.forEach(r=>{const dt=parseDate(r['Converted Date']||r['Created Date']);if(dt)bump(bucketKey(dt),'Converted');});
  const tKeys=sortBuckets(Object.keys(tMap));
  const stDS=ordered.filter(s=>Object.values(tMap).some(t=>t[s])).map(s=>({label:s,data:tKeys.map(k=>(tMap[k]&&tMap[k][s])||0),backgroundColor:STATUS_COLORS[s]||'#94a3b8',borderWidth:0}));
  mkScrollChart('statusTrendWrap','bar',tKeys,stDS,{stacked:true,onBarClick:(period)=>drillPeriodLeads(period)});

  const pg=getPg('statusTable');
  // Lead statuses are counts of leads. "Site Visit Done" and "Converted" are counted
  // from the Site Visits / Conversions data (visit events, deals), so they are
  // shown separately and kept out of the lead total.
  const SRC_NOTE={'Site Visit Done':'visits (from Site Visits)','Converted':'deals (from Conversions)'};
  const leadTotal=lbl.filter(l=>!SRC.includes(l)).reduce((a,l)=>a+sm[l],0);
  const rows=lbl.slice((pg.page-1)*pg.size,pg.page*pg.size).map(l=>SRC.includes(l)
    ?[badge(l)+` <span style="font-size:11px;color:#94a3b8">${SRC_NOTE[l]}</span>`,`<span class="mono">${sm[l].toLocaleString()}</span>`,'—']
    :[badge(l),`<span class="mono">${sm[l].toLocaleString()}</span>`,(leadTotal?Math.round(sm[l]/leadTotal*100):0)+'%']);
  fillTable('statusTable',['Status','Count','Share %'],rows,['Total leads (excl. visits & deals rows)',leadTotal.toLocaleString(),'100%']);
  renderPagination('statusPg','statusTable',lbl.length);
}

// ── CALLS ─────────────────────────────────────────────────────
function renderCalls(){
  const d=getFiltered();setBadge('callsCount',d.length);
  const m=getMetrics(d);
  const maxC=Math.max(...d.map(r=>callCount(r)),0);
  const touched=d.filter(r=>callCount(r)>0).length;
  const avg=touched?(m.totalCalls/touched).toFixed(1):0;

  document.getElementById('callKpiGrid').innerHTML=[
    kpiCard('phone-call',m.totalCalls.toLocaleString(),'Total Calls','','drillCalls("total")'),
    kpiCard('user-check',touched.toLocaleString(),'Contacted','green','drillCalls("touched")'),
    kpiCard('user-x',(d.length-touched).toLocaleString(),'Not Contacted','red','drillCalls("untouched")'),
    kpiCard('bar-chart-2',avg,'Avg Calls/Lead','amber','drillCalls("avg")'),
    kpiCard('trending-up',maxC,'Max Calls on 1 Lead','purple','drillCalls("max")'),
    kpiCard('percent',m.visitRate+'%','Visit Rate (Calls→Visit)','cyan','drillCalls("touched")'),
  ].join('');

  const dist={};d.forEach(r=>{const c=callCount(r);dist[c]=(dist[c]||0)+1;});
  const dKeys=Object.keys(dist).sort((a,b)=>+a-+b);
  mkScrollChart('callCountWrap','bar',dKeys.map(k=>`${k} call${k!='1'?'s':''}`),dKeys.map(k=>dist[k]),{single:true,label:'Leads',
    onBarClick:(label,idx)=>{
      const cc=parseInt(dKeys[idx]);
      const leads=d.filter(r=>callCount(r)===cc);
      showDrill(`Leads with ${cc} call${cc!==1?'s':''} (${leads.length})`,leads.map(leadRow),LEAD_H);
    }
  });

  const outcomes={};
  d.forEach(r=>{const o=callOutcomeOf(r);outcomes[o]=(outcomes[o]||0)+1;});
  mkChart('callOutcomeChart','doughnut',Object.keys(outcomes),Object.values(outcomes),{onSliceClick:(o)=>drillCallOutcome(o),dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:12}}});

  const tsMap=buildTimeSeries(d,'Created Date'),tsKeys=sortBuckets(Object.keys(tsMap));
  mkScrollChart('callTrendWrap','line',tsKeys,tsKeys.map(k=>tsMap[k]),{single:true,label:'Leads',ds:{backgroundColor:'rgba(37,99,235,.08)',borderColor:'#2563eb',pointBackgroundColor:'#2563eb',pointRadius:3}});

  const pg=getPg('callTable');
  const rows=d.slice((pg.page-1)*pg.size,pg.page*pg.size).map(r=>[
    `${r['FirstName']||''} ${r['LastName']||''}`.trim()||'—',
    `<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,
    escHtml(r['Owner Name']||'—'),`<span class="mono">${callCount(r)}</span>`,
    `<div class="note-cell">${escHtml(r['Latest 1st Call Details']||'—')}</div>`,
    `<span class="mono" style="font-size:11px">${fmtDate(r['Latest 1st Call Date'])}</span>`,
    `<div class="note-cell">${escHtml(r['Latest 2nd Call Details']||'—')}</div>`,
    `<span class="mono" style="font-size:11px">${fmtDate(r['Latest 2nd Call Date'])}</span>`,
    `<div class="note-cell">${escHtml(r['Latest 3rd Call Details']||'—')}</div>`,
    `<span class="mono" style="font-size:11px">${fmtDate(r['Latest 3rd Call Date'])}</span>`,
  ]);
  const tCalls=d.reduce((s,r)=>s+callCount(r),0);
  fillTable('callTable',['Name','Mobile','Owner','# Calls','Call 1','Date 1','Call 2','Date 2','Call 3','Date 3'],rows,
    ['Total: '+d.length,'','',tCalls,'','','','','','']);
  renderPagination('callPg','callTable',d.length);
}
// Outcome of the lead's most recent call ("Latest 1st Call Details" is the newest
// call in the CRM export). Rules are checked in order; spelling variants that
// sales staff actually use are included.
const CALL_OUTCOMES=[
  ['Not Interested', /(not coming|won'?t come|will not come|no visit)/],   // negatives before "visit"
  ['Visit Planned / Done',/\b(visit|schedul|meeting|will come|coming)/],
  ['Already Purchased',/(purchas|already (bought|booked)|done (other|from other|somewhere)|bought|other side|booked (other|elsewhere))/],
  ['Duplicate / Junk',/(duplicate|same lead|broker|\btest|glitch|spam|junk|fake|by mistake|timepass|time pass)/],
  ['Wrong / Invalid Number',/(wrong|invalid|not valid|doesn'?t exist|does not exist|not exist|out of service|not in service|incorrect|no such|number blocked|blocked|number not (working|available)|incoming barred|not connecting)/],
  ['Unreachable',    /(switch(ed)? ?off|not reachable|unreachable|out of (coverage|network)|bus+y|phone close|number close|incom+ing call(ing|s)? (close|are not|not)|can'?t receive|voice ?mail|temporar)/],
  ['Not Received',   /(\bcnr\b|not (received|recieved|recived|pick|picking|answer|responding|lift)|didn'?t (answer|pick|receive)|no answer|no response|call cut|\bcc\b|disconnect|ringing|many times call|call back|call later|make call|recording|not respon)/],
  ['Not Interested', /(not (interest|intrest|intersted|intrested|intested|requir|required|need|enq|enu|inq|looking|search)|no (any )?(req|requirement|requirment|need|interest|plan)|note interested|not plan|plan pos|no inquiry|no more interested|nathi|plan (cancel|drop|postpone)|cancel|dropped)/],
  ['Budget Issue',   /(budget|low price|price issue|expensive|costly)/],
  ['Location / Other Mismatch',/(out of (city|loc)|other loc|location|loction|out of state|cast|community|no options?)/],
];
function callOutcomeOf(r){
  const det=(r['Latest 1st Call Details']||'').toLowerCase().replace(/\s+/g,' ').trim();
  if(!det||/^[.\-:,\s]*$/.test(det))return 'No Call';
  for(const [label,re] of CALL_OUTCOMES)if(re.test(det))return label;
  return 'Connected';
}
function drillCallOutcome(outcome){
  const d=getFiltered().filter(r=>callOutcomeOf(r)===outcome);
  showDrill(`${outcome} (${d.length})`,d.map(leadRow),LEAD_H);
}
function drillCalls(type){
  const d=getFiltered();const maxC=Math.max(...d.map(r=>callCount(r)),0);let rows=[],title='';
  switch(type){
    case 'total':    rows=d.filter(r=>callCount(r)>0);title='All Called Leads';break;
    case 'touched':  rows=d.filter(r=>callCount(r)>0);title='Contacted Leads';break;
    case 'untouched':rows=d.filter(r=>!(callCount(r)>0));title='Not Contacted';break;
    case 'avg':      rows=d.filter(r=>callCount(r)>0);title='Called Leads (Avg)';break;
    case 'max':      rows=d.filter(r=>callCount(r)===maxC);title=`Leads with Max ${maxC} Calls`;break;
  }
  showDrill(title+` (${rows.length})`,rows.map(leadRow),LEAD_H);
}

// ── VISITS ────────────────────────────────────────────────────
function renderVisits(){
  const isY2B=activeCompany===Y2B_ID;
  const visits=getFilteredVisits();   // normalised {mobile,by,date,location,project,name,_raw}
  setBadge('visitsCount',visits.length);

  // Revisit: mobiles appearing 2+ times
  const mobCount={};visits.forEach(v=>{if(v.mobile)mobCount[v.mobile]=(mobCount[v.mobile]||0)+1;});
  const revisitMobiles=new Set(Object.keys(mobCount).filter(mk=>mobCount[mk]>1));

  if(!visits.length){
    const el=document.getElementById('visitKpiGrid');
    let msg;
    if(activeCompany===Y2B_ID && visitsCache.length===0){
      msg='No rows loaded from the <strong>site_visit</strong> table. If you just imported data, make sure the table has a public read (SELECT) policy in Supabase — the dashboard reads with the anon key.';
    }else if(getCompanyVisits().length>0){
      msg='No visits match the current filters. Try clearing the date range or owner filter.';
    }else{
      msg='No visit data available for this company.';
    }
    if(el)el.innerHTML=`<p style="padding:20px;color:#94a3b8;line-height:1.6">${msg}</p>`;
    ['visitStatusChart','revisitChart'].forEach(id=>{if(chartInstances[id])chartInstances[id].destroy();});
    ['visitProjectWrap','visitLocationWrap','visitProjectChartWrap'].forEach(id=>{const w=document.getElementById(id);if(w)w.innerHTML='';});
    fillTable('visitTable',['Date','Staff','Customer','Mobile','Location','Project','Source'],[]);
    renderPagination('visitPg','visitTable',0);
    return;
  }

  const uniqueClients=new Set(visits.map(v=>v.mobile).filter(Boolean)).size;
  const uniqueStaff=new Set(visits.map(v=>v.by).filter(Boolean)).size;
  const projectCount=new Set(visits.map(v=>v.project&&v.project.trim()).filter(Boolean)).size;
  const uniqueLocs=new Set(visits.map(v=>v.location&&v.location.trim()).filter(Boolean)).size;
  const revisitCount=revisitMobiles.size;

  document.getElementById('visitKpiGrid').innerHTML=[
    kpiCard('map-pin',visits.length.toLocaleString(),'Total Visits','green','drillVisits("all")'),
    kpiCard('users',uniqueClients,'Unique Clients','','drillVisits("clients")'),
    kpiCard('user-check',uniqueStaff,'Staff Members','purple','drillVisits("staff")'),
    kpiCard('repeat',revisitCount.toLocaleString(),'Revisits (2+ visits)','amber','drillVisits("revisit")'),
    kpiCard('check-circle',projectCount,'Project Count','','drillVisitProjects()'),
    kpiCard('compass',uniqueLocs,'Location Count','cyan','drillVisitLocations()'),
  ].join('');

  // By staff (clickable)
  const nameMap={};visits.forEach(v=>{nameMap[v.by]=(nameMap[v.by]||0)+1;});
  const staffLbl=Object.keys(nameMap);
  mkChart('visitStatusChart','doughnut',staffLbl,staffLbl.map(l=>nameMap[l]),{dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:13}},
    onSliceClick:(label)=>{const list=visits.filter(v=>v.by===label);showDrill(`Visits by ${label} (${list.length})`,list.map(visitRowFmt),VISIT_H);}
  });

  // Over time (clickable)
  const tMap={};
  visits.forEach(v=>{const dt=parseDate(v.date);if(!dt)return;const k=bucketKey(dt);if(k)tMap[k]=(tMap[k]||0)+1;});
  const tKeys=sortBuckets(Object.keys(tMap));
  mkScrollChart('visitProjectWrap','bar',tKeys,tKeys.map(k=>tMap[k]),{single:true,label:'Visits',
    onBarClick:(period)=>{const list=visits.filter(v=>{const dt=parseDate(v.date);return dt&&bucketKey(dt)===period;});showDrill(`Visits in ${period} (${list.length})`,list.map(visitRowFmt),VISIT_H);}
  });

  // By location (clickable)
  const locMap={};visits.forEach(v=>{const l=v.location||'Unknown';locMap[l]=(locMap[l]||0)+1;});
  const locLbl=Object.keys(locMap).sort((a,b)=>locMap[b]-locMap[a]).slice(0,20);
  mkScrollChart('visitLocationWrap','bar',locLbl,locLbl.map(l=>locMap[l]),{single:false,label:'Visits',
    onBarClick:(loc)=>{const list=visits.filter(v=>(v.location||'Unknown')===loc);showDrill(`Visits in ${loc} (${list.length})`,list.map(visitRowFmt),VISIT_H);}
  });

  // By project — split "A / B / C" into separate projects, count each (clickable)
  const projMap={};
  visits.forEach(v=>{
    splitProjects(v.project).forEach(p=>{projMap[p]=(projMap[p]||0)+1;});
  });
  const projLbl=Object.keys(projMap).sort((a,b)=>projMap[b]-projMap[a]).slice(0,30);
  mkScrollChart('visitProjectChartWrap','bar',projLbl,projLbl.map(l=>projMap[l]),{single:false,label:'Visits',
    onBarClick:(proj)=>{const list=visits.filter(v=>splitProjects(v.project).includes(proj));showDrill(`Visits to ${proj} (${list.length})`,list.map(visitRowFmt),VISIT_H);}
  });

  // Revisits by staff (mobiles 2+ for that staff) — clickable
  const revisitByStaff={};
  const staffMob={};
  visits.forEach(v=>{if(!staffMob[v.by])staffMob[v.by]={};if(v.mobile)staffMob[v.by][v.mobile]=(staffMob[v.by][v.mobile]||0)+1;});
  Object.keys(staffMob).forEach(o=>{revisitByStaff[o]=Object.values(staffMob[o]).filter(c=>c>1).length;});
  const rLbl=Object.keys(revisitByStaff).filter(o=>revisitByStaff[o]>0).sort((a,b)=>revisitByStaff[b]-revisitByStaff[a]);
  mkChart('revisitChart','bar',rLbl,rLbl.map(l=>revisitByStaff[l]),{single:true,
    onBarClick:(staff)=>{
      const mc={};visits.filter(v=>v.by===staff).forEach(v=>{if(v.mobile)mc[v.mobile]=(mc[v.mobile]||0)+1;});
      const reMob=new Set(Object.keys(mc).filter(mk=>mc[mk]>1));
      const list=visits.filter(v=>v.by===staff&&reMob.has(v.mobile));
      showDrill(`Revisits by ${staff} (${list.length})`,list.map(visitRowFmt),VISIT_H);
    }
  });

  // Table
  const pg=getPg('visitTable');
  const rows=visits.slice((pg.page-1)*pg.size,pg.page*pg.size).map(v=>[
    `<span class="mono">${fmtDate(v.date)}</span>`,escHtml(v.by||'—'),escHtml(v.name||'—'),
    `<span class="mono">${escHtml(v.mobile||'—')}</span>`,
    escHtml(v.location||'—'),
    v.project?escHtml(v.project):'<span style="color:#cbd5e1;font-style:italic">TBD</span>',
    v.source?escHtml(v.source):'—'
  ]);
  fillTable('visitTable',['Date','Staff','Customer','Mobile','Location','Project','Source'],rows,
    ['Total: '+visits.length,'','','','','','']);
  renderPagination('visitPg','visitTable',visits.length);
}
function drillVisits(type){
  const visits=getFilteredVisits();
  const mobCount={};visits.forEach(v=>{if(v.mobile)mobCount[v.mobile]=(mobCount[v.mobile]||0)+1;});
  const revisitMobiles=new Set(Object.keys(mobCount).filter(mk=>mobCount[mk]>1));
  const headers=VISIT_H;
  const fmt=visitRowFmt;
  let rows=[],title='';
  switch(type){
    case 'all':        rows=visits.map(fmt);title='All Site Visits';break;
    case 'clients':    rows=visits.map(fmt);title='All Visits (by Client)';break;
    case 'staff':      rows=visits.map(fmt);title='All Visits (by Staff)';break;
    case 'revisit':    rows=visits.filter(v=>revisitMobiles.has(v.mobile)).map(fmt);title='Revisit Records';break;
    case 'withProject':rows=visits.filter(v=>v.project).map(fmt);title='Visits with Project';break;
    case 'locations':  rows=visits.map(fmt);title='All Visits by Location';break;
  }
  showDrill(title+` (${rows.length})`,rows,headers);
}
// Distinct projects we've visited, with visit count each
function drillVisitProjects(){
  const m={};
  getFilteredVisits().forEach(v=>{ const p=(v.project||'').trim(); if(p) m[p]=(m[p]||0)+1; });
  const rows=Object.keys(m).sort((a,b)=>m[b]-m[a]).map(p=>[escHtml(p),`<span class="mono">${m[p].toLocaleString()}</span>`]);
  showDrill(`Projects Visited (${rows.length})`,rows,['Project','Visits']);
}
// Distinct locations we've visited, with visit count each
function drillVisitLocations(){
  const m={};
  getFilteredVisits().forEach(v=>{ const l=(v.location||'').trim(); if(l) m[l]=(m[l]||0)+1; });
  const rows=Object.keys(m).sort((a,b)=>m[b]-m[a]).map(l=>[escHtml(l),`<span class="mono">${m[l].toLocaleString()}</span>`]);
  showDrill(`Locations Visited (${rows.length})`,rows,['Location','Visits']);
}

// ── BUDGET ────────────────────────────────────────────────────
function renderBudget(){
  const d=getFiltered();setBadge('budgetCount',d.length);
  const propMap={},bhkMap={},projMap={};
  d.forEach(r=>{
    const p=r['Property']||'Unknown';propMap[p]=(propMap[p]||0)+1;
    const b=r['Property Type']||'Unknown';bhkMap[b]=(bhkMap[b]||0)+1;
    const j=r['Project Name']||'Unknown';projMap[j]=(projMap[j]||0)+1;
  });

  const flatCount=d.filter(r=>(r['Property']||'').toLowerCase().includes('flat')).length;
  const plotCount=d.filter(r=>(r['Property']||'').toLowerCase().includes('plot')).length;

  const budgetKpiEl=document.getElementById('budgetKpiGrid');
  if(budgetKpiEl) budgetKpiEl.innerHTML=[
    kpiCard('building-2',d.length.toLocaleString(),'Total Leads','','drillBudget("all")'),
    kpiCard('home',flatCount.toLocaleString(),'Flat Seekers','blue','drillBudget("flat")'),
    kpiCard('map',plotCount.toLocaleString(),'Plot Seekers','amber','drillBudget("plot")'),
    kpiCard('layers',Object.keys(bhkMap).length,'BHK Configs','purple','drillBudget("bhk")'),
    kpiCard('building-2',Object.keys(projMap).length,'Projects','cyan','drillBudget("projects")'),
  ].join('');

  mkChart('propTypeChart','doughnut',Object.keys(propMap),Object.values(propMap),{onSliceClick:(p)=>drillByProperty(p),dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:13}}});
  mkChart('bhkChart','pie',Object.keys(bhkMap),Object.values(bhkMap),{onSliceClick:(b)=>drillByBhk(b),dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:12}}});
  const pLbl=Object.keys(projMap).sort((a,b)=>projMap[b]-projMap[a]);
  mkScrollChart('projectChartWrap','bar',pLbl,pLbl.map(l=>projMap[l]),{single:false,label:'Leads',onBarClick:(proj)=>{const list=getFiltered().filter(r=>(r['Project Name']||'Unknown')===proj);showDrill(`${proj} Leads (${list.length})`,list.map(leadRow),LEAD_H);}});

  const pg=getPg('budgetTable');
  const rows=d.slice((pg.page-1)*pg.size,pg.page*pg.size).map(r=>[
    `${r['FirstName']||''} ${r['LastName']||''}`.trim()||'—',
    `<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,
    escHtml(r['Project Name']||'—'),escHtml(r['Property Type']||'—'),
    escHtml(r['Property']||'—'),escHtml(r['Property Location']||'—'),badge(r['Status Name'])
  ]);
  fillTable('budgetTable',['Name','Mobile','Project','BHK','Type','Location','Status'],rows,
    ['Total: '+d.length,'','','','','','']);
  renderPagination('budgetPg','budgetTable',d.length);
}
function drillBudget(type){
  const d=getFiltered();let rows=[],title='';
  switch(type){
    case 'all':      rows=d;title='All Leads';break;
    case 'flat':     rows=d.filter(r=>(r['Property']||'').toLowerCase().includes('flat'));title='Flat Seekers';break;
    case 'plot':     rows=d.filter(r=>(r['Property']||'').toLowerCase().includes('plot'));title='Plot Seekers';break;
    case 'bhk':      rows=d;title='All BHK Leads';break;
    case 'projects': rows=d;title='All Project Leads';break;
  }
  showDrill(title+` (${rows.length})`,rows.map(leadRow),LEAD_H);
}

// ── CONVERTED ─────────────────────────────────────────────────
function renderConverted(){
  const rows=getFilteredConverted();
  setBadge('convertedCount',rows.length);
  if(!rows.length){const el=document.getElementById('convertedKpiGrid');if(el)el.innerHTML='<p style="padding:20px;color:#94a3b8">No conversions for this selection.</p>';['convOwnerChart','convOwnerPie','convSourceBar'].forEach(id=>{if(chartInstances[id])chartInstances[id].destroy();});const w=document.getElementById('convTrendWrap');if(w)w.innerHTML='';fillTable('convTable',['Customer','Mobile','Project','Owner','Source','Date','Visits','Calls'],[]);renderPagination('convPg','convTable',0);return;}
  const isY2B=activeCompany===Y2B_ID;
  const totalVisits=rows.reduce((s,r)=>s+(parseInt(r['Site Visit Done Count'])||0),0);
  const totalCalls=rows.reduce((s,r)=>s+(parseInt(r['Make Call Count'])||1),0);
  const uniqueOwners=new Set(rows.map(r=>r['Owner Name']).filter(Boolean)).size;
  const uniqueSrc=new Set(rows.map(r=>r['Source Name']).filter(Boolean)).size;
  const m=getMetrics(getFiltered());

  document.getElementById('convertedKpiGrid').innerHTML=[
    kpiCard('check-circle',rows.length.toLocaleString(),'Total Converted','green','drillConv("all")'),
    kpiCard('users',uniqueOwners,'Unique Owners','','drillConv("owners")'),
    kpiCard('radio',uniqueSrc,'Lead Sources','cyan','drillConv("sources")'),
    kpiCard('map-pin',totalVisits.toLocaleString(),'Total Visits','amber','drillConv("visits")'),
    kpiCard('phone',totalCalls.toLocaleString(),'Total Calls','purple','drillConv("calls")'),
    kpiCard('percent',m.closureRate+'%','Closure Rate (Visit→Close)','green','drillConv("all")'),
  ].join('');

  const ownerMap={},srcMap={};
  rows.forEach(r=>{const o=r['Owner Name']||'Unknown';ownerMap[o]=(ownerMap[o]||0)+1;const s=r['Source Name']||'Unknown';srcMap[s]=(srcMap[s]||0)+1;});
  const oLbl=Object.keys(ownerMap).sort((a,b)=>ownerMap[b]-ownerMap[a]);
  mkChart('convOwnerChart','bar',oLbl,oLbl.map(l=>ownerMap[l]),{onBarClick:(o)=>drillConvByOwner(o),dl:{display:true,anchor:'end',align:'end',color:'#334155',font:{weight:'700',size:12}}});
  mkChart('convOwnerPie','doughnut',oLbl,oLbl.map(l=>ownerMap[l]),{onSliceClick:(o)=>drillConvByOwner(o),dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:12}}});
  mkChart('convSourceBar','bar',Object.keys(srcMap),Object.values(srcMap),{onBarClick:(s)=>drillConvBySource(s),dl:{display:true,anchor:'end',align:'end',color:'#334155',font:{weight:'700',size:12}}});

  // Conversion trend — bucket by Converted Date using the active granularity
  const cMap={};
  rows.forEach(r=>{const d=parseDate(r['Converted Date']||r['Created Date']);if(!d)return;const k=bucketKey(d);if(k)cMap[k]=(cMap[k]||0)+1;});
  const mKeys=sortBuckets(Object.keys(cMap));
  mkScrollChart('convTrendWrap','line',mKeys,mKeys.map(k=>cMap[k]),{single:true,label:'Conversions',ds:{backgroundColor:'rgba(5,150,105,.08)',borderColor:'#059669',pointBackgroundColor:'#059669',pointRadius:3}});

  const pg=getPg('convTable');
  const getName=r=>(`${r['FirstName']||''} ${r['LastName']||''}`.trim())||r['CustomerName']||'—';
  const rows2=rows.slice((pg.page-1)*pg.size,pg.page*pg.size).map(r=>[
    escHtml(getName(r)),`<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,
    escHtml(r['Project Name']||r['Total Visited Projects Name']||'—'),
    escHtml(r['Owner Name']||'—'),escHtml(r['Source Name']||'—'),
    `<span class="mono">${fmtDate(r['Converted Date']||r['Created Date'])}</span>`,
    r['Site Visit Done Count']||0,parseInt(r['Make Call Count'])||1
  ]);
  fillTable('convTable',['Customer','Mobile','Project','Owner','Source','Date','Visits','Calls'],rows2,
    ['Total: '+rows.length,'','','','','',totalVisits,totalCalls]);
  renderPagination('convPg','convTable',rows.length);
}
function drillConv(type){
  const rows=getFilteredConverted();let filtered=[],title='';
  const isY2B=activeCompany===Y2B_ID;
  const getName=r=>(`${r['FirstName']||''} ${r['LastName']||''}`.trim())||r['CustomerName']||'—';
  const fmt=r=>[escHtml(getName(r)),`<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,escHtml(r['Owner Name']||'—'),escHtml(r['Source Name']||'—'),`<span class="mono">${fmtDate(r['Converted Date']||r['Created Date'])}</span>`,r['Site Visit Done Count']||0,parseInt(r['Make Call Count'])||1];
  const hdrs=['Customer','Mobile','Owner','Source','Date','Visits','Calls'];
  switch(type){
    case 'all':     filtered=rows;title='All Conversions';break;
    case 'owners':  filtered=rows;title='By Owner';break;
    case 'sources': filtered=rows;title='By Source';break;
    case 'visits':  filtered=rows.filter(r=>parseInt(r['Site Visit Done Count'])>0);title='With Visits';break;
    case 'calls':   filtered=rows.filter(r=>parseInt(r['Make Call Count'])>0);title='With Calls';break;
  }
  showDrill(title+` (${filtered.length})`,filtered.map(fmt),hdrs);
}

// ── COMPARISON ────────────────────────────────────────────────
// Employee universe = union of lead-owners + visit-staff + conversion-owners
function getCompEmployees(){
  const set=new Set(allOwners);
  getCompanyVisits().forEach(v=>{if(v.owner)set.add(v.owner);});
  getCompanyConverted().forEach(r=>{if(r['Owner Name'])set.add(r['Owner Name']);});
  return [...set].sort();
}
function buildCompCheckboxes(){
  const emps=getCompEmployees();
  compSelected=new Set(emps);
  const wrap=document.getElementById('compCheckboxes');if(!wrap)return;
  wrap.innerHTML=emps.map(o=>`<label class="comp-check-item checked" data-owner="${escHtml(o)}" onclick="toggleComp(this)"><span class="check-dot"></span>${escHtml(o)}</label>`).join('');
}
function toggleComp(el){const o=el.dataset.owner;if(compSelected.has(o)){compSelected.delete(o);el.classList.remove('checked');}else{compSelected.add(o);el.classList.add('checked');}renderSection('comparison');}

// Per-employee maps shared by Employee Comparison and Home
function getEmployeeMaps(d){
  const allConv=getFilteredConverted();
  // Per-owner visit + revisit maps from the proper visit source
  const visits=getFilteredVisits();
  const visByOwner={}, revisitByOwner={}, mobByOwner={};
  visits.forEach(v=>{
    visByOwner[v.owner]=(visByOwner[v.owner]||0)+1;
    if(!mobByOwner[v.owner])mobByOwner[v.owner]={};
    if(v.mobile)mobByOwner[v.owner][v.mobile]=(mobByOwner[v.owner][v.mobile]||0)+1;
  });
  Object.keys(mobByOwner).forEach(o=>{revisitByOwner[o]=Object.values(mobByOwner[o]).filter(c=>c>1).length;});
  const convByOwner={};allConv.forEach(r=>{const o=r['Owner Name']||'Unknown';convByOwner[o]=(convByOwner[o]||0)+1;});
  // Per-employee lead subset (may be empty for pure visit-staff)
  const leadsByOwner={};d.forEach(r=>{const o=r['Owner Name']||'Unknown';(leadsByOwner[o]=leadsByOwner[o]||[]).push(r);});
  const callsByOwner={};Object.keys(leadsByOwner).forEach(o=>{callsByOwner[o]=leadsByOwner[o].reduce((t,r)=>t+callCount(r),0);});
  return {leadsByOwner,callsByOwner,visByOwner,revisitByOwner,convByOwner};
}

function renderComparison(){
  const metric=document.getElementById('compMetric')?.value||'leads';
  const d=getFiltered(),owners=[...compSelected];if(!owners.length)return;
  const {leadsByOwner,callsByOwner,visByOwner,revisitByOwner,convByOwner}=getEmployeeMaps(d);
  // All metrics keyed directly by employee name
  const fn={
    leads:  o=>(leadsByOwner[o]||[]).length,
    calls:  o=>callsByOwner[o]||0,
    visits: o=>visByOwner[o]||0,
    revisit:o=>revisitByOwner[o]||0,
    converted:o=>convByOwner[o]||0,
    inactive:o=>(leadsByOwner[o]||[]).filter(r=>r['Status Name']==='Inactive').length,
    visitRate:o=>{const c=callsByOwner[o]||0;const v=visByOwner[o]||0;return c?Math.round(v/c*100):0;},
    closureRate:o=>{const v=visByOwner[o]||0;const cv=convByOwner[o]||0;return v?Math.round(cv/v*100):0;},
  }[metric]||(o=>(leadsByOwner[o]||[]).length);

  const vals=owners.map(o=>fn(o)),maxVal=Math.max(...vals,0);
  document.getElementById('compScorecard').innerHTML=owners.map((o,i)=>`<div class="comp-score-card" style="border-left-color:${PALETTE[i%PALETTE.length]}"><div class="cs-name">${escHtml(o)}</div><div class="cs-val">${vals[i]}${['visitRate','closureRate'].includes(metric)?'%':''}</div><div class="cs-sub">${metric}</div></div>`).join('');

  mkChart('compBarChart','bar',owners,owners.map((_,i)=>vals[i]),{
    ds:{backgroundColor:owners.map((_,i)=>PALETTE[i%PALETTE.length]),borderWidth:0},
    dl:{display:true,anchor:'end',align:'end',color:'#334155',font:{weight:'700',size:12,family:FONT}},
    single:false,extra:{plugins:{legend:{display:false}}},
    onBarClick:(o)=>drillByOwner(o)
  });
  mkChart('compPieChart','doughnut',owners,vals,{onSliceClick:(o)=>drillByOwner(o),dl:{display:true,formatter:v=>v,color:'#fff',font:{weight:'700',size:12}}});

  const tMap=buildTimeSeries(d.filter(r=>owners.includes(r['Owner Name'])),'Created Date','Owner Name'),tKeys=sortBuckets(Object.keys(tMap));
  const tDS=owners.map((o,i)=>({label:o,data:tKeys.map(k=>(tMap[k]&&tMap[k][o])||0),borderColor:PALETTE[i%PALETTE.length],backgroundColor:'transparent',borderWidth:2,tension:.4,pointRadius:3,fill:false}));
  mkScrollChart('compTrendWrap','line',tKeys,tDS,{});

  // Conversion comparison extra chart (reuses convByOwner from above)
  mkChart('compConvChart','bar',owners,owners.map(o=>convByOwner[o]||0),{
    ds:{backgroundColor:owners.map((_,i)=>PALETTE[i%PALETTE.length]),borderWidth:0},
    dl:{display:true,anchor:'end',align:'end',color:'#334155',font:{weight:'700',size:12}},
    single:false,extra:{plugins:{legend:{display:false}}},
    onBarClick:(o)=>drillConvByOwner(o)
  });

  // Build rows + accumulate totals
  let tLeads=0,tCalls=0,tVis=0,tRev=0,tConv=0;
  const maxConv=Math.max(...owners.map(o=>convByOwner[o]||0),0);   // "vs Top" ranks by conversions
  const compRows=owners.map((o)=>{
    const sub=d.filter(r=>r['Owner Name']===o);
    const cv=convByOwner[o]||0;
    const vis=visByOwner[o]||0;
    const rev=revisitByOwner[o]||0;
    const calls=sub.reduce((t,r)=>t+callCount(r),0);
    const vr=fmtRate(vis,calls);
    const cr=fmtRate(cv,vis);
    const rr=fmtRate(rev,vis);
    tLeads+=sub.length;tCalls+=calls;tVis+=vis;tRev+=rev;tConv+=cv;
    return[`<span style="cursor:pointer;color:var(--blue-600);font-weight:600" onclick="drillByOwner('${escHtml(o).replace(/'/g,"\\'")}')">${escHtml(o)}</span>`,sub.length,calls,vis,rev,cv,vr,rr,cr,
      cv===maxConv&&maxConv>0?'<span class="badge b-green">Top</span>':`<span class="badge b-grey">${maxConv?Math.round(cv/maxConv*100):0}%</span>`];
  });
  const totVr=tCalls?Math.round(tVis/tCalls*100):0;
  const totCr=tVis?Math.round(tConv/tVis*100):0;
  const totRr=tVis?Math.round(tRev/tVis*100):0;
  fillTable('compTable',['Employee','Leads','Calls','Visits','Revisits','Converted','Visit Rate %','Revisit Rate %','Closure Rate %','vs Top'],
    compRows,
    ['Total',tLeads,tCalls,tVis,tRev,tConv,fmtRate(tVis,tCalls),fmtRate(tRev,tVis),fmtRate(tConv,tVis),'']);
}

// ── LIFECYCLE ─────────────────────────────────────────────────
function getLifecycleData(){
  const d=getFiltered();
  const m=getMetrics(d);
  const total        =d.length;
  const active       =d.filter(r=>!['Inactive'].includes(r['Status Name'])).length;
  const totalCalls   =m.totalCalls;
  const visited      =m.visitsDone;                                       // total visit events
  const uniqueClients=new Set(getFilteredVisits().map(v=>v.mobile).filter(Boolean)).size;  // distinct people who visited
  const revisited    =m.revisits;                                         // distinct clients who visited 2+ times
  const hwc          =hwCounts();                                          // uploaded Hot & Warm list (active clients)
  const warm         =hwc.warm;
  const hot          =hwc.hot;
  const converted    =m.converted;
  const visitRate    =m.visitRate;
  const uniqueRate   =visited?Math.round(uniqueClients/visited*100):0;         // unique clients as % of all visits
  const revisitRate  =uniqueClients?Math.round(revisited/uniqueClients*100):0; // revisited as % of unique clients
  const closureRate  =m.closureRate;

  // A simple, cascading funnel a non-technical user can read top to bottom:
  // every stage narrows down from the one above it.
  const stages=[
    {id:'lc-received',icon:'inbox',label:'Leads Received',val:total,color:'#2563eb',desc:'Total leads in the system',pct:100,drillFn:'drillLC("all")'},
    {id:'lc-active',icon:'zap',label:'Active Leads',val:active,color:'#8b5cf6',desc:'Not marked inactive',pct:total?Math.round(active/total*100):0,drillFn:'drillLC("active")'},
    {id:'lc-called',icon:'phone',label:'Calls Made',val:totalCalls,color:'#0891b2',desc:'Total call attempts',pct:null,drillFn:'drillLC("called")'},
    {id:'lc-visited',icon:'map-pin',label:'Site Visits',val:visited,color:'#059669',desc:`${visited.toLocaleString()} total visits — ${visitRate}% of calls turned into a visit`,pct:visitRate,drillFn:'drillLC("visited")'},
    {id:'lc-unique',icon:'user-check',label:'Unique Clients',val:uniqueClients,color:'#0284c7',desc:`${uniqueClients.toLocaleString()} different people out of ${visited.toLocaleString()} visits (${uniqueRate}%)`,pct:uniqueRate,drillFn:'drillLC("uniqueClients")'},
    {id:'lc-revisit',icon:'refresh-cw',label:'Revisit',val:revisited,color:'#f59e0b',desc:`${revisited.toLocaleString()} clients came back again — ${revisitRate}% of unique clients`,pct:revisitRate,drillFn:'drillLC("revisit")'},
    {id:'lc-warm',icon:'thermometer',label:'Warm Cases',val:warm,color:'#f97316',desc:'Active Warm clients (Hot & Warm list)',pct:total?Math.round(warm/total*100):0,drillFn:'drillLC("warm")'},
    {id:'lc-hot',icon:'flame',label:'Hot Cases',val:hot,color:'#dc2626',desc:'Active Hot clients (Hot & Warm list)',pct:total?Math.round(hot/total*100):0,drillFn:'drillLC("hot")'},
    {id:'lc-closed',icon:'check-circle',label:'Closure',val:converted,color:'#10b981',desc:`Closure rate: ${closureRate}% of visits`,pct:closureRate,drillFn:'drillLC("closed")'},
  ];

  return {stages,total,converted,closureRate};
}
function renderLifecycle(){
  const {stages,total,converted,closureRate}=getLifecycleData();
  const lcWrap=document.getElementById('lifecycleStages');
  if(!lcWrap)return;

  // Hero funnel band — headline of the whole journey: Leads In → Closures
  const overallRaw=total?converted/total*100:0;        // same rounding as Home (0.2%)
  const overallConv=overallRaw>0&&overallRaw<10?overallRaw.toFixed(1).replace(/\.0$/,''):Math.round(overallRaw);
  const hero=`
    <div class="lc-hero">
      <div class="lc-hero-end">
        <div class="lc-hero-num">${total.toLocaleString()}</div>
        <div class="lc-hero-lbl"><i data-lucide="inbox" style="width:12px;height:12px"></i> Leads In</div>
      </div>
      <div class="lc-hero-flow">
        <div class="lc-hero-track"><div class="lc-hero-fill" style="width:${Math.max(overallConv,3)}%"></div></div>
        <div class="lc-hero-conv">${overallConv}% overall conversion</div>
      </div>
      <div class="lc-hero-end">
        <div class="lc-hero-num accent">${converted.toLocaleString()}</div>
        <div class="lc-hero-lbl">Closures <i data-lucide="check-circle" style="width:12px;height:12px"></i></div>
      </div>
    </div>`;

  // Numbered spine of stage cards, each with a conversion ring (or cumulative tally)
  const spine=stages.map((s,i)=>{
    const num=String(i+1).padStart(2,'0');
    const meter=s.pct!==null
      ? `<div class="lc-ring" style="--p:${Math.min(s.pct,100)}"><span>${s.pct}%</span></div>`
      : `<div class="lc-tally" title="Cumulative count">&Sigma;</div>`;
    return `
    <div class="lc-stage" onclick="${s.drillFn.replace(/"/g,"'")}" style="--c:${s.color};--tint:${s.color}14;--ring-track:${s.color}26;animation-delay:${i*0.07}s">
      <div class="lc-rail"><span class="lc-rail-num">${num}</span></div>
      <div class="lc-node">
        <div class="lc-orb"><i data-lucide="${s.icon}"></i></div>
        <div class="lc-body">
          <div class="lc-label">${s.label}</div>
          <div class="lc-val">${s.val.toLocaleString()}</div>
          <div class="lc-desc">${s.desc}</div>
        </div>
        ${meter}
        <i data-lucide="arrow-up-right" class="lc-go"></i>
      </div>
    </div>`;
  }).join('');

  lcWrap.innerHTML=hero+`<div class="lc-spine">${spine}</div>`;

  // Deal Coach mascot
  const mascot=document.getElementById('lcMascot');
  if(mascot)mascot.innerHTML=buildMascot(closureRate);

  // Summary chart
  const labels=stages.filter(s=>s.pct!==null).map(s=>s.label);
  const vals=stages.filter(s=>s.pct!==null).map(s=>s.pct);
  const colors=stages.filter(s=>s.pct!==null).map(s=>s.color);
  mkChart('lifecycleChart','bar',labels,vals,{
    single:false,
    ds:{backgroundColor:colors,borderWidth:0},
    dl:{display:true,anchor:'end',align:'end',color:'#334155',font:{weight:'700',size:11}},
    extra:{plugins:{legend:{display:false}},scales:{y:{max:100,ticks:{callback:v=>v+'%'}}}}
  });

  lucide.createIcons();
}
function drillLC(type){
  const d=getFiltered();let rows=[],title='';
  // visited / revisit / closed use the proper sources
  if(type==='visited'||type==='revisit'){
    const visits=getFilteredVisits();
    const mobCount={};visits.forEach(v=>{if(v.mobile)mobCount[v.mobile]=(mobCount[v.mobile]||0)+1;});
    const revisitMobiles=new Set(Object.keys(mobCount).filter(mk=>mobCount[mk]>1));
    const fmt=visitRowFmt;
    const list=type==='revisit'?visits.filter(v=>revisitMobiles.has(v.mobile)):visits;
    showDrill((type==='revisit'?'Re-Visits':'Site Visits')+` (${list.length})`,list.map(fmt),VISIT_H);
    return;
  }
  if(type==='uniqueClients'){
    // One row per distinct client (their most recent visit) — the "how many
    // different people visited" list, as opposed to every visit event.
    const visits=getFilteredVisits();
    const seen=new Set(),list=[];
    visits.forEach(v=>{ if(!v.mobile||seen.has(v.mobile))return; seen.add(v.mobile); list.push(v); });
    showDrill(`Unique Clients (${list.length})`,list.map(visitRowFmt),VISIT_H);
    return;
  }
  if(type==='closed'){
    const conv=getFilteredConverted();
    const isY2B=activeCompany===Y2B_ID;
    const getName=r=>(`${r['FirstName']||''} ${r['LastName']||''}`.trim())||r['CustomerName']||'—';
    const fmt=r=>[escHtml(getName(r)),`<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,escHtml(r['Owner Name']||'—'),escHtml(r['Source Name']||'—'),`<span class="mono">${fmtDate(r['Converted Date']||r['Created Date'])}</span>`];
    showDrill(`Closures (${conv.length})`,conv.map(fmt),['Customer','Mobile','Owner','Source','Date']);
    return;
  }
  switch(type){
    case 'all':     rows=d;title='All Leads Received';break;
    case 'active':  rows=d.filter(r=>r['Status Name']!=='Inactive');title='Active Leads';break;
    case 'called':  rows=d.filter(r=>callCount(r)>0);title='Leads with Calls Made';break;
    case 'warm':    drillHW('Warm');return;
    case 'hot':     drillHW('Hot');return;
  }
  showDrill(title+` (${rows.length})`,rows.map(leadRow),LEAD_H);
}

function buildMascot(closureRate){
  const mood=closureRate>=20?'happy':closureRate>=10?'neutral':'thinking';
  const expressions={
    happy:`<circle cx="14" cy="14" r="2" fill="#10b981"/><circle cx="22" cy="14" r="2" fill="#10b981"/><path d="M10 20 Q18 26 26 20" stroke="#10b981" stroke-width="2" fill="none" stroke-linecap="round"/>`,
    neutral:`<circle cx="14" cy="14" r="2" fill="#f59e0b"/><circle cx="22" cy="14" r="2" fill="#f59e0b"/><line x1="11" y1="21" x2="25" y2="21" stroke="#f59e0b" stroke-width="2" stroke-linecap="round"/>`,
    thinking:`<circle cx="14" cy="14" r="2" fill="#3b82f6"/><circle cx="22" cy="14" r="2" fill="#3b82f6"/><path d="M26 20 Q18 16 10 20" stroke="#3b82f6" stroke-width="2" fill="none" stroke-linecap="round"/><circle cx="29" cy="10" r="1.5" fill="#3b82f6" opacity=".6"/><circle cx="32" cy="7" r="2.5" fill="#3b82f6" opacity=".4"/>`
  };
  const msgs={happy:'🏆 Outstanding! High closure rate!',neutral:'📈 Getting there! Keep pushing!',thinking:'💡 Focus on visit-to-close conversions'};
  return`
  <div class="lc-mascot-wrap">
    <div class="lc-coach-head"><i data-lucide="sparkles" style="width:13px;height:13px"></i> Deal Coach</div>
    <svg class="lc-mascot-svg" viewBox="0 0 140 160" xmlns="http://www.w3.org/2000/svg">
      <!-- House body -->
      <rect x="30" y="75" width="80" height="70" rx="4" fill="#dbeafe" class="lc-house-body"/>
      <!-- Roof -->
      <polygon points="20,78 70,30 120,78" fill="#2563eb" class="lc-roof"/>
      <!-- Door -->
      <rect x="55" y="110" width="30" height="35" rx="3" fill="#1d4ed8"/>
      <circle cx="80" cy="128" r="2.5" fill="#93c5fd"/>
      <!-- Windows -->
      <rect x="35" y="88" width="22" height="18" rx="3" fill="#93c5fd" opacity=".7"/>
      <rect x="83" y="88" width="22" height="18" rx="3" fill="#93c5fd" opacity=".7"/>
      <!-- Face on house -->
      <g class="lc-face" transform="translate(52,95)">${expressions[mood]}</g>
      <!-- Chimney with smoke -->
      <rect x="88" y="45" width="12" height="22" rx="2" fill="#1e3a5f" class="lc-chimney"/>
      <circle cx="94" cy="38" r="4" fill="#94a3b8" opacity=".4" class="lc-smoke s1"/>
      <circle cx="98" cy="30" r="3" fill="#94a3b8" opacity=".3" class="lc-smoke s2"/>
      <circle cx="92" cy="23" r="2.5" fill="#94a3b8" opacity=".2" class="lc-smoke s3"/>
      <!-- Path/walkway -->
      <path d="M55 145 L85 145 L90 158 L50 158 Z" fill="#cbd5e1"/>
      <!-- Stars (for happy) -->
      ${mood==='happy'?`<text x="8" y="50" font-size="14" class="lc-star s1">⭐</text><text x="110" y="45" font-size="12" class="lc-star s2">✨</text>`:''}
    </svg>
    <div class="lc-mascot-msg">${msgs[mood]}</div>
    <div class="lc-closure-pill">Closure Rate: <strong>${closureRate}%</strong></div>
  </div>`;
}

// ── ALL LEADS ─────────────────────────────────────────────────
function renderLeadsTable(){
  const search=(document.getElementById('tableSearch')?.value||'').toLowerCase().trim();
  const d=getFiltered().filter(r=>{if(!search)return true;return(`${r['FirstName']}${r['LastName']}${r['Mobile No.']}${r['Email Id']}${r['Project Name']}${r['Status Name']}${r['Source Name']}${r['Owner Name']}`).toLowerCase().includes(search);});
  setBadge('allLeadsCount',d.length);
  const pg=getPg('allLeads');
  const rows=d.slice((pg.page-1)*pg.size,pg.page*pg.size).map(r=>[
    `${r['FirstName']||''} ${r['LastName']||''}`.trim()||'—',
    `<span class="mono">${escHtml(r['Mobile No.']||'—')}</span>`,
    r['Email Id']?`<span style="font-size:11px">${escHtml(r['Email Id'])}</span>`:'—',
    escHtml(r['Project Name']||'—'),escHtml(r['Property Type']||'—'),
    escHtml(r['Property Location']||'—'),badge(r['Status Name']),
    escHtml(r['Source Name']||'—'),escHtml(r['Owner Name']||'—'),
    `<span class="mono">${callCount(r)}</span>`,
    r['IsSiteVisitDone']==='Yes'?'<span class="badge b-green">Yes</span>':'<span class="badge b-grey">No</span>',
    `<span class="mono" style="font-size:11px">${fmtDate(r['Created Date'])}</span>`,
  ]);
  fillTable('allLeadsTable',['Name','Mobile','Email','Project','BHK','Location','Status','Source','Owner','Calls','Visited','Created'],rows,
    ['Total: '+d.length,'','','','','','','','',d.reduce((s,r)=>s+callCount(r),0),'','']);
  renderPagination('pagination','allLeads',d.length);
}
function debouncedLeadsRender(){clearTimeout(_searchTimer);_searchTimer=setTimeout(()=>{resetPg('allLeads');renderLeadsTable();lucide.createIcons();},200);}

// ── ADMIN PANEL (delegates to db-manager.js — secure /api/db-manager) ──
function renderAdmin(){
  if(typeof initDatabaseSection==='function'){
    initDatabaseSection();
  }
}

// ── CONFIGURATION ─────────────────────────────────────────────
// First feature: per-user visit-data source (site_visit table vs master_data).
let _cfgSel={};   // working selections while the page is open: user -> 'default'|'site_visit'|'master_data'

// Every person who could "do" a visit: lead owners + site_visit "Visit Done By"
function getAllVisitUsers(){
  const set=new Set();
  masterCache.forEach(r=>{ if(r['Owner Name']) set.add(normName(r['Owner Name'])); });
  visitsCache.forEach(r=>{ const n=normName(r['Visit Done By']); if(n&&n!=='Unknown') set.add(n); });
  set.delete('Unknown');
  return [...set].sort((a,b)=>a.localeCompare(b));
}

function renderConfiguration(){
  const sec=document.getElementById('section-configuration');
  if(!sec) return;
  // seed working selections from the saved config each time the page opens
  _cfgSel={};
  getAllVisitUsers().forEach(u=>{ _cfgSel[u]=visitSourceConfig[u]||'default'; });

  sec.innerHTML=`
    <div class="sec-head"><h2 class="sec-title">Configuration</h2></div>
    <div class="chart-card cfg-card">
      <div class="cl"><i data-lucide="database" class="cl-i"></i>Visit Data Source — per User</div>
      <p class="cfg-help">
        Choose which table each user's <strong>site-visit</strong> data is read from.
        <em>Default</em> follows the company rule — yes2broker reads the <strong>site_visit</strong> table,
        custom companies derive visits from <strong>master_data</strong>. Set an explicit source for any
        user whose visits live in the other table.
      </p>
      <div class="cfg-toolbar">
        <div class="cfg-search">
          <i data-lucide="search" style="width:13px;height:13px;color:#94a3b8"></i>
          <input id="cfgSearch" type="text" placeholder="Search user…" oninput="renderCfgList(this.value)"/>
        </div>
        <div class="cfg-bulk">
          <span>Set shown to:</span>
          <button class="cfg-bulk-btn" onclick="cfgBulk('default')">Default</button>
          <button class="cfg-bulk-btn" onclick="cfgBulk('site_visit')">Site Visit</button>
          <button class="cfg-bulk-btn" onclick="cfgBulk('master_data')">Master Data</button>
        </div>
      </div>
      <div id="cfgList" class="cfg-list"></div>
      <div class="cfg-footer">
        <span class="cfg-dirty" id="cfgDirty"></span>
        <button class="btn-primary" id="cfgSaveBtn" onclick="saveVisitSourceConfig()">Save Configuration</button>
      </div>
    </div>`;
  renderCfgList('');
  lucide.createIcons();
}

function renderCfgList(search){
  const wrap=document.getElementById('cfgList'); if(!wrap) return;
  const q=(search||'').toLowerCase().trim();
  const users=Object.keys(_cfgSel).sort((a,b)=>a.localeCompare(b)).filter(u=>!q||u.toLowerCase().includes(q));
  if(!users.length){ wrap.innerHTML='<p class="cfg-empty">No users match.</p>'; updateCfgDirty(); return; }
  const opt=(cur,val,label)=>`<option value="${val}"${cur===val?' selected':''}>${label}</option>`;
  wrap.innerHTML=users.map(u=>{
    const v=_cfgSel[u]||'default';
    const tag=v==='site_visit'?'<span class="cfg-tag sv">site_visit</span>'
            :v==='master_data'?'<span class="cfg-tag md">master_data</span>'
            :'<span class="cfg-tag df">default</span>';
    const safe=escHtml(u).replace(/'/g,"\\'");
    return `<div class="cfg-row">
        <span class="cfg-user"><i data-lucide="user" style="width:13px;height:13px;color:#94a3b8"></i>${escHtml(u)}</span>
        ${tag}
        <select class="cfg-select" onchange="cfgSet('${safe}',this.value)">
          ${opt(v,'default','Default')}
          ${opt(v,'site_visit','Site Visit table')}
          ${opt(v,'master_data','Master Data table')}
        </select>
      </div>`;
  }).join('');
  lucide.createIcons();
  updateCfgDirty();
}
function cfgSet(user,val){ _cfgSel[user]=val; renderCfgList(document.getElementById('cfgSearch')?.value||''); }
function cfgBulk(val){
  const q=(document.getElementById('cfgSearch')?.value||'').toLowerCase().trim();
  Object.keys(_cfgSel).forEach(u=>{ if(!q||u.toLowerCase().includes(q)) _cfgSel[u]=val; });
  renderCfgList(document.getElementById('cfgSearch')?.value||'');
}
function updateCfgDirty(){
  let changed=0;
  Object.keys(_cfgSel).forEach(u=>{ if(_cfgSel[u]!==(visitSourceConfig[u]||'default')) changed++; });
  const el=document.getElementById('cfgDirty');
  if(el) el.textContent=changed?`${changed} unsaved change${changed>1?'s':''}`:'All changes saved';
  const btn=document.getElementById('cfgSaveBtn');
  if(btn) btn.classList.toggle('cfg-has-changes',changed>0);
}
async function saveVisitSourceConfig(){
  const btn=document.getElementById('cfgSaveBtn');
  if(btn){ btn.disabled=true; btn.textContent='Saving…'; }
  try{
    // Store only explicit overrides; rebuild the whole table each save.
    const rows=Object.keys(_cfgSel)
      .filter(u=>_cfgSel[u]==='site_visit'||_cfgSel[u]==='master_data')
      .map(u=>({user_name:u,source:_cfgSel[u]}));
    await sbDelete('visit_source_config','id=gte.0');
    if(rows.length) await sbPost('visit_source_config',rows);
    // refresh in-memory config + recompute everything that depends on visits
    visitSourceConfig={};
    rows.forEach(r=>{ visitSourceConfig[normName(r.user_name)]=r.source; });
    invalidate(); invalidateMobileIndex();
    updateCfgDirty();
    showToast('Configuration saved — visit numbers updated','success');
  }catch(err){ showToast('Save failed: '+err.message,'error'); }
  finally{ if(btn){ btn.disabled=false; btn.textContent='Save Configuration'; } }
}

// ── UI STATES ─────────────────────────────────────────────────
function showLoading(){document.getElementById('loadingScreen').style.display='flex';document.getElementById('errorScreen').style.display='none';document.getElementById('dashboard').style.display='none';}
function showDashboard(){
  document.getElementById('loadingScreen').style.display='none';
  document.getElementById('errorScreen').style.display='none';
  const db=document.getElementById('dashboard');
  db.style.opacity='0';db.style.display='block';
  requestAnimationFrame(()=>{db.style.transition='opacity .3s ease';db.style.opacity='1';});
  lucide.createIcons();
}
function showError(msg){document.getElementById('loadingScreen').style.display='none';document.getElementById('errorScreen').style.display='flex';document.getElementById('dashboard').style.display='none';const el=document.getElementById('errorMsg');if(el){el.style.whiteSpace='pre-wrap';el.style.maxWidth='520px';el.textContent=msg;}lucide.createIcons();}
