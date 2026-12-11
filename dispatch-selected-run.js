'use strict';
const crypto=require('node:crypto');
const path=require('node:path');
const {expand,vehicle,routeParts,region,WOODHAVEN,POMONA}=require('./dispatch-runs');
const {town}=require('./dispatch-locations');
const DAY=86400,OPEN=6*3600,CLOSE=20*3600,SERVICE=15*60;
const DEFAULT_AREAS=[{name:'Hillbrow buffer',lon:28.0483333,lat:-26.1880556,radius:1.2}];
const fail=(message,status=400)=>Object.assign(Error(message),{status});
const clean=v=>String(v||'').trim();
const point=p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)&&p[0]>=16&&p[0]<=33&&p[1]>=-35&&p[1]<=-22;
function decodeShape(shape){
 if(Array.isArray(shape?.coordinates))return shape.coordinates;
 if(typeof shape!=='string'||shape.length>2400000)return null;
 let at=0,lat=0,lon=0;const result=[];
 const value=()=>{let sum=0,shift=0,b;do{if(at>=shape.length||shift>30)throw fail('Invalid road geometry.',503);b=shape.charCodeAt(at++)-63;if(b<0||b>63)throw fail('Invalid road geometry.',503);sum|=(b&31)<<shift;shift+=5;}while(b>=32);return sum&1?~(sum>>1):sum>>1;};
 while(at<shape.length){lat+=value();lon+=value();result.push([lon/1e6,lat/1e6]);if(result.length>120000)return null;}return result;
}
function polygon(a){return Array.from({length:25},(_,i)=>{const t=i%24*Math.PI/12;return [a.lon+Math.cos(t)*a.radius/(111.32*Math.cos(a.lat*Math.PI/180)),a.lat+Math.sin(t)*a.radius/111.32];});}
function inside(p,ring){let yes=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const a=ring[i],b=ring[j];if((a[1]>p[1])!==(b[1]>p[1])&&p[0]<(b[0]-a[0])*(p[1]-a[1])/(b[1]-a[1])+a[0])yes=!yes;}return yes;}
function cross(a,b,c){return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);}
function intersects(a,b,c,d){const on=(a,b,c)=>Math.abs(cross(a,b,c))<1e-10&&c[0]>=Math.min(a[0],b[0])-1e-10&&c[0]<=Math.max(a[0],b[0])+1e-10&&c[1]>=Math.min(a[1],b[1])-1e-10&&c[1]<=Math.max(a[1],b[1])+1e-10;return cross(a,b,c)*cross(a,b,d)<0&&cross(c,d,a)*cross(c,d,b)<0||on(a,b,c)||on(a,b,d)||on(c,d,a)||on(c,d,b);}
function crosses(points,ring){return points.some(p=>inside(p,ring))||points.slice(1).some((p,i)=>ring.slice(1).some((b,j)=>intersects(points[i],p,ring[j],b)));}
function areas(input){if(!Array.isArray(input)||input.length>5)throw fail('Use up to five areas to avoid.');return input.map(a=>{const x={name:clean(a.name).slice(0,80),lon:Number(a.lon),lat:Number(a.lat),radius:Number(a.radius)};if(!x.name||!point([x.lon,x.lat])||!Number.isFinite(x.radius)||x.radius<.25||x.radius>3)throw fail('Each area needs a name, South African map centre and radius from 0.25 to 3 km.');return x;});}
function automaticItem(o,start){
 const collected=o.actualCollection||['Collected','In Transit'].includes(o.status),legs=o.legs||[],at=[...legs].reverse().find(l=>['At depot','Handed over'].includes(l.status)&&l.to),leg=legs.find(l=>/\bBTSA\b/i.test(l.contractor||'')&&!['Handed over','Delivered','Cancelled'].includes(l.status));
 const parts=routeParts(o.route),from=region(parts[0],o.collectionAddress),to=region(parts.at(-1),o.deliveryAddress),mixed=/BTSA/i.test(o.contractor||'')&&/Cheetah/i.test(o.contractor||'');
 let pickup=collected?(at?.to||leg?.from||start):o.collectionAddress,drop=o.deliveryAddress,mode=collected?'depot':'collect',handover=false,assumption='';
 if(collected&&!at?.to&&!leg?.from)assumption='Already collected: plan loading at '+start+'. Check this is where the bike is now.';
 if(leg?.handoverAt&&leg.to){drop=leg.to;handover=true;}
 else if(mixed&&from!==to){if(from!=='Durban'&&from!=='Johannesburg'){pickup=POMONA;mode='depot';assumption='Proposed BTSA loading at Pomona after the partner handover.';}else if(to!=='Durban'&&to!=='Johannesburg'){drop=POMONA;handover=true;assumption='Proposed BTSA handover at Pomona for the partner onward leg.';}}
 if(!pickup&&parts[0]){pickup=parts[0];assumption+=' Collection street address missing; plan at the recorded town.';}if(!drop&&parts.at(-1)){drop=parts.at(-1);assumption+=' Delivery street address missing; plan at the recorded town.';}
 const quad=/\b(quad|atv|linhai|cforce|sportsman)\b/i.test(o.bike||''),unusual=quad||/\btuk\s*tuk\b/i.test(o.bike||''),load=vehicle(o);return {mode,handover,pickupAddress:pickup,dropAddress:drop,...(quad||!load&&unusual?{space:quad?'bike':'car',quantity:quad?2*(Number(o.quantity)||1):Number(o.quantity)||1}:{}),assumption:assumption+(unusual?' Vehicle space estimated from the order; check actual trailer fit.':'')};
}
function build(input,orders){
 if(!input||!Array.isArray(input.items)||!input.items.length||input.items.length>24)throw fail('Select between one and twenty-four orders per run.');
 if(input.automatic){const today=new Date(Date.now()+2*3600000).toISOString().slice(0,10),dates=expand(orders).filter(o=>input.items.some(i=>i.id===o.id)).flatMap(o=>{const handover=(o.legs||[]).find(l=>l.handoverAt&&!['Handed over','Delivered','Cancelled'].includes(l.status));const task=input.items.find(i=>i.id===o.id)?.task;return [task==='collect'?o.collection?.date:task==='deliver'?o.delivery?.date:handover?.handoverAt?.slice(0,10)||o.collection?.date||o.delivery?.date];}).filter(d=>d&&d>=today).sort();const next=new Date(Date.now()+2*3600000+86400000).toISOString().slice(0,10);input={start:WOODHAVEN,finish:WOODHAVEN,capacity:7,departure:(dates[0]||next)+'T03:00',datePolicy:'route',...input};}
 const departure=Date.parse(input.departure+'+02:00');if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(input.departure||'')||!Number.isFinite(departure))throw fail('Choose a departure date and time.');
 const day=input.departure.slice(0,10),midnight=Date.parse(day+'T00:00:00+02:00');
 const capacity=Number(input.capacity);if(![5,7,12].includes(capacity))throw fail('Choose a five, seven or twelve bike trailer.');
 const start=clean(input.start),finish=clean(input.finish);if(!start||!finish||start.length>500||finish.length>500)throw fail('Enter a starting point and finish.');
 const trips=new Map(expand(orders).map(o=>[o.id,o])),seen=new Set(),stops=[],initial={bikes:0,cars:0},warnings=[],retained=[];
 for(const requested of input.items){let item=requested;
  const o=trips.get(item.id);if(!o||seen.has(item.id))throw fail('Choose each open trip once. Closed or missing orders cannot be routed.');seen.add(item.id);
  if(Number(item.version)!==o.version)throw fail('An order changed. Refresh and review your selection.',409);
  if(item.auto){item={...item,...automaticItem(o,start)};if(item.assumption&&(!requested.task||requested.task==='both'))warnings.push(o.label+': '+item.assumption);else if(item.assumption?.includes('Vehicle space estimated'))warnings.push(o.label+': vehicle space estimated; check actual trailer fit.');}
  const task=requested.task||'both';if(!['both','collect','deliver'].includes(task))throw fail('Choose Collect only, Deliver only, or Collect & deliver.');
  if(task==='collect'){item={...item,mode:'collect',handover:false,pickupAddress:o.collectionAddress||routeParts(o.route)[0]};retained.push({ref:o.externalId,trip:o.trip,label:o.label,destination:o.deliveryAddress||routeParts(o.route).at(-1)});}
  if(task==='deliver'){const depot=[...(o.legs||[])].reverse().find(l=>['At depot','Handed over'].includes(l.status)&&l.to)?.to||(item.mode==='depot'?item.pickupAddress:'');item={...item,mode:depot&&depot!==start?'depot':'aboard',handover:false,pickupAddress:depot||start,dropAddress:o.deliveryAddress||routeParts(o.route).at(-1)};warnings.push(o.label+': delivery only, loading at '+(depot||start)+'. Original customer collection is not part of this run.');}
  const load=vehicle({...o,bike:item.space==='car'?'car':item.space==='bike'?'motorcycle':o.bike,quantity:item.quantity??o.quantity});if(!load||load.bikes>12||load.cars>1)throw fail('Confirm vehicle space for '+o.label+'.');
  if(!['collect','aboard','depot','handover'].includes(item.mode))throw fail('Choose how to handle '+o.label+'.');
  if(['collect','handover'].includes(item.mode)&&(o.actualCollection||['Collected','In Transit'].includes(o.status)))throw fail(o.label+' is already collected. Choose Already aboard or Load from depot.');
  const handover=item.handover===true||item.mode==='handover';
  const dest=clean(handover?item.dropAddress:item.dropAddress||o.deliveryAddress),origin=clean(item.mode==='depot'?item.pickupAddress:item.pickupAddress||o.collectionAddress);
  if(task!=='collect'&&!dest||item.mode!=='aboard'&&!origin)throw fail('Complete the loading and destination locations for '+o.label+'.');
  if(origin.length>500||dest.length>500)throw fail('A stop address is too long.');
  const pickId=o.id+':pickup',dropId=o.id+':drop';
  if(item.mode==='aboard'){initial.bikes+=load.bikes;initial.cars+=load.cars;}
  else stops.push({id:pickId,ref:o.externalId,trip:o.trip,label:o.label,kind:item.mode==='depot'?'Load':'Collect',address:origin,retained:task==='collect',fallback:town(routeParts(o.route)[0],origin),delta:load,eta:item.mode==='collect'||item.mode==='handover'?o.collection:null,requires:[]});
  if(task!=='collect')stops.push({id:dropId,ref:o.externalId,trip:o.trip,label:o.label,kind:handover?'Handover':'Deliver',address:dest,fallback:town(routeParts(o.route).at(-1),dest),delta:{bikes:-load.bikes,cars:-load.cars},eta:handover?null:o.delivery,requires:item.mode==='aboard'?[]:[pickId]});
  if(o.syncState!=='synced')warnings.push(o.label+': sheet changes need review. This route does not resolve them.');
  if(o.contractor!=='BTSA')warnings.push(o.label+': confirm the selected BTSA leg with the assigned transporter.');
 }
 const waypoints=input.waypoints||[];if(!Array.isArray(waypoints)||waypoints.length>4)throw fail('Use up to four waypoints.');
 waypoints.forEach((address,i)=>{address=clean(address);if(!address||address.length>500)throw fail('Complete each waypoint.');stops.push({id:'waypoint:'+i,label:address,kind:'Waypoint',address,delta:{bikes:0,cars:0},requires:i?['waypoint:'+(i-1)]:[]});});
 for(const pin of ['first','last'])if(input[pin]&&!stops.some(s=>s.id===input[pin]))throw fail('The pinned '+pin+' stop is no longer selected.');
 if(input.first&&input.first===input.last&&stops.length>1)throw fail('First and last stops must be different.');
 return {retained,automatic:input.automatic===true,routeOnly:input.datePolicy==='route',day,midnight,departure:(departure-midnight)/1000,start,finish,stops,initial,capacity,first:input.first||'',last:input.last||'',warnings,items:input.items};
}
function windowFor(eta,problem){if(problem.routeOnly||!eta?.date||eta.confidence!=='confirmed'||eta.precision==='week')return [0,14*DAY];const date=(Date.parse(eta.date+'T00:00:00+02:00')-problem.midnight)/1000;if(!Number.isFinite(date))throw fail('A booked date is invalid.');let lo=0,hi=DAY-1;if(eta.time){const [h,m]=eta.time.split(':').map(Number);lo=hi=h*3600+m*60;}else if(eta.window==='morning')hi=12*3600;else if(eta.window==='afternoon'){lo=12*3600;hi=18*3600;}return [date+lo,date+hi];}
function advance(state,seconds){let t=state.time,drive=state.drive,continuous=state.continuous,day=Math.floor(t/DAY);while(seconds>0){const room=Math.min(8*3600-drive,CLOSE-t%DAY,4*3600-continuous);if(room<=0){if(continuous>=4*3600&&drive<8*3600&&t%DAY+1800<CLOSE){t+=1800;continuous=0;}else{t=(day+1)*DAY+OPEN;drive=continuous=0;day++;}continue;}const take=Math.min(room,seconds);t+=take;drive+=take;continuous+=take;seconds-=take;}return {...state,time:t,drive,continuous};}
function visit(state,stop,seconds,problem){let next=advance(state,seconds);const [lo,hi]=windowFor(stop.eta,problem);if(next.time<lo){if(Math.floor(lo/DAY)!==Math.floor(next.time/DAY))next.drive=0;next.continuous=lo-next.time>=1800?0:next.continuous;next.time=lo;}if(next.time%DAY<OPEN)next.time=Math.floor(next.time/DAY)*DAY+OPEN;if(next.time%DAY+SERVICE>CLOSE){next.time=(Math.floor(next.time/DAY)+1)*DAY+OPEN;next.drive=next.continuous=0;}if(next.time>hi||next.time>14*DAY)return null;const bikes=next.bikes+stop.delta.bikes,cars=next.cars+stop.delta.cars;if(bikes<0||cars<0||cars>1||bikes>(cars?3:problem.capacity))return null;return {...next,time:next.time+SERVICE,bikes,cars,arrival:next.time};}
function sequence(problem,matrix){
 const {stops}=problem,n=stops.length,bits=stops.map((_,i)=>1n<<BigInt(i)),retained=stops.filter(s=>s.retained),kept=retained.reduce((a,s)=>({bikes:a.bikes+s.delta.bikes,cars:a.cars+s.delta.cars}),{bikes:0,cars:0});
 const fits=(bikes,cars)=>bikes>=0&&cars>=0&&cars<=1&&bikes<=(cars?3:problem.capacity);
 const blocked=(message,reason)=>{console.warn('Selected run search blocked',{reason,stops:n,capacity:problem.capacity,retainedBikes:kept.bikes,retainedCars:kept.cars});return Object.assign(fail(message,422),{planningReason:reason});};
 if(!fits(problem.initial.bikes,problem.initial.cars))throw blocked('The starting delivery load is '+problem.initial.bikes+' bike spaces'+(problem.initial.cars?' + '+problem.initial.cars+' car':'')+'. The limit is '+(problem.initial.cars?'one car with three bike spaces.':problem.capacity+' bike spaces.'),'starting-load');
 if(!fits(kept.bikes,kept.cars))throw blocked('The collection-only goods staying aboard until '+problem.finish+' use '+kept.bikes+' bike spaces'+(kept.cars?' + '+kept.cars+' car':'')+'. They exceed '+(kept.cars?'the one-car / three-bike-space limit.':'the '+problem.capacity+'-space trailer.')+' They need separate loads or a larger trailer.','retained-load');
 const first=stops.find(s=>s.id===problem.first),last=stops.find(s=>s.id===problem.last);
 if(first?.requires.length)throw blocked('The chosen first stop ('+first.label+') needs an earlier collection or waypoint. Let Dispatch choose the first stop.','first-stop');
 if(last&&stops.some(s=>s.requires.includes(last.id)))throw blocked('The chosen last stop ('+last.label+') still has a delivery after it. Let Dispatch choose the last stop.','last-stop');
 const initial={done:[],mask:0n,time:problem.departure,drive:0,continuous:0,bikes:problem.initial.bikes,cars:problem.initial.cars,keptBikes:0,keptCars:0,index:0,distance:0,visits:[]};
 const move=(s,i)=>{const stop=stops[i],depth=s.done.length;if(s.mask&bits[i]||stop.requires.some(id=>!s.done.includes(id)))return null;
  if(!depth&&problem.first&&stop.id!==problem.first||depth<n-1&&stop.id===problem.last||depth===n-1&&problem.last&&stop.id!==problem.last)return null;
  const moved=visit(s,stop,matrix.durations[s.index][i+1],problem);if(!moved)return null;
  const keptBikes=s.keptBikes+(stop.retained?stop.delta.bikes:0),keptCars=s.keptCars+(stop.retained?stop.delta.cars:0),mask=s.mask|bits[i];
  // Cargo collected for a later trip cannot be unloaded to make room on this run.
  if(stops.some((next,j)=>!(mask&bits[j])&&(next.delta.bikes>0||next.delta.cars>0)&&!fits(keptBikes+next.delta.bikes,keptCars+next.delta.cars)))return null;
  return {...moved,keptBikes,keptCars,mask,done:[...s.done,stop.id],index:i+1,distance:s.distance+matrix.distances[s.index][i+1],visits:[...s.visits,{...stop,at:moved.arrival,bikes:moved.bikes,cars:moved.cars}]};
 };
 let beam=[initial];for(let depth=0;depth<n;depth++){const groups=new Map();for(const s of beam)for(let i=0;i<n;i++){const next=move(s,i);if(!next)continue;const key=next.mask+':'+next.index+':'+Math.floor(next.time/DAY),group=groups.get(key)||[];
   const dominates=(a,b)=>a.time<=b.time&&a.drive<=b.drive&&a.continuous<=b.continuous&&a.distance<=b.distance;
   if(group.some(v=>dominates(v,next)))continue;groups.set(key,[...group.filter(v=>!dominates(next,v)),next]);}
  const candidates=[...groups.values()].flat();candidates.sort((a,b)=>a.time-b.time||a.distance-b.distance);beam=candidates.slice(0,96);if(!beam.length)break;
 }
 if(!beam.some(s=>s.done.length===n)){
  // Bounded feasibility fallback; do not confuse a pruned beam with impossibility.
  const deadline=Date.now()+1500;let nodes=0,found=null;const dead=new Set();
  const search=s=>{if(s.done.length===n){found=s;return true;}if(++nodes>30000||Date.now()>deadline)return false;const key=s.mask+':'+s.index+':'+s.time+':'+s.drive+':'+s.continuous;if(dead.has(key))return false;
   const choices=stops.map((_,i)=>move(s,i)).filter(Boolean).sort((a,b)=>{const da=stops[a.index-1].delta,db=stops[b.index-1].delta;return (da.bikes+da.cars<0?0:1)-(db.bikes+db.cars<0?0:1)||a.time-b.time;});for(const next of choices)if(search(next))return true;dead.add(key);return false;};search(initial);if(found)beam=[found];else throw blocked(problem.routeOnly?'The route search could not fit every selected stop within 14 travel days and the current load/pins. The selection is retained; check any fixed first/last stops and the collection-only load.':'The booked dates prevent a complete run with these stops. Choose Plot route and flag date conflicts to review a proposed sequence without changing bookings.','search-exhausted');
 }
 return beam.filter(s=>s.done.length===n).map(s=>({...advance(s,matrix.durations[s.index][n+1]),visits:s.visits,distance:s.distance+matrix.distances[s.index][n+1]})).sort((a,b)=>a.time-b.time||a.distance-b.distance)[0];
}

