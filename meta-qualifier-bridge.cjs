"use strict";
const fs=require("node:fs");
const {createHash,timingSafeEqual}=require("node:crypto");
const cutoff=Date.parse("2026-12-02T04:20:00Z")/1000;
const replayStart=Date.parse("2026-12-01T00:00:00+02:00")/1000;
const target="27676260225";
const folder="/app/.wwebjs_auth/meta-qualifier";
const templateText="Howsit, thanks for reaching out to Bike Transport South Africa 🇿🇦\n\nIf you would like a quotation for motorcycle transport, please provide:\n\n• Collection location\n• Delivery location\n• Motorcycle make and model\n\nRegard, Duane.";
const wid=x=>x?._serialized||x?.$1||(typeof x==="string"?x:x?.user&&x?.server?`${x.user}@${x.server}`:"");

function isMetaAd(data) {
 if(!data || typeof data!=="object")return false;
 const queue=[data],seen=new Set();let inspected=0;
 while(queue.length && inspected<150){
  const x=queue.shift();
  if(!x || typeof x!=="object" || seen.has(x))continue;
  seen.add(x);inspected++;
  if(Boolean(x.ctwaClid || x.ctwa_clid || x.ctwaClickId) || /^ctwa_ad$/i.test(String(x.entryPointConversionSource||"")) || /^fb_ads$/i.test(String(x.conversionSource||x.entryPointConversionExternalSource||"")) ||
    (/^ad$/i.test(String(x.sourceType||x.source_type||"")) && Boolean(x.sourceId||x.source_id)))return true;
  for(const [key,value] of Object.entries(x)){
   if(value && typeof value==="object" && /(?:context|message|ad|ctwa|referr|external|quoted|invite)/i.test(key))queue.push(value);
   else if(typeof value==="string" && /^(?:ctwa_ad|fb_ads)$/i.test(value) && /(?:source|conversion|entry|type)/i.test(key))return true;
  }
 }
 return false;
}
const direct=s=>/^\d+@(?:lid|c\.us)$/.test(s);
const masks=s=>createHash("sha256").update(s).digest("hex").slice(0,16);
function phone(s){return String(s||"").replace(/@.*$/,"").replace(/\D/g,"");}
function redacted(s){return String(s||"").replace(/https?:\/\/\S+/gi,"[link]").replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,"[email]").replace(/(?:\+?\d[().\s-]?){8,}\d/g,"[number]").slice(0,800);}

async function replayChat(messages,request) {
 const turns=[];let asked=[],known=[],trace=[],baselineOpen=false,ended=false,error=false;
 for(const [i,m] of messages.entries()){
   if(m.me){
     if(baselineOpen && trace.length)trace[trace.length-1].actualNext=redacted(m.body);
     baselineOpen=false;
     continue;
   }
   if(ended || !m.body || m.type!=="chat" || turns.length>=6)continue;
   turns.push(redacted(m.body));
   try {
     const out=await request({turns,asked,known});
     const repeated=(out.asked||[]).some(f=>asked.includes(f)||known.includes(f)||out.facts?.[f]);
     trace.push({turn:i,customer:turns.at(-1),proposal:out,repeat:repeated});
     baselineOpen=true;
     if(repeated || out.action==="handoff"){ended=true;continue;}
     asked=[...new Set([...asked,...(out.asked||[])])];
     known=Object.keys(out.facts||{});
   } catch {error=true; break;}
 }
 return {trace,error};
}

