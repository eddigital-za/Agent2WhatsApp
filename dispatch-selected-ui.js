'use strict';
// Uses the existing authenticated dashboard and order dialog. No order writes.
function selectedRunBanner(panel){
 const box=node('section',undefined,'plan-card');box.append(node('h2','Plan your run'),node('p','Choose the orders. Pin any fixed stops. Dispatch arranges the rest.','sub'));
 const go=node('button','Choose orders and plan', 'primary');go.type='button';go.onclick=()=>openSelectedRun();box.append(go);panel.append(box);
}
async function openSelectedRun(){
 workspacePanel('Plan a run','This creates a route only. It does not change order dates or send customer messages.');
 const root=$('orderExtras'),form=node('form');form.className='selected-run-form';form.noValidate=true;root.append(form);
 const status=node('p',undefined,'result');status.setAttribute('role','status');
 const corrections=node('section',undefined,'selected-location-issues');corrections.hidden=true;form.prepend(corrections);
 const label=(parent,title,input)=>{const l=node('label',title);l.className='selected-field';l.append(input);parent.append(l);return input;};
 const input=(value,type='text')=>{const e=node('input');e.type=type;e.value=value||'';return e;};
 const choose=(pairs,value)=>{const e=node('select');for(const [v,t] of pairs){const opt=node('option',t);opt.value=v;e.append(opt);}e.value=value;return e;};
 const grid=node('div',undefined,'selected-run-grid');form.append(grid);
 let defaults={};try{defaults=JSON.parse(localStorage.getItem('btsa.run.locations')||'{}')||{};}catch{}
 const start=label(grid,'Start location',input(defaults.start||'Woodhaven, Durban'));
 const finish=label(grid,'Finish location',input(defaults.finish||'Woodhaven, Durban'));
 const nowZA=new Date(Date.now()+2*3600000).toISOString().slice(0,16);
 const departure=label(grid,'Leave at',input(nowZA,'datetime-local'));
 const dates=label(grid,'Booked dates',choose([['route','Plot route and flag date conflicts'],['strict','Only plan within booked dates']],'route'));
 const capacity=label(grid,'Trailer',choose([['5','Own trailer · 5 bikes'],['7','Own trailer · 7 bikes'],['12','Hired trailer · up to 12 bikes']],'7'));
 form.append(node('h3','Orders for this run'),node('p','Select up to 24 orders. Stop details can stay closed unless you need to change this run.','sub'));
 const search=label(form,'Find a bike, customer or route',input(''));
 const list=node('div',undefined,'selected-run-orders');form.append(list);
 const rows=[];
 const isDone=s=>['Delivered','Cancelled','Duplicate'].includes(s);
 for(const o of data.orders.filter(o=>!bookingClosed(o))){
  const row=node('section',undefined,'selected-run-order'),check=input('','checkbox');check.checked=selected.has(o.externalId);
  const title=node('label');title.className='selected-order-title';title.append(check,node('strong',[o.bike,o.clientName].filter(Boolean).join(' · ')));row.append(title,node('p',o.route,'sub'));
  const fields=node('div');fields.hidden=!check.checked;row.append(fields);
  const trip=label(fields,'Trip',choose([['1','Outbound trip'],...(o.returnTrip?[['2','Return trip']]:[])],isDone(o.status)&&o.returnTrip?'2':'1'));
  const mode=label(fields,'What happens on this run?',choose([['collect','Collect and deliver'],['aboard','Already aboard · deliver only'],['depot','Load from depot and deliver'],['handover','Collect and hand over']],'collect'));
  trip.parentElement.hidden=!o.returnTrip;
  const stopDetails=node('details');stopDetails.append(node('summary','Stop locations and vehicle space'));fields.append(stopDetails);
  const origin=label(stopDetails,'Collect / load from (address or latitude, longitude)',input(o.collectionAddress));
  const dest=label(stopDetails,'Deliver / hand over at (address or latitude, longitude)',input(o.deliveryAddress));
  const handover=input('','checkbox');label(stopDetails,'End this leg at a handover depot',handover);handover.onchange=()=>{if(handover.checked)dest.value=defaults.handover||'Cheetah Express Depot, Pomona, Kempton Park';updatePins();};
  const space=label(stopDetails,'Vehicle space',choose([['','Use order details'],['bike','Bike'],['car','Car (maximum one car + three bikes)']],''));
  const qty=label(stopDetails,'Quantity',input(o.quantity||'1','number'));qty.min='1';qty.max='12';
  const hint=node('p',undefined,'sub');fields.append(hint);
  function reset(){const t=trip.value==='2'?{...o,...o.returnTrip,actualCollection:o.returnTrip.actualCollection||null,collectionAddress:o.returnTrip.collectionAddress||o.deliveryAddress,deliveryAddress:o.returnTrip.deliveryAddress||o.collectionAddress}:o;const collected=t.actualCollection||['Collected','In Transit'].includes(t.status);mode.value=collected?'depot':'collect';origin.value=collected?'':t.collectionAddress||'';dest.value=t.deliveryAddress||'';stopDetails.open=!!collected;hint.textContent=collected?'Choose Already aboard, or enter where the bike is now. Its original collection will not be repeated.':'';origin.parentElement.hidden=false;updatePins();}
  mode.onchange=()=>{origin.parentElement.hidden=mode.value==='aboard';if(mode.value==='handover'){handover.checked=true;dest.value=defaults.handover||'Cheetah Express Depot, Pomona, Kempton Park';}else if(!handover.checked){const t=trip.value==='2'?o.returnTrip:o;dest.value=t.deliveryAddress||(trip.value==='2'?o.collectionAddress:o.deliveryAddress)||'';}updatePins();};
  trip.onchange=reset;
  check.onchange=()=>{fields.hidden=!check.checked;updatePins();};
  list.append(row);rows.push({o,row,check,trip,mode,origin,dest,space,qty,handover,reset});
 }
 search.oninput=()=>{const q=search.value.trim().toLowerCase();for(const r of rows)r.row.hidden=!r.check.checked&&!([r.o.bike,r.o.clientName,r.o.route].join(' ').toLowerCase().includes(q));};
 const pins=node('div',undefined,'selected-run-grid');form.append(pins);
 const first=label(pins,'First stop (optional)',choose([['','Let Dispatch choose']],''));
 const last=label(pins,'Last stop (optional)',choose([['','Let Dispatch choose']],''));
 const via=label(form,'Waypoints in order (one address or latitude, longitude per line)',node('textarea'));via.rows=2;via.placeholder='For example: Cheetah Express Depot, Pomona';via.oninput=()=>updatePins();
 function updatePins(){if(typeof first==='undefined')return;const pairs=[['','Let Dispatch choose']];for(const r of rows.filter(r=>r.check.checked)){const id=r.o.externalId+':'+r.trip.value,name=r.o.bike+' · '+r.o.clientName;if(r.mode.value!=='aboard')pairs.push([id+':pickup',(r.mode.value==='depot'?'Load ':'Collect ')+name]);pairs.push([id+':drop',(r.mode.value==='handover'||r.handover.checked?'Handover ':'Deliver ')+name]);}via.value.split('\n').map(s=>s.trim()).filter(Boolean).forEach((s,i)=>pairs.push(['waypoint:'+i,'Via '+s]));for(const select of [first,last]){const old=select.value;select.replaceChildren();for(const [v,t] of pairs){const opt=node('option',t);opt.value=v;select.append(opt);}select.value=pairs.some(p=>p[0]===old)?old:'';}}
 const avoid=node('details',undefined,'order-panel');avoid.append(node('summary','Areas to avoid'));form.append(avoid);
 avoid.append(node('p','Saved buffers are route exclusions, not live risk ratings. A stop inside one needs a different meeting point.','sub'));
 const zoneRows=[];
 function addZone(z){const row=node('div',undefined,'selected-zone');const name=label(row,'Area name',input(z.name)),centre=label(row,'Centre: latitude, longitude',input(z.lat+', '+z.lon)),radius=label(row,'Radius (km)',input(z.radius,'number'));radius.min='.25';radius.max='3';radius.step='.05';const remove=input('','checkbox');label(row,'Remove this area',remove);avoid.append(row);zoneRows.push({name,centre,radius,remove});}
 const add=node('button','Add area');add.type='button';add.onclick=()=>addZone({name:'New area',lat:'',lon:'',radius:1});avoid.append(add);
 const saveAreas=node('button','Save areas');saveAreas.type='button';avoid.append(saveAreas);
 function readAreas(){return zoneRows.filter(z=>!z.remove.checked).map(z=>{const [lat,lon]=z.centre.value.split(',').map(Number);return {name:z.name.value,lat,lon,radius:Number(z.radius.value)};});}
 saveAreas.onclick=async()=>{try{await api('/dispatch/run-areas',{areas:readAreas()});status.textContent='Areas saved for future runs.';}catch(e){status.textContent=e.message;}};
 form.append(node('p','Planning sends only the entered location text and route coordinates to Photon, OSRM and Valhalla.','sub'));
 const submit=node('button','Plan this run','primary');form.append(submit,status);
 const previous=node('details',undefined,'order-panel');previous.append(node('summary','Recent runs'));root.append(previous);
 try{const saved=await api('/dispatch/selected-runs');saved.areas.forEach(addZone);for(const p of saved.plans){const b=node('button',new Date(p.createdAt).toLocaleDateString()+' · '+p.stops+' stops · '+Math.round(p.km)+' km');b.type='button';b.onclick=async()=>{try{showSelectedRun(await api('/dispatch/selected-runs/'+p.id),root);}catch(e){status.textContent=e.message;}};previous.append(b);}}catch(e){status.textContent=e.message;submit.disabled=true;}
 for(const r of rows)r.reset();updatePins();
 form.onsubmit=async e=>{e.preventDefault();corrections.hidden=true;submit.disabled=true;status.textContent='Locating stops, arranging your load and checking the road route. New addresses can take a minute.';status.scrollIntoView({block:'nearest',behavior:'smooth'});try{
  const items=rows.filter(r=>r.check.checked).map(r=>({id:r.o.externalId+':'+r.trip.value,version:r.o.version,mode:r.mode.value,handover:r.handover.checked,pickupAddress:r.origin.value,dropAddress:r.dest.value,space:r.space.value,quantity:Number(r.qty.value)}));
  const result=await api('/dispatch/selected-runs',{items,datePolicy:dates.value,start:start.value,finish:finish.value,departure:departure.value,capacity:Number(capacity.value),first:first.value,last:last.value,waypoints:via.value.split('\n').map(s=>s.trim()).filter(Boolean),areas:readAreas()});try{localStorage.setItem('btsa.run.locations',JSON.stringify({start:start.value,finish:finish.value,handover:items.find(i=>i.handover)?.dropAddress||defaults.handover}));}catch{}showSelectedRun(result,root);status.textContent='Run calculated and saved. All selected orders are included.';
 }catch(error){status.textContent=error.message;corrections.replaceChildren(node('h2',error.locationIssues?.length?'Locations to confirm':'Run could not be calculated'),node('p',error.message));corrections.hidden=false;corrections.setAttribute('role','alert');if(error.locationIssues?.length){const grouped=new Map();for(const issue of error.locationIssues){if(!grouped.has(issue.address))grouped.set(issue.address,issue);}for(const issue of grouped.values()){
  const card=node('section',undefined,'selected-stop');card.append(node('strong',issue.kind+' · '+issue.label),node('p',issue.address),node('p','The exact entrance is not mapped. Choose a nearby result, then tap the map at the correct entrance. No approximate pin is used until you confirm it.','sub'));
  const candidates=issue.candidates||[],coords=label(card,'Confirmed latitude, longitude',input('')),map=node('div');card.append(map);
  const show=p=>{coords.value=p[1].toFixed(6)+', '+p[0].toFixed(6);map.replaceChildren();const pin={point:[...p]};drawSelectedMap(map,{geometry:[p,[p[0]+.001,p[1]+.001]],start:pin,finish:pin,stops:[],zones:[]},point=>{coords.value=point[1].toFixed(6)+', '+point[0].toFixed(6);});};
  if(candidates.length){const choices=label(card,'Map area (not an exact house pin)',choose(candidates.map((c,i)=>[String(i),c.label||'Nearby result '+(i+1)]),'0'));choices.onchange=()=>show(candidates[Number(choices.value)].point);show(candidates[0].point);}else card.append(node('p','No nearby map result. Paste coordinates from Maps into the field above.'));
  const maps=node('a','Find this address in Maps');maps.href='https://www.google.com/maps/search/?api=1&query='+encodeURIComponent(issue.address);maps.target='_blank';maps.rel='noopener';card.append(maps);
  const use=node('button','Confirm this entrance','primary');use.type='button';use.onclick=async()=>{try{const [lat,lon]=coords.value.split(',').map(Number);if(!coords.value.trim()||!Number.isFinite(lat)||!Number.isFinite(lon))throw Error('Choose a map pin first.');await api('/dispatch/run-location',{address:issue.address,lat,lon});use.disabled=true;use.textContent='Location confirmed';}catch(e){status.textContent=e.message;card.append(node('p',e.message));}};card.append(use);corrections.append(card);
 }const retry=node('button','Retry this run','primary');retry.type='button';retry.onclick=()=>form.onsubmit({preventDefault(){}});corrections.append(retry);}corrections.scrollIntoView({block:'start',behavior:'smooth'});}finally{submit.disabled=false;}};
}
function showSelectedRun(run,root){
 root.querySelector('.selected-run-result')?.remove();const box=node('section',undefined,'selected-run-result');root.prepend(box);
 box.append(node('h2','Your planned run'),node('p',Math.round(run.km)+' road km · '+run.driveHours.toFixed(1)+' driving hours · '+run.stops.length+' stops','plan-combine'));
 if(run.stale)box.append(node('p','Orders or saved exclusion settings differ from this run. Review the buffers and recalculate before using it.','plan-problem'));
 box.append(node('p',run.zones.length?'Excluded: '+run.zones.map(z=>z.name).join(', '):'No area exclusions selected.','sub'));
 if(run.dateConflicts?.length){const conflicts=node('section',undefined,'selected-location-issues');conflicts.append(node('h3','Booked dates to review'));for(const text of run.dateConflicts)conflicts.append(node('p',text));box.append(conflicts);}
 const map=node('div');map.className='selected-route-map';box.append(map);drawSelectedMap(map,run);
 const time=v=>new Intl.DateTimeFormat('en-ZA',{timeZone:'Africa/Johannesburg',weekday:'short',hour:'2-digit',minute:'2-digit'}).format(new Date(v));
 const stops=[{...run.start,kind:'Start',arrival:run.departure,bikes:run.initial.bikes,cars:run.initial.cars},...run.stops,{...run.finish,kind:'Finish',arrival:run.finishAt,bikes:0,cars:0}];
 stops.forEach((s,i)=>{const card=node('section',undefined,'selected-stop');card.classList.add(/Collect|Load/.test(s.kind)?'calendar-pickup':s.kind==='Handover'?'calendar-handover':'calendar-dropoff');card.append(node('strong',i+'. '+s.kind+' · '+(s.label||s.address)),node('p',time(s.arrival)+' · '+s.bikes+' bikes'+(s.cars?' + '+s.cars+' car':'')+' aboard'),node('small',s.address));if(i){const d=node('details');d.append(node('summary','Road directions to this stop'));for(const m of run.directions[i-1]||[])d.append(node('p',m.instruction));card.append(d);}box.append(card);});
 for(const warning of run.warnings)box.append(node('p',warning,'sub'));
 const download=node('button','Download route (GPX)');download.type='button';download.onclick=()=>{const xml='<?xml version="1.0"?><gpx version="1.1" creator="BTSA Dispatch" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>BTSA selected run</name><trkseg>'+run.geometry.map(p=>'<trkpt lat="'+p[1]+'" lon="'+p[0]+'"/>').join('')+'</trkseg></trk></gpx>';const url=URL.createObjectURL(new Blob([xml],{type:'application/gpx+xml'}));const a=node('a');a.href=url;a.download='btsa-run.gpx';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};box.append(download,node('p','Navigation apps may recalculate imported routes. Check their route still follows the exclusions.','sub'));
 box.scrollIntoView({block:'start',behavior:'smooth'});
}
function drawSelectedMap(parent,run,onPick){
 const ns='http://www.w3.org/2000/svg';const svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 800 440');svg.setAttribute('role','img');svg.setAttribute('aria-label','Road route, numbered stops and red exclusion buffers');svg.style.cssText='width:100%;height:440px;background:#edf3f3;touch-action:none';parent.append(svg);
 const project=([lon,lat],z)=>{const n=256*2**z;return [(lon+180)/360*n,(1-Math.log(Math.tan(lat*Math.PI/180)+1/Math.cos(lat*Math.PI/180))/Math.PI)/2*n];};
 const bounds=points=>{const b=[Infinity,Infinity,-Infinity,-Infinity];for(const p of points){b[0]=Math.min(b[0],p[0]);b[1]=Math.min(b[1],p[1]);b[2]=Math.max(b[2],p[0]);b[3]=Math.max(b[3],p[1]);}return b;};
 const route=run.geometry;let zoom=14;for(;zoom>3;zoom--){const b=bounds(route.map(p=>project(p,zoom)));if(b[2]-b[0]<700&&b[3]-b[1]<350)break;}
 let center;const draw=()=>{const points=route.map(p=>project(p,zoom));if(!center){const b=bounds(points);center=[(b[0]+b[2])/2,(b[1]+b[3])/2];}const x=center[0]-400,y=center[1]-220;svg.replaceChildren();const el=(tag,attrs)=>{const e=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))e.setAttribute(k,v);svg.append(e);return e;};
  for(let tx=Math.floor(x/256);tx<=Math.floor((x+800)/256);tx++)for(let ty=Math.floor(y/256);ty<=Math.floor((y+440)/256);ty++)if(tx>=0&&ty>=0&&tx<2**zoom&&ty<2**zoom)el('image',{href:'https://tile.openstreetmap.org/'+zoom+'/'+tx+'/'+ty+'.png',x:tx*256-x,y:ty*256-y,width:256,height:256});
  const path=points.map(p=>(p[0]-x)+','+(p[1]-y)).join(' ');el('polyline',{points:path,fill:'none',stroke:'#fff','stroke-width':8});el('polyline',{points:path,fill:'none',stroke:'#007b75','stroke-width':4});
  for(const z of run.zones){const p=project([z.lon,z.lat],zoom),edge=project([z.lon,z.lat+z.radius/111.32],zoom);el('circle',{cx:p[0]-x,cy:p[1]-y,r:Math.abs(edge[1]-p[1]),fill:'#f33','fill-opacity':'.18',stroke:'#b42318','stroke-width':2});}
  (onPick?[run.start]:[run.start,...run.stops,run.finish]).forEach((s,i)=>{const p=project(s.point,zoom);el('circle',{cx:p[0]-x,cy:p[1]-y,r:13,fill:'#172b36',stroke:'#fff','stroke-width':2});const t=el('text',{x:p[0]-x,y:p[1]-y+4,'text-anchor':'middle',fill:'#fff','font-size':12});t.textContent=onPick?'●':i;});
 };
 const buttons=node('div');for(const [text,delta] of [['Zoom in',1],['Zoom out',-1]]){const b=node('button',text);b.type='button';b.onclick=()=>{const next=Math.max(3,Math.min(17,zoom+delta));center=center.map(v=>v*2**(next-zoom));zoom=next;draw();};buttons.append(b);}parent.append(buttons);const credit=node('a','© OpenStreetMap contributors');credit.href='https://www.openstreetmap.org/copyright';credit.target='_blank';credit.rel='noopener';parent.append(credit);
 let drag;svg.onpointerdown=e=>{drag=[e.clientX,e.clientY,...center];svg.setPointerCapture(e.pointerId);};svg.onpointermove=e=>{if(!drag)return;const scale=800/svg.getBoundingClientRect().width;center=[drag[2]-(e.clientX-drag[0])*scale,drag[3]-(e.clientY-drag[1])*scale];draw();};svg.onpointerup=e=>{if(onPick&&drag&&Math.hypot(e.clientX-drag[0],e.clientY-drag[1])<5){const rect=svg.getBoundingClientRect(),scale=Math.min(rect.width/800,rect.height/440),x=center[0]-400+(e.clientX-rect.left-(rect.width-800*scale)/2)/scale,y=center[1]-220+(e.clientY-rect.top-(rect.height-440*scale)/2)/scale,n=256*2**zoom,p=[x/n*360-180,Math.atan(Math.sinh(Math.PI*(1-2*y/n)))*180/Math.PI];run.start.point=p;onPick(p);draw();}drag=null;};svg.onpointercancel=()=>drag=null;draw();
}
const selectedStyle=node('style');selectedStyle.textContent='.selected-location-issues{border:2px solid #b56812;background:#fff8ed;padding:16px;border-radius:10px}.selected-location-issues a{display:block;margin:12px 0}.actions{flex-wrap:wrap}#orderExtras .selected-run-form{display:grid;grid-template-columns:minmax(0,1fr);align-items:stretch;gap:18px}.selected-run-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.selected-field{display:block;font-size:13px;font-weight:600}.selected-field input:not([type=checkbox]),.selected-field select,.selected-field textarea{display:block;width:100%;box-sizing:border-box;margin-top:5px;padding:10px;border:1px solid #ccd6da;border-radius:7px;font:inherit}.selected-run-orders{max-height:48vh;overflow:auto;border:1px solid #ccd6da;border-radius:8px}.selected-run-order{padding:14px;border-bottom:1px solid #e3e8eb}.selected-order-title{display:flex;gap:10px;align-items:center;min-height:44px}.selected-run-order .selected-field{margin-top:12px}.selected-zone{padding:12px 0;border-bottom:1px solid #e3e8eb}.selected-stop{padding:14px;margin:10px 0;border-radius:8px}.selected-run-result{margin-bottom:24px}.selected-route-map{margin:16px 0}.selected-route-map button{margin:6px}.selected-stop details p{padding:7px 0;border-bottom:1px solid #ffffff80}@media(max-width:600px){.selected-run-grid{grid-template-columns:1fr}.selected-route-map svg{height:320px}}';document.head.append(selectedStyle);
$('planSelected').onclick=()=>openSelectedRun();