function createSelectedRuns({db,get,now=()=>new Date().toISOString(),fetcher=globalThis.fetch,sleep=ms=>new Promise(r=>setTimeout(r,ms))}){
 db.exec('CREATE TABLE IF NOT EXISTS dispatch_selected_plans(id TEXT PRIMARY KEY,data TEXT NOT NULL,created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS dispatch_run_areas(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS dispatch_run_geocodes(query TEXT PRIMARY KEY,data TEXT NOT NULL,at INTEGER NOT NULL);');
 let working=false,lastLookup=0;
 const savedAreas=()=>{const row=db.prepare('SELECT data FROM dispatch_run_areas WHERE id=1').get();return row?JSON.parse(row.data):DEFAULT_AREAS;};
 async function json(url,options={}){
  const host=new URL(url).hostname,service=host.includes('photon')?'Address lookup (Photon)':host.includes('osrm')?'Road travel times (OSRM)':'Avoidance-aware routing (Valhalla)';
  for(let attempt=0;attempt<2;attempt++){let status=0;try{const r=await fetcher(url,{...options,signal:AbortSignal.timeout(15000),headers:{'User-Agent':'BTSA-Dispatch/selected-run','Content-Type':'application/json',...options.headers}});status=r.status||0;let body;try{body=await r.json();}catch{throw Error('Invalid map response');}if(!r.ok){if(/circumference.*exclude_polygons/i.test(body.error||''))throw fail('The area buffers are too large for this route service. Reduce their radii and try again.',422);if(body.error_code===154)throw Object.assign(fail('Road section exceeds the provider distance limit.',422),{splitRoad:true});if(status>=400&&status<500&&status!==429)throw fail(service+' rejected this route request (HTTP '+status+'). Your selected bikes are retained.',503);throw Error('Map response failed');}return body;}catch(e){if(e.status)throw e;console.warn('Selected run map request failed',{service,status,code:e.cause?.code||e.name,attempt:attempt+1});if(!attempt){await sleep(1200);continue;}throw fail(service+' is unavailable after retrying'+(status?' (HTTP '+status+')':'')+'. Your selected bikes are retained. Try this run again shortly.',503);}}
 }

 async function locate(address){
  const raw=address.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);if(raw){const p=[Number(raw[2]),Number(raw[1])];if(!point(p))throw fail('Use South African latitude, longitude coordinates.');return p;}
  const query=address.toLowerCase().replace(/\s+/g,' ').trim();const row=db.prepare('SELECT data,at FROM dispatch_run_geocodes WHERE query=?').get(query);if(row&&Date.now()-row.at<30*DAY*1000)return JSON.parse(row.data);
  await sleep(Math.max(0,1100-(Date.now()-lastLookup)));lastLookup=Date.now();
  const url=new URL(process.env.DISPATCH_RUN_GEOCODER_URL||'https://photon.komoot.io/api/');url.search=new URLSearchParams({q:address+', South Africa',limit:'5',lang:'en',bbox:'16,-35,33,-22'}).toString();
  const result=await json(url.href),features=(result.features||[]).filter(f=>f.properties?.countrycode?.toLowerCase()==='za'&&point(f.geometry?.coordinates));
  const numbers=(address.match(/\b\d+[a-z]?\b/gi)||[]).map(n=>n.toLowerCase());
  const words=(address.split(',')[0].toLowerCase().match(/[\p{L}]+/gu)||[]).filter(w=>!['the','depot','depo','south','africa'].includes(w));
  // A town-centre result is not an acceptable substitute for a numbered
  // address or a named depot. Require a matching house number or place name.
  const exact=numbers.length?features.filter(f=>numbers.includes(String(f.properties.housenumber||'').toLowerCase())):features.filter(f=>words.length&&words.every(w=>String(f.properties.name||'').toLowerCase().includes(w)));
  const needsPin=async(message)=>{let choices=features;if(!exact.length){const street=address.replace(/\b(?:unit|flat|suite)\s+\w+\s*,?/gi,'').replace(/\b\d+[a-z]?\b/gi,'').replace(/\bKZN\b/gi,'KwaZulu-Natal').replace(/\s+/g,' ').replace(/^\s*,|,\s*$/g,'').trim();if(street&&street!==address){await sleep(Math.max(0,1100-(Date.now()-lastLookup)));lastLookup=Date.now();url.searchParams.set('q',street+', South Africa');try{const nearby=await json(url.href);choices=[...(nearby.features||[]),...choices];}catch(e){if(e.status!==503)throw e;}}}const candidates=choices.filter(f=>f.properties?.countrycode?.toLowerCase()==='za'&&point(f.geometry?.coordinates)).slice(0,5).map(f=>({point:f.geometry.coordinates,label:[f.properties.name,f.properties.street,f.properties.city||f.properties.town,f.properties.state].filter(Boolean).join(', ')}));throw Object.assign(fail(message,422),{candidates,locationAddress:address});};
  if(!exact.length)await needsPin('Check the map pin for "'+address+'". The house number or named place is not mapped.');
  const p=exact[0].geometry.coordinates;
  if(exact.slice(1).some(f=>Math.hypot(f.geometry.coordinates[0]-p[0],f.geometry.coordinates[1]-p[1])>.02))await needsPin('More than one location matches "'+address+'". Confirm its map pin.');
  db.prepare('INSERT OR REPLACE INTO dispatch_run_geocodes VALUES(?,?,?)').run(query,JSON.stringify(p),Date.now());return p;
 }
 async function plan(input){if(!input||!Array.isArray(input.items)||input.items.length>24)throw fail('Select between one and twenty-four orders per run.');if(working)throw fail('Another route is being calculated. Try again shortly.',429);working=true;try{
  const originals=input.items.map(i=>get(String(i.id||'').replace(/:[12]$/,''))).filter(Boolean).map(o=>structuredClone(o));const unique=[...new Map(originals.map(o=>[o.externalId,o])).values()];const p=build(input,unique),zones=areas(input.areas??savedAreas());
  const locations=[{id:'start',label:'Start',address:p.start},...p.stops,{id:'finish',label:'Finish',address:p.finish}];
  const issues=[],checked=new Map();for(const loc of locations){if(!checked.has(loc.address)){try{checked.set(loc.address,await locate(loc.address));}catch(e){if(!e.locationAddress)throw e;checked.set(loc.address,e);}}let found=checked.get(loc.address);if(found instanceof Error&&p.automatic){let candidate=found.candidates?.[0]?.point;if(!candidate&&loc.fallback){try{candidate=await locate(loc.fallback);}catch(e){if(!e.locationAddress)throw e;candidate=e.candidates?.[0]?.point;}}if(candidate){found=candidate;loc.approximate=true;p.warnings.push(loc.kind+' · '+loc.label+': approximate street/town position. Use the saved address for the final entrance: '+loc.address);}}if(found instanceof Error){issues.push({id:loc.id,label:loc.label,kind:loc.kind||loc.label,address:loc.address,candidates:found.candidates});continue;}loc.point=found;const zone=zones.find(z=>inside(loc.point,polygon(z)));if(zone)throw fail(loc.label+' is inside '+zone.name+'. Agree another meeting point or explicitly edit the saved exclusion.',422);}
  if(issues.length)throw Object.assign(fail('Confirm '+issues.length+' stop location'+(issues.length===1?'':'s')+' below, then retry. Your selected bikes are retained.',422),{locationIssues:issues});
  const coords=locations.map(l=>l.point.join(',')).join(';');const m=await json('https://router.project-osrm.org/table/v1/driving/'+coords+'?annotations=distance,duration&skip_waypoints=true');const count=locations.length;
  if(m.code!=='Ok'||!['distances','durations'].every(k=>Array.isArray(m[k])&&m[k].length===count&&m[k].every(row=>row.length===count&&row.every(v=>Number.isFinite(v)&&v>=0))))throw fail('No complete road matrix was returned. No straight-line route was substituted.',503);
  if(p.automatic&&!p.initial.cars&&p.initial.bikes>7&&p.capacity===7){p.capacity=12;p.warnings.push('Starting load needs the hired trailer (up to 12 bikes).');}let seq;try{seq=sequence(p,m);}catch(e){if(!p.automatic||p.capacity!==7||e.status!==422)throw e;p.capacity=12;seq=sequence(p,m);p.warnings.push('Proposed with the hired trailer (up to 12 bike spaces). Check the load before confirming.');}const byId=new Map(locations.map(l=>[l.id,l]));const ordered=[locations[0],...seq.visits.map(v=>byId.get(v.id)),locations.at(-1)];
  // The public router accepts ten locations per request. Repeat each chunk's
  // boundary stop; never omit work or remove exclusions to fit that limit.
  let lastRoad=0;
  async function roadSection(part,depth=0){
   if(depth>8)throw fail('The road service could not split this long leg into workable sections.',503);
   await sleep(Math.max(0,1100-(Date.now()-lastRoad)));lastRoad=Date.now();
   try{const response=await json((process.env.DISPATCH_RUN_ROUTER_URL||'https://valhalla1.openstreetmap.de').replace(/\/$/,'')+'/route',{method:'POST',body:JSON.stringify({locations:part.map(l=>({lon:l.point[0],lat:l.point[1],type:'break'})),costing:'auto',exclude_polygons:zones.map(polygon),shape_format:'geojson',units:'kilometers',language:'en-US'})});
    const t=response.trip;if(t?.status!==0||t.legs?.length!==part.length-1||!Number.isFinite(t.summary?.length)||t.summary.length<0||!Number.isFinite(t.summary?.time)||t.summary.time<0)throw fail('The exclusion-aware road route could not be calculated.',503);return t;
   }catch(e){if(!e.splitRoad)throw e;
    let middle,single=part.length===2;
    if(single){const coords=part.map(p=>p.point.join(',')).join(';'),baseline=await json('https://router.project-osrm.org/route/v1/driving/'+coords+'?overview=full&geometries=geojson&steps=false'),shape=baseline.routes?.[0]?.geometry?.coordinates;if(baseline.code!=='Ok'||!Array.isArray(shape)||shape.length<3||!shape.every(point))throw fail('A long road leg could not be divided safely.',503);
     const lengths=shape.slice(1).map((p,i)=>Math.hypot((p[0]-shape[i][0])*Math.cos(p[1]*Math.PI/180),p[1]-shape[i][1]));let distance=lengths.reduce((a,b)=>a+b,0),travel=0,best=Infinity;for(let i=1;i<shape.length-1;i++){travel+=lengths[i-1];if(zones.some(z=>inside(shape[i],polygon(z))))continue;const gap=Math.abs(travel-distance/2);if(gap<best){middle={point:shape[i]};best=gap;}}if(!middle||part.some(p=>Math.hypot(p.point[0]-middle.point[0],p.point[1]-middle.point[1])<.001))throw fail('No safe intermediate road point was found for this long leg.',503);
    }
    const at=Math.floor(part.length/2),left=await roadSection(single?[part[0],middle]:part.slice(0,at+1),depth+1),right=await roadSection(single?[middle,part[1]]:part.slice(at),depth+1),summary={length:left.summary.length+right.summary.length,time:left.summary.time+right.summary.time};
    if(!single)return {legs:[...left.legs,...right.legs],summary};
    const legs=[...left.legs,...right.legs],shapes=legs.map(l=>decodeShape(l.shape));if(shapes.some((shape,i)=>!Array.isArray(shape)||!shape.length||shape.length<2&&legs[i].summary.time!==0||!shape.every(point)))throw fail('A long road section returned incomplete route geometry.',503);return {summary,legs:[{summary,shape:{coordinates:shapes.flat()},maneuvers:legs.flatMap(l=>l.maneuvers||[])}]};
   }
  }
  const trip={legs:[],summary:{length:0,time:0}};
  for(let start=0;start<ordered.length-1;start+=9){const t=await roadSection(ordered.slice(start,start+10));trip.legs.push(...t.legs);trip.summary.length+=t.summary.length;trip.summary.time+=t.summary.time;}

  let state={time:p.departure,drive:0,continuous:0,bikes:p.initial.bikes,cars:p.initial.cars};const visits=[],geometry=[],directions=[];
  for(let i=0;i<trip.legs.length;i++){
   const leg=trip.legs[i],shape=decodeShape(leg.shape);if(shape?.length===1&&leg.summary?.time===0)shape.push([...shape[0]]);if(!Array.isArray(shape)||shape.length<2||shape.length+geometry.length>120000||!shape.every(point)||!Number.isFinite(leg.summary?.time)||leg.summary.time<0)throw fail('The road service returned incomplete route geometry.',503);
   const blocked=zones.find(z=>crosses(shape,polygon(z)));if(blocked)throw fail('The returned road route crosses '+blocked.name+'. It has been blocked; no unrestricted fallback was used.',422);
   geometry.push(...shape);const stop=ordered[i+1];
   if(i<seq.visits.length){const moved=visit(state,stop,leg.summary.time,p);if(!moved)throw fail('The road detour makes a booked time or load limit impossible. Adjust this run; dates were not changed.',422);state=moved;visits.push({...stop,arrival:new Date(p.midnight+state.arrival*1000).toISOString(),bikes:state.bikes,cars:state.cars});}
   else state=advance(state,leg.summary.time);
   directions.push((leg.maneuvers||[]).map(m=>({instruction:String(m.instruction||''),km:Number(m.length)||0})));
  }
  if(unique.some(o=>get(o.externalId)?.version!==o.version))throw fail('An order changed while routing. Refresh and recalculate.',409);
  const dateConflicts=[];if(p.routeOnly)for(const stop of visits){const [lo,hi]=windowFor(stop.eta,{...p,routeOnly:false}),at=(Date.parse(stop.arrival)-p.midnight)/1000;if(at<lo||at>hi)dateConflicts.push(stop.kind+' · '+stop.label+': proposed '+new Date(Date.parse(stop.arrival)+2*3600000).toISOString().slice(0,16).replace('T',' ')+' differs from booked '+stop.eta.date+(stop.eta.time?' '+stop.eta.time:'')+'. Confirm the change before travelling.');}
  const id=crypto.randomUUID(),result={id,createdAt:now(),departure:new Date(p.midnight+p.departure*1000).toISOString(),finishAt:new Date(p.midnight+state.time*1000).toISOString(),start:locations[0],finish:locations.at(-1),stops:visits,geometry,directions,zones,capacity:p.capacity,initial:p.initial,finishLoad:{bikes:state.bikes,cars:state.cars},retained:p.retained,km:trip.summary.length,driveHours:trip.summary.time/3600,warnings:[...p.warnings,'Arrival estimates include service stops and driving breaks; live traffic is not included.','Route uses your saved exclusions, not a live crime-risk feed.'],source:unique.map(o=>({ref:o.externalId,version:o.version})),attribution:'© OpenStreetMap contributors · Photon · Valhalla',dateConflicts,datePolicy:p.routeOnly?'route':'strict',ordering:'Bounded stop-sequence search using road times; final route checked against exclusion areas.'};
  db.prepare('INSERT INTO dispatch_selected_plans VALUES(?,?,?)').run(id,JSON.stringify(result),now());return result;
 }finally{working=false;}}
 function install(app,auth){const route=(method,url,handler)=>app[method](url,auth,async(req,res)=>{res.set?.('Cache-Control','no-store');try{res.json(await handler(req));}catch(e){res.status(e.status||500).json({error:e.message,...(e.locationIssues?{locationIssues:e.locationIssues}:{})});}});
  app.get('/dispatch-selected-ui.js',(req,res)=>res.sendFile(path.join(__dirname,'dispatch-selected-ui.js')));
  route('get','/dispatch/selected-runs',()=>({areas:savedAreas(),plans:db.prepare('SELECT id,data,created_at FROM dispatch_selected_plans ORDER BY created_at DESC LIMIT 5').all().map(r=>{const p=JSON.parse(r.data);return {id:r.id,createdAt:r.created_at,km:p.km,stops:p.stops.length};})}));
  route('get','/dispatch/selected-runs/:id',req=>{const row=db.prepare('SELECT data FROM dispatch_selected_plans WHERE id=?').get(req.params.id);if(!row)throw fail('Run not found.',404);const p=JSON.parse(row.data);return {...p,stale:p.source.some(o=>get(o.ref)?.version!==o.version)||JSON.stringify(areas(savedAreas()))!==JSON.stringify(p.zones)};});
  route('post','/dispatch/selected-runs',req=>plan(req.body));
  route('post','/dispatch/run-location',req=>{const address=clean(req.body?.address),p=[Number(req.body?.lon),Number(req.body?.lat)];if(!address||address.length>500||!point(p))throw fail('Enter a valid South African map pin for this address.');db.prepare('INSERT OR REPLACE INTO dispatch_run_geocodes VALUES(?,?,?)').run(address.toLowerCase().replace(/\s+/g,' '),JSON.stringify(p),Date.now());return {point:p};});
  route('post','/dispatch/run-areas',req=>{const zones=areas(req.body.areas);db.prepare('INSERT OR REPLACE INTO dispatch_run_areas VALUES(1,?)').run(JSON.stringify(zones));return {areas:zones};});
 }
 return {install,plan,locate};
}
module.exports={createSelectedRuns,build,sequence,polygon,inside,crosses,areas,decodeShape,DEFAULT_AREAS};