function installMetaTemplate({client,env=process.env}) {
 const status={mode:"live_template",accountVerified:false,sent:0,deduplicated:0,failed:0,ambiguous:0,circuitBlocked:0};
 const dataFolder=env.META_QUALIFIER_DATA_DIR||folder;
 const stateFile=`${dataFolder}/template-live.json`;
 fs.mkdirSync(dataFolder,{recursive:true,mode:0o700});
 const records=new Map();
 try {
  const saved=JSON.parse(fs.readFileSync(stateFile,"utf8"));
  for(const [key,value] of saved.records||[])if(Date.now()-Number(value.at)<30*86400000)records.set(key,value);
  Object.assign(status,saved.stats||{});status.mode="live_template";status.accountVerified=false;
 } catch {}
 let linked=false;
 const attempts=[];
 const persist=()=>{
  const fresh=Date.now()-30*86400000;
  for(const [key,value] of records)if(Number(value.at)<fresh)records.delete(key);
  fs.writeFileSync(`${stateFile}.tmp`,JSON.stringify({stats:status,records:[...records].slice(-500)}),{mode:0o600});
  fs.renameSync(`${stateFile}.tmp`,stateFile);
 };
 async function verifyAccount(){
  const account=wid(client.info?.wid)||client.info?.wid?.user||"";
  if(phone(account)===target)return true;
  if(!client.pupPage || !account.endsWith("@lid") || !client.getContactLidAndPhone)return false;
  try {
   const mappings=await client.getContactLidAndPhone([account]);
   return Array.isArray(mappings)&&mappings.some(m=>wid(m.lid)===account&&phone(wid(m.pn)||m.pn)===target);
  } catch {return false;}
 }
 async function ready(){linked=await verifyAccount();status.accountVerified=linked;}
 async function incoming(m){
  const id=wid(m.from);const ts=Number(m.timestamp);
  if(!linked||m.fromMe||!direct(id)||!Number.isFinite(ts)||ts<cutoff||ts<Date.now()/1000-300||!isMetaAd(m._data))return;
  const key=masks(id);const msgId=wid(m.id)||m.id?.id;
  if(!msgId)return;
  const prior=records.get(key);
  if(prior && Date.now()-Number(prior.at)<(prior.state==="sent"?30*86400000:24*3600000)){status.deduplicated++;persist();return;}
  if(prior)records.delete(key);
  const now=Date.now();while(attempts.length&&attempts[0]<now-600000)attempts.shift();
  if(attempts.length>=20){records.set(key,{at:now,state:"circuit_blocked",messageId:msgId});status.circuitBlocked++;persist();return;}
  // Persist the attempt before the external side effect. An ambiguous outcome is never retried automatically.
  records.set(key,{at:now,state:"attempted",messageId:msgId});attempts.push(now);persist();
  console.log("Meta qualifier enquiry detected",{chat:key,messageId:masks(msgId)});
  try {
   const sent=typeof m.reply==="function"
     ? await m.reply(templateText,undefined,{waitUntilMsgSent:true})
     : await client.sendMessage(id,templateText,{waitUntilMsgSent:true});
   let sentId=wid(sent?.id)||sent?.id?.id||sent?.messageId||wid(sent?.message?.id);
   if(!sentId){
    await new Promise(resolve=>setTimeout(resolve,750));
    try{
     const chat=typeof m.getChat==="function"?await m.getChat():typeof client.getChatById==="function"?await client.getChatById(id):null;
     const recent=chat?await chat.fetchMessages({limit:30}):[];
     const matches=(Array.isArray(recent)?recent:[]).filter(item=>item.fromMe&&String(item.body||item._data?.body||"").trim()===templateText&&Number(item.timestamp)>=Math.floor(now/1000)-5);
     if(matches.length===1)sentId=wid(matches[0].id)||matches[0].id?.id;
    }catch{}
   }
   const state=sentId?"sent":"ambiguous";records.set(key,{at:now,state,messageId:msgId,sentId:sentId||null});
   if(sentId)status.sent++;else status.ambiguous++;
   console.log("Meta qualifier send result",{chat:key,state});
  } catch(error){records.set(key,{at:now,state:"failed",messageId:msgId,error:String(error?.message||error).slice(0,120)});status.failed++;console.error("Meta qualifier send failed",String(error?.message||error).slice(0,120));}
  persist();
 }
 client.on("ready",()=>void ready().catch(()=>{}));
 client.on("disconnected",()=>{linked=false;status.accountVerified=false;});
 client.on("message",m=>{void incoming(m).catch(()=>{status.failed++;try{persist();}catch{}});});
 setTimeout(()=>void ready().catch(()=>{}),30000).unref();
 return ()=>status;
}

function installMetaQualifier({app,client,env=process.env,fetchFn=fetch}) {
 if(env.META_QUALIFIER_MODE==="live_template")return installMetaTemplate({client,env});
 const status={mode:"shadow",accountVerified:false,modelProbe:"waiting",attribution:"verified_ad_only",replay:{state:"waiting",chats:0,drafts:0,repeatViolations:0,errors:0},shadow:{admitted:0,drafts:0,handoffs:0,ownerStops:0,errors:0}};
 if(env.META_QUALIFIER_MODE!=="shadow" || !env.META_QUALIFIER_TOKEN || !env.META_QUALIFIER_URL) return ()=>({mode:"off"});
 const states=new Map(),timers=new Map();let running=false,linked=false,modelChecking=false,probeAttempts=0;
 fs.mkdirSync(folder,{recursive:true,mode:0o700});
 const read=(name,fallback)=>{try{return JSON.parse(fs.readFileSync(`${folder}/${name}.json`,"utf8"));}catch{return fallback;}};
 const save=(name,data)=>{fs.writeFileSync(`${folder}/${name}.tmp`,JSON.stringify(data),{mode:0o600});fs.renameSync(`${folder}/${name}.tmp`,`${folder}/${name}.json`);};
 const replay=read("replay-ad-v3",null);if(replay?.stats)status.replay=replay.stats;
 const prior=read("shadow",null);if(prior?.stats)status.shadow=prior.stats;
 let results=(prior?.results||[]).filter(x=>Date.now()-x.at<7*86400000);
 for (const [key,state] of prior?.states||[]) if(Date.now()-state.at<7*86400000)states.set(key,state);
 const persist=()=>{const fresh=Date.now()-7*86400000;results=results.filter(x=>x.at>=fresh).slice(-100);
  for(const [key,state] of states)if(state.at<fresh)states.delete(key);
  save("shadow",{stats:status.shadow,results,states:[...states].slice(-200)});};
 app.get("/meta-qualifier/review",(req,res)=>{
   const got=Buffer.from(req.get("authorization")||"");const expected=Buffer.from(`Bearer ${env.META_QUALIFIER_TOKEN}`);
   if(got.length!==expected.length||!timingSafeEqual(got,expected))return res.sendStatus(401);
   res.set("Cache-Control","no-store").json({status,replay:read("replay-ad-v3",null),shadow:results});
 });
 async function request(payload){
   const r=await fetchFn(env.META_QUALIFIER_URL,{method:"POST",headers:{authorization:`Bearer ${env.META_QUALIFIER_TOKEN}`,"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(45000)});
   if(!r.ok) {
     const body=await r.json().catch(()=>null);
     throw Error(String(body?.error||"").match(/^model_[a-z0-9_]+$/)?.[0]||`qualifier_http_${r.status}`);
   }
   const out=await r.json();
   if(!["draft","handoff"].includes(out?.action))throw Error("bad_qualifier_result");
   return out;
 }
 async function verifyAccount(){
   const account=wid(client.info?.wid)||client.info?.wid?.user||"";
   if(phone(account)===target)return true;
   if(!client.pupPage || !account.endsWith("@lid") || !client.getContactLidAndPhone)return false;
   try {
      const mappings=await client.getContactLidAndPhone([account]);
      return Array.isArray(mappings)&&mappings.some(m=>wid(m.lid)===account&&phone(wid(m.pn)||m.pn)===target);
   } catch {return false;}
 }
 async function retrospective(){
  if(running||status.replay.state==="complete"||!linked||!client.pupPage?.evaluate) return;
  running=true;status.replay.state="reading";
  try {
   const candidates=await client.pupPage.evaluate(async ({start,end})=>{
     const store=window.require("WAWebCollections").Chat;
     const wid=x=>x?._serialized||x?.$1||(typeof x==="string"?x:`${x?.user}@${x?.server}`);
     const projected=(m)=>{let d={};try{d=m.serialize?.()||{};}catch{}
       const ad=[m,d,m.contextInfo,d.contextInfo,m.extendedTextMessage?.contextInfo,d.extendedTextMessage?.contextInfo,m.externalAdReply,d.externalAdReply,d.contextInfo?.externalAdReply,m.ctwaContext,d.ctwaContext,m.adReplyInfo,d.adReplyInfo,m.referral,d.referral,m.adContext,d.adContext,m.quotedAd,d.quotedAd];
       return {t:Number(m.t||d.t),me:m.id?.fromMe===true,type:m.type||d.type,body:String(m.body||d.body||"").slice(0,800),id:m.id?._serialized||m.id?.$1||m.id?.id,
       ad:ad.some(x=>x&&(Boolean(x.ctwaClid||x.ctwa_clid||x.ctwaClickId)||/^ctwa_ad$/i.test(String(x.entryPointConversionSource||""))||/^fb_ads$/i.test(String(x.conversionSource||x.entryPointConversionExternalSource||""))||(/^ad$/i.test(String(x.sourceType||x.source_type||""))&&Boolean(x.sourceId||x.source_id))))};};
     const chats=store.getModelsArray().filter(c=>Number(c.t)>=start&&/^\d+@(?:lid|c\.us)$/.test(wid(c.id))).sort((a,b)=>b.t-a.t);
     let errors=0;const found=[];
     for(const c of chats.slice(0,140)){
       try{
        let msgs=c.msgs?.getModelsArray()||[];
        if(!msgs.some(m=>m.t<start))for(let j=0;j<2;j++){
          const load=window.require("WAWebChatLoadMessages").loadEarlierMsgs;
          const older=await Promise.race([load({chat:c}),new Promise(resolve=>setTimeout(()=>resolve(null),900))]);if(!older?.length)break;
          msgs=[...new Set([...older,...msgs,...c.msgs.getModelsArray()])];
          if(msgs.some(m=>m.t<start))break;
        }
        const windowed=msgs.map(projected).filter(m=>m.t>=start&&m.t<end&&m.type==="chat").sort((a,b)=>a.t-b.t);
        const first=windowed.findIndex(m=>!m.me&&m.ad);
        if(first>=0)found.push({id:wid(c.id),messages:windowed.slice(first,first+25)});
       }catch{errors++;}
     }
     return {found,scanned:Math.min(chats.length,140),omitted:Math.max(0,chats.length-140),errors};
   },{start:replayStart,end:cutoff});
   const stats={state:"complete",scanned:candidates.scanned,omitted:candidates.omitted,chats:0,drafts:0,handoffs:0,repeatViolations:0,errors:candidates.errors,attributed:candidates.found.length};
   const detail=[];
   for(const chat of [...candidates.found].sort((a,b)=>a.messages[0].t-b.messages[0].t).slice(0,13)){
     const run=await replayChat(chat.messages,request);
     detail.push({chat:masks(chat.id),...run});stats.chats++;
     if(run.error)stats.errors++;
     for(const t of run.trace){if(t.repeat)stats.repeatViolations++;if(t.proposal.action==="draft")stats.drafts++;else stats.handoffs++;}
   }
   save("replay-ad-v3",{stats,detail});status.replay=stats;console.log("Meta qualifier replay",JSON.stringify(stats));
  } catch(error) { status.replay.state="failed";console.warn("Meta qualifier replay failed",String(error?.message).slice(0,100)); }
  finally {running=false;}
 }
 async function ready(){
   linked=await verifyAccount();status.accountVerified=linked;
   if(linked && !modelChecking && probeAttempts<3 && status.modelProbe!=="pass"){
     modelChecking=true;probeAttempts++;
     try {
       const canary=await request({turns:["Kawasaki Z1400 from Joburg to Cape Town"]});
       status.modelProbe=canary.action==="draft"&&canary.asked?.length===1&&canary.asked[0]==="timing"?"pass":"unexpected_draft";
     } catch(error){status.modelProbe=String(error.message).match(/^(?:qualifier_http_\d+|model_[a-z0-9_]+)$/)?.[0]||"failed";}
     finally {modelChecking=false;}
   }
   if(linked && status.modelProbe==="pass")retrospective().catch(()=>{});

 }
 client.on("ready",()=>void ready().catch(()=>{}));
 client.on("disconnected",()=>{linked=false;status.accountVerified=false;});
 setTimeout(()=>void ready().catch(()=>{}),30000).unref();
 const probeTimer=setInterval(()=>{if((status.modelProbe==="pass"||probeAttempts>=3)&&linked){clearInterval(probeTimer);return;}void ready().catch(()=>{});},60000);probeTimer.unref();
 function ownerMessage(m){
   if(!linked || !m.fromMe)return;
   const id=wid(m.to)||wid(m.id?.remote);const s=states.get(masks(id));
   if(!s||s.stopped)return;
   s.stopped=true;s.revision++;status.shadow.ownerStops++;clearTimeout(timers.get(masks(id)));timers.delete(masks(id));persist();
 }
 function incomingMessage(m){
   const id=wid(m.from);const ts=Number(m.timestamp);
   if(!linked||m.fromMe||!direct(id)||!Number.isFinite(ts)||ts<cutoff||ts<Date.now()/1000-300)return;
   const key=masks(id);
   let s=states.get(key);
   if(!s){
     if(!isMetaAd(m._data)||states.size>=200)return;
     s={turns:[],asked:[],known:[],seen:[],revision:0,stopped:false,at:Date.now()};
     states.set(key,s);status.shadow.admitted++;
   }
   if(s.stopped)return;
   const msgId=wid(m.id)||m.id?.id;
   if(!msgId||s.seen.includes(msgId))return;
   s.seen.push(msgId);s.revision++;s.at=Date.now();
   if(m.hasMedia||m.type!=="chat"||!m.body||s.turns.length>=12){
     s.stopped=true;status.shadow.handoffs++;results.push({at:Date.now(),chat:key,proposal:{action:"handoff",reason:"unsupported_message_or_turn_limit"}});persist();return;
   }
   s.turns.push(redacted(m.body));persist();
   clearTimeout(timers.get(key));
   const revision=s.revision;
   timers.set(key,setTimeout(async()=>{
     timers.delete(key);
     if(s.stopped||revision!==s.revision||!linked)return;
     try{
       const proposal=await request({turns:s.turns,asked:s.asked,known:s.known});
       if(s.stopped||revision!==s.revision||!linked)return;
       s.known=Object.keys(proposal.facts||{});
       if(proposal.action==="draft"){status.shadow.drafts++;s.asked=[...new Set([...s.asked,...(proposal.asked||[])])];}
       else {status.shadow.handoffs++;s.stopped=true;}
       results.push({at:Date.now(),chat:key,proposal});persist();
     }catch{status.shadow.errors++;try{persist();}catch{}}
   },2500));
 }
 for(const [event,handler] of [["message",incomingMessage],["message_create",ownerMessage]]) {
  client.on(event,m=>{try{handler(m);}catch{status.shadow.errors++;}});
 }
 return ()=>status;
}
module.exports={isMetaAd,replayChat,installMetaQualifier,templateText};
