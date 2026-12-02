const express=require('express');
const fs=require('fs');
const path=require('path');
const {DatabaseSync}=require('node:sqlite');
const {installSalesReasoner}=require('./sales-reasoner');
const dispatchDomain=require('./dispatch-domain');
const {createIntakeBridge}=require('./dispatch-intake');

const app=express();
app.use(express.json({limit:'20mb'}));
const PORT=Number(process.env.PORT||4000);
const DB_DIR=process.env.DATA_DIR||'/app/data';
const DB_PATH=path.join(DB_DIR,'order-intake.sqlite');
const OPENAI_API_KEY=process.env.OPENAI_API_KEY||'';
const OPENAI_MODEL=process.env.OPENAI_MODEL||'gpt-4o-mini';
const ORDERS_GROUP_ID=process.env.ORDERS_GROUP_ID||'';
const WHATSAPP_SEND_URL=process.env.WHATSAPP_SEND_URL||'https://agent2whatsapp-production.up.railway.app/send';
const COMMIT_WEBHOOK_URL=process.env.COMMIT_WEBHOOK_URL||'';
const HISTORY_WEBHOOK_URL=process.env.HISTORY_WEBHOOK_URL||'';

const salesReasonerStatus=installSalesReasoner(app,{apiKey:OPENAI_API_KEY,model:OPENAI_MODEL});
// Separate, read-only qualification lane; cannot send WhatsApp or edit orders.
const {qualify:qualifyMeta}=require("./meta-qualifier.cjs");
const {timingSafeEqual:qualifierEqual}=require("node:crypto");
let qualifierWindow=0, qualifierCalls=0;
app.post("/meta-qualifier/analyse",async(req,res)=>{
  const token=process.env.META_QUALIFIER_TOKEN||"";
  const expected=Buffer.from(`Bearer ${token}`),got=Buffer.from(req.get("authorization")||"");
  if(token.length<48||got.length!==expected.length||!qualifierEqual(got,expected))return res.sendStatus(401);
  if(Date.now()-qualifierWindow>=60000){qualifierWindow=Date.now();qualifierCalls=0;}
  if(++qualifierCalls>100)return res.sendStatus(429);
  try {
    const result=await qualifyMeta(req.body,{apiKey:OPENAI_API_KEY,model:OPENAI_MODEL});
    res.set("Cache-Control","no-store").json(result);
  } catch(e) {res.status(503).json({error:String(e.message).match(/^model_[a-z0-9_]+$/)?.[0]||"qualification_unavailable"});}
});


fs.mkdirSync(DB_DIR,{recursive:true});
const db=new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS drafts(
 author TEXT PRIMARY KEY,
 data TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'collecting',
 updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS commits(
 message_id TEXT PRIMARY KEY,
 entry_id TEXT NOT NULL,
 committed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS manual_sequence(
 id INTEGER PRIMARY KEY CHECK(id=1),
 next_id INTEGER NOT NULL
);
INSERT OR IGNORE INTO manual_sequence(id,next_id) VALUES(1,1);
`);

function now(){return new Date().toISOString();}
function getDraft(author){
 const r=db.prepare('SELECT * FROM drafts WHERE author=?').get(author);
 return r?{...r,data:JSON.parse(r.data)}:null;
}
function saveDraft(author,data,state='collecting'){
 db.prepare(`INSERT INTO drafts(author,data,state,updated_at) VALUES(?,?,?,?)
 ON CONFLICT(author) DO UPDATE SET data=excluded.data,state=excluded.state,updated_at=excluded.updated_at`)
 .run(author,JSON.stringify(data),state,now());
}
const dispatchBridge=createIntakeBridge({app,db,getDraft,saveDraft,send});
function clearDraft(author){db.prepare('DELETE FROM drafts WHERE author=?').run(author);db.prepare("UPDATE dispatch_links SET state='closed' WHERE author=? AND state='draft'").run(author);}
function allocateSlaRef(){
 db.exec('BEGIN IMMEDIATE');
 try{
  const r=db.prepare('SELECT next_id FROM manual_sequence WHERE id=1').get();
  db.prepare('UPDATE manual_sequence SET next_id=? WHERE id=1').run(r.next_id+1);
  db.exec('COMMIT');
  return 'M-'+String(r.next_id).padStart(4,'0');
 }catch(e){db.exec('ROLLBACK');throw e;}
}
function missing(d){
 const req=[
  ['rate','rate'],['fullName','customer name'],['make','bike make'],['model','bike model'],
  ['collectionContact','collection contact'],['collectionAddress1','collection address'],
  ['deliveryContact','delivery contact'],['deliveryAddress1','delivery address']
 ];
 return req.filter(([k])=>!String(d[k]||'').trim()).map(([,label])=>label);
}
function money(v){
 const n=Number(String(v??'').replace(/[^0-9.]/g,''));
 return Number.isFinite(n)&&n>0?n:null;
}
function cleanPhone(v){return String(v||'').replace(/[^0-9+]/g,'');}
function norm(v){return String(v||'').toLowerCase().replace(/[^a-z0-9+]+/g,' ').replace(/\s+/g,' ').trim();}
function words(v){return new Set(norm(v).split(' ').filter(x=>x.length>=3));}
async function send(text){
 const r=await fetch(WHATSAPP_SEND_URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chatId:ORDERS_GROUP_ID,text})});
 if(!r.ok)throw new Error('WhatsApp send failed '+r.status+': '+await r.text());
 return r.json();
}
function routeFromAddresses(d){
 const from=d.collectionCity||d.collectionState||'';
 const to=d.deliveryCity||d.deliveryState||'';
 return from&&to?`${from} to ${to}`:(d.route||'');
}
function summary(d){
 return [
  '*Manual order draft*',
  '',
  d.slaRef?`SLA Ref: ${d.slaRef}`:null,
  `Route: ${d.route||routeFromAddresses(d)||'—'}`,
  `Rate: ${d.rate?'R'+Number(d.rate).toLocaleString('en-ZA'):'—'}`,
  `Customer: ${d.fullName||'—'}`,
  `Bike: ${[d.make,d.model].filter(Boolean).join(' ')||'—'}`,
  d.retailValue?`Retail value: R${Number(d.retailValue).toLocaleString('en-ZA')}`:null,
  '',
  '*Collection*',
  `${d.collectionContact||'—'} | ${d.collectionPhone||'—'}`,
  [d.collectionAddress1,d.collectionAddress2,d.collectionCity,d.collectionState,d.collectionPostal].filter(Boolean).join(', ')||'—',
  '',
  '*Delivery*',
  `${d.deliveryContact||'—'} | ${d.deliveryPhone||'—'}`,
  [d.deliveryAddress1,d.deliveryAddress2,d.deliveryCity,d.deliveryState,d.deliveryPostal].filter(Boolean).join(', ')||'—'
 ].filter(v=>v!==null).join('\n');
}
function responseText(p){
 if(p.output_text)return p.output_text;
 for(const i of p.output||[])for(const c of i.content||[])if(c.type==='output_text'&&c.text)return c.text;
 return '';
}
function rowToOrder(r){
 const v=i=>r[i]??'';
 return {
  entryId:v(0),status:v(1),rate:null,route:v(4),fullName:v(5),company:v(6),phone:cleanPhone(v(7)),email:v(8),
  customerAddress1:v(9),customerAddress2:v(10),customerCity:v(11),customerState:v(12),customerPostal:v(13),
  make:v(15),model:v(16),odometer:v(17),retailValue:money(v(18)),extras:v(19),
  collectionContact:v(20),collectionPhone:cleanPhone(v(21)),collectionAddress1:v(22),collectionAddress2:v(23),collectionCity:v(24),collectionState:v(25),collectionPostal:v(26),
  deliveryPhone:cleanPhone(v(28)),deliveryContact:v(29),deliveryAddress1:v(30),deliveryAddress2:v(31),deliveryCity:v(32),deliveryState:v(33),deliveryPostal:v(34),
  receivedAt:v(36),sourceId:v(37),quickbooksInvoiceId:v(38),slaRef:v(39)
 };
}
async function historyRows(){
 if(!HISTORY_WEBHOOK_URL)return [];
 const r=await fetch(HISTORY_WEBHOOK_URL,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
 if(!r.ok)throw new Error('History lookup '+r.status+': '+await r.text());
 let body=await r.json();
 if(typeof body==='string')body=JSON.parse(body);
 if(typeof body.body==='string'){try{body=JSON.parse(body.body);}catch{}}
 const vals=body.values||body.body?.values||[];
 return Array.isArray(vals)?vals.slice(1).map(rowToOrder).filter(x=>x.entryId||x.slaRef):[];
}
function scoreOrder(o,q){
 const nq=norm(q); if(!nq)return 0;
 let s=0;
 const exact=[o.slaRef,o.entryId,o.phone,o.collectionPhone,o.deliveryPhone].filter(Boolean);
 for(const x of exact)if(norm(x)&&nq.includes(norm(x)))s+=12;
 const strong=[o.fullName,o.company,o.collectionContact,o.deliveryContact].filter(Boolean);
 for(const x of strong)if(norm(x).length>=4&&nq.includes(norm(x)))s+=7;
 const medium=[o.route,o.make,o.model].filter(Boolean);
 for(const x of medium)if(norm(x).length>=3&&nq.includes(norm(x)))s+=4;
 const qw=words(q);
 for(const x of [o.fullName,o.company,o.collectionContact,o.deliveryContact,o.route,o.make,o.model]){
  for(const w of words(x))if(qw.has(w))s+=1;
 }
 if(o.rate&&nq.includes(String(o.rate)))s+=2;
 return s;
}
async function candidatesFor(text,quoted){
 const rows=await historyRows();
 const q=[quoted,text].filter(Boolean).join('\n');
 return rows.map(o=>({o,score:scoreOrder(o,q)})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,5).map(x=>({...x.o,_score:x.score}));
}
function swapOrder(o){
 return {...o,
  collectionContact:o.deliveryContact,collectionPhone:o.deliveryPhone,collectionAddress1:o.deliveryAddress1,collectionAddress2:o.deliveryAddress2,collectionCity:o.deliveryCity,collectionState:o.deliveryState,collectionPostal:o.deliveryPostal,
  deliveryContact:o.collectionContact,deliveryPhone:o.collectionPhone,deliveryAddress1:o.collectionAddress1,deliveryAddress2:o.collectionAddress2,deliveryCity:o.collectionCity,deliveryState:o.collectionState,deliveryPostal:o.collectionPostal,
  route:[o.deliveryCity||o.deliveryState,o.collectionCity||o.collectionState].filter(Boolean).join(' to ')
 };
}
async function interpret(text,current,quoted,candidates,media){
 if(!OPENAI_API_KEY)throw new Error('OPENAI_API_KEY missing');
 const schema={type:'object',additionalProperties:false,properties:{
  intent:{type:'string',enum:['new_order','update','confirm','cancel','unrelated']},
  historyIndex:{type:['integer','null']},reverseHistory:{type:'boolean'},needsClarification:{type:'boolean'},clarification:{type:'string'},
  fields:{type:'object',additionalProperties:false,properties:{
   rate:{type:['number','null']},route:{type:['string','null']},fullName:{type:['string','null']},company:{type:['string','null']},
   phone:{type:['string','null']},email:{type:['string','null']},customerAddress1:{type:['string','null']},customerAddress2:{type:['string','null']},customerCity:{type:['string','null']},customerState:{type:['string','null']},customerPostal:{type:['string','null']},
   make:{type:['string','null']},model:{type:['string','null']},odometer:{type:['string','null']},retailValue:{type:['number','null']},extras:{type:['string','null']},
   collectionContact:{type:['string','null']},collectionPhone:{type:['string','null']},collectionAddress1:{type:['string','null']},collectionAddress2:{type:['string','null']},collectionCity:{type:['string','null']},collectionState:{type:['string','null']},collectionPostal:{type:['string','null']},
   deliveryContact:{type:['string','null']},deliveryPhone:{type:['string','null']},deliveryAddress1:{type:['string','null']},deliveryAddress2:{type:['string','null']},deliveryCity:{type:['string','null']},deliveryState:{type:['string','null']},deliveryPostal:{type:['string','null']}
  },required:['rate','route','fullName','company','phone','email','customerAddress1','customerAddress2','customerCity','customerState','customerPostal','make','model','odometer','retailValue','extras','collectionContact','collectionPhone','collectionAddress1','collectionAddress2','collectionCity','collectionState','collectionPostal','deliveryContact','deliveryPhone','deliveryAddress1','deliveryAddress2','deliveryCity','deliveryState','deliveryPostal']}
 },required:['intent','historyIndex','reverseHistory','needsClarification','clarification','fields']};
 const system=`You are the BTSA manual-order controller. Understand informal WhatsApp messages and speech-to-text. Never invent facts.
A quoted/replied-to previous order is the strongest reference. Historical candidates are numbered from 0. Select historyIndex only when the user's reference clearly identifies that order/customer; otherwise set needsClarification=true.
"reverse", "return", "other way", or equivalent applied to a previous order means reverseHistory=true: use the old order as the base and swap collection and delivery completely.
"same customer/bike/order" means reuse historical details unless the user explicitly changes them.
If a complete draft exists, "add to SLA sheet", "save it", "process it", "add it", "correct", "confirm" or equivalent is intent=confirm.
Normal group chatter is unrelated. Never require the literal word confirm if the user's instruction clearly authorizes saving.
The collection/delivery data is authoritative. Do not preserve stale route wording from an older order when endpoints changed.`;
 const body={model:OPENAI_MODEL,input:[
  {role:'system',content:system},
  {role:'user',content:`Current draft:\n${JSON.stringify(current||{})}\n\nQuoted WhatsApp message:\n${quoted||'(none)'}\n\nHistorical candidates:\n${JSON.stringify(candidates)}\n\nNew message:\n${text}`}
 ],text:{format:{type:'json_schema',name:'manual_order_intake_v2',strict:true,schema}}};
 if(media?.data&&/^image\/(jpeg|png|webp)$/.test(media.mimetype||'')){if(media.data.length>12*1024*1024)throw Error('Image is too large to process safely');const original=body.input[1].content;body.input[1].content=[{type:'input_text',text:original+'\nRead the attached image for order contacts and addresses. Do not invent unreadable fields.'},{type:'input_image',image_url:'data:'+media.mimetype+';base64,'+media.data}];}
 const r=await fetch('https://api.openai.com/v1/responses',{method:'POST',headers:{authorization:`Bearer ${OPENAI_API_KEY}`,'content-type':'application/json'},body:JSON.stringify(body)});
 if(!r.ok)throw new Error('OpenAI '+r.status+': '+await r.text());
 return JSON.parse(responseText(await r.json()));
}
function mergeFields(base,fields){
 const out={...(base||{})};
 for(const [k,v] of Object.entries(fields||{})){
  if(v===null||v===undefined||String(v).trim()==='')continue;
  out[k]=['rate','retailValue'].includes(k)?money(v):(['phone','collectionPhone','deliveryPhone'].includes(k)?cleanPhone(v):String(v).trim());
 }
 return out;
}
async function commit(author,d,messageId){
 if(messageId&&db.prepare('SELECT 1 FROM commits WHERE message_id=?').get(messageId))return {deduplicated:true};
 if(d.commitAttempted)throw new Error('Previous save outcome needs reconciliation. The order is retained in the dashboard; do not resubmit the booking.');
 const bridged=await dispatchBridge.record(author,d,messageId);
 const slaRef=bridged?.externalId||d.slaRef||allocateSlaRef();
 saveDraft(author,{...d,slaRef,commitAttempted:true},'committing');
 const final={...d,slaRef,route:routeFromAddresses(d)||d.route};
 const payload={...final,source:'manual-whatsapp',sourceMessageId:messageId||'',receivedAt:now()};
 let r;try{r=bridged?.syncState==='synced'?{ok:true}:await fetch(COMMIT_WEBHOOK_URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
 if(!r.ok)throw new Error('Existing manual-order workflow returned '+r.status);
 if(bridged)await dispatchBridge.result(slaRef);
 }catch(error){if(bridged)await dispatchBridge.result(slaRef,error.message).catch(()=>{});throw error;}
 if(messageId)db.prepare('INSERT OR IGNORE INTO commits(message_id,entry_id,committed_at) VALUES(?,?,?)').run(messageId,slaRef,now());
 clearDraft(author);
 await send(`✅ *Manual order saved — ${slaRef}*\n${final.route} | ${final.make} ${final.model} | R${Number(final.rate).toLocaleString('en-ZA')}`);
 return {slaRef};
}
app.get('/health',(req,res)=>res.json({ok:true,openai:Boolean(OPENAI_API_KEY),commit:Boolean(COMMIT_WEBHOOK_URL),history:Boolean(HISTORY_WEBHOOK_URL),group:Boolean(ORDERS_GROUP_ID),dispatchConfigured:Boolean(process.env.DISPATCH_URL&&process.env.DISPATCH_API_KEY),dispatchConnected:dispatchBridge.isConnected(),salesExamples:salesReasonerStatus.exampleCount}));
app.post('/sales/booking-status', async(req,res)=>{
 const token=String(process.env.SALES_AGENT_TOKEN||'');
 if(token.length<32||req.get('authorization')!=='Bearer '+token)return res.status(401).json({error:'Unauthorized'});
 const normalizePhone=value=>{let n=String(value||'').replace(/\D/g,'');if(n.startsWith('0027'))n=n.slice(2);if(n.startsWith('0'))n='27'+n.slice(1);if(n.length===9)n='27'+n;return n;};
 const phone=normalizePhone(req.body?.phone||'');
 if(!/^27\d{9}$/.test(phone))return res.status(400).json({error:'Valid SA phone required'});
 try{
  if(!HISTORY_WEBHOOK_URL)throw Error('SLA sheet history is not configured');
  const r=await fetch(HISTORY_WEBHOOK_URL,{method:'POST',headers:{'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error('SLA sheet lookup failed');
  let body=await r.json();
  if(typeof body==='string')body=JSON.parse(body);
  if(typeof body.body==='string')body=JSON.parse(body.body);
  const values=body.values||body.body?.values;
  if(!Array.isArray(values)||!values.length||!Array.isArray(values[0])||!/(phone|mobile|contact)/i.test(String(values[0][7]||'')))throw Error('SLA sheet phone column could not be verified');
  if(values.some(row=>!Array.isArray(row)))throw Error('Invalid SLA sheet rows');
  const submitted=values.slice(1).some(row=>normalizePhone(row[7]||'')===phone);
  res.json({checked:true,submitted});
 }catch(e){console.error('SLA reminder sheet check:',e.message);res.status(503).json({error:'SLA sheet check unavailable'});}
});
app.post('/inbound',async(req,res)=>{
 try{
  const p=req.body||{};
  if(p.from!==ORDERS_GROUP_ID||(!p.text&&!p.mediaData&&!p.hasMedia))return res.json({ignored:true});
  p.text=String(p.text||'');
  const author=String(p.author||p.phone||'group-controller');
  // Explicit approvals for the two recovered orders must never be interpreted against the author's unrelated draft.
  const recoveryApproval=/^\s*approve\s+(vw|ktm)\s+draft\s*[.!]?\s*$/i.exec(p.text);
  if(recoveryApproval){
   const key=recoveryApproval[1].toLowerCase();
   db.exec("CREATE TABLE IF NOT EXISTS recovery_approvals (order_key TEXT PRIMARY KEY, message_id TEXT, approved_at TEXT NOT NULL)");
   const already=db.prepare('SELECT 1 FROM recovery_approvals WHERE order_key=?').get(key);
   if(already)return res.json({deduplicated:true,order:key});
   db.prepare('INSERT INTO recovery_approvals(order_key,message_id,approved_at) VALUES(?,?,?)').run(key,p.messageId||null,now());
   if(key==='ktm'){
    await send('KTM 390 Duke draft: approval recorded for Ronnie. The full Rocket Racing collection street address was not verified in the recovered details, so I have NOT submitted an incomplete booking. I will retain this approval separately from the VW order.');
   }else{
    await send('VW Beetle draft: approval recorded for Gurpreet Kindra. This approval is tied only to the VW draft, not the current manual-order draft. Booking submission is pending verification of the recovered details.');
   }
   return res.json({approvalRecorded:true,order:key,committed:false});
  }
  const existing=getDraft(author);
  // A phone-only follow-up is an update to the current draft, not a new order.
  if(existing && !/^\s*(?:new|manual|new manual)\s+order\b/i.test(p.text)){
   const match=p.text.match(/(?:\+?27[\s-]?(?:\d[\s-]?){9}|0(?:\d[\s-]?){9})/);
   if(match && /\b(?:collection|delivery|customer|contact|phone|cell|mobile|number|pickup|dropoff)\b/i.test(p.text)){
    const digits=match[0].replace(/[^\d+]/g,'');
    if(/^(?:0\d{9}|\+?27\d{9})$/.test(digits)){
     const d={...existing.data},lower=p.text.toLowerCase();
     const field=/delivery|dropoff/.test(lower)?'deliveryPhone':/customer/.test(lower)?'phone':/collection|pickup/.test(lower)?'collectionPhone':!d.collectionPhone?'collectionPhone':!d.deliveryPhone?'deliveryPhone':null;
     if(field){d[field]=digits;saveDraft(author,d,'awaiting_optional_phone');await dispatchBridge.recordDraft(author,d,p.messageId);await send(summary(d)+'\n\nPhone updated. Reply SAVE to record the order.');return res.json({phoneUpdated:field});}
    }
   }
  }
  if(existing && existing.state==='awaiting_optional_phone' && /^\s*(?:save|save it|save anyway|yes save|yes save it|proceed|process it)\s*[.!]?\s*$/i.test(p.text)){
   const out=await commit(author,existing.data,p.messageId);return res.json({committed:true,...out});
  }

  if (existing && /^\s*(?:show|display|view|repeat|summari[sz]e)\s+(?:me\s+)?(?:the\s+|my\s+)?(?:current\s+)?draft\s*[?.!]*\s*$/i.test(p.text)) {
   await send(`${summary(existing.data)}\n\nDraft only. No booking has been saved.`);
   return res.json({ok:true,draftShown:true});
  }
  if(p.albumError||Array.isArray(p.albumPhotos)){if(await dispatchBridge.forward(p))return res.json({recorded:true});return res.status(503).json({error:'Dispatch is not connected'});}
  if(p.mediaData&&!existing&&!/^\s*(?:new|manual|new manual)\s+order\b/i.test(p.text)){if(await dispatchBridge.forward(p))return res.json({recorded:true});}
  if(/\b(invoice|imvoice|invoiced|quickbooks|payment|paid|statement|receipt)\b/i.test(p.text)&&!(/\b(delivered|complete|completed|collected|in transit)\b/i.test(p.text)&&/\b(?:SLA?[ -]?\d+|M-?\d+)\b/i.test(p.text))&&!/^\s*(?:new|manual|new manual)\s+order\b/i.test(p.text))return res.json({ignored:true,reason:'finance_intent'});
  if(!/^\s*(?:new|manual|new manual)\s+order\b/i.test(p.text)&&/\b(delivered|complete|completed|collected|in[ -]?transit|handover|depot|assigned|collection scheduled|delivery scheduled)\b/i.test(p.text)&&(/\b(?:SL(?:A)?[ -]?\d+|M-?\d+)\b/i.test(p.text)||p.hasMedia||p.mediaData||/^\s*\*?New Order\s*-/i.test(String(p.quotedText||'')))){
   if(await dispatchBridge.forward(p))return res.json({recorded:true});
  }

  if(p.messageId&&db.prepare('SELECT 1 FROM commits WHERE message_id=?').get(p.messageId))return res.json({deduplicated:true});
  const quoted=String(p.quotedText||'');
  const trigger=/\b(new|manual|add|book|booking|capture|create|repeat|reverse|return)\b[\s\S]{0,40}\border\b/i.test(p.text)
    ||/\border\b[\s\S]{0,40}\b(new|manual|add|book|capture|create|repeat|reverse|return)\b/i.test(p.text)
    ||(quoted&&/\b(reverse|repeat|return|same|again|new|book|add)\b/i.test(p.text));
  if(!existing&&!trigger)return res.json({ignored:true});

  const startingNewOrder=/^\s*(?:new|manual|new manual)\s+order\b/i.test(p.text);
  const candidates=startingNewOrder?[]:await candidatesFor(p.text,quoted);
  const parsed=await interpret(p.text,startingNewOrder?null:(existing?.data||null),startingNewOrder?'':quoted,candidates,p.mediaData?{data:p.mediaData,mimetype:p.mediaType}:null);
  if(parsed.intent==='unrelated')return res.json({ignored:true});
  if(parsed.intent==='cancel'){
   clearDraft(author); await send('Manual order draft cancelled.'); return res.json({cancelled:true});
  }
  if(parsed.needsClarification){
   await send(parsed.clarification||'I found more than one possible previous order. Which customer/order should I use?');
   return res.json({waiting:true,clarification:true});
  }

  let base=startingNewOrder?{}:(existing?.data||{});
  if(Number.isInteger(parsed.historyIndex)&&parsed.historyIndex>=0&&parsed.historyIndex<candidates.length){
   const hist={...candidates[parsed.historyIndex]};
   delete hist._score;
   base=parsed.reverseHistory?swapOrder(hist):hist;
   delete base.entryId; delete base.slaRef; delete base.status; delete base.sourceId; delete base.quickbooksInvoiceId; delete base.receivedAt;
  }
  if((startingNewOrder||parsed.intent==='new_order')&&existing){db.prepare("UPDATE dispatch_links SET state='superseded' WHERE author=? AND state='draft'").run(author);base={};}
  let data=mergeFields(base,parsed.fields);
  // Explicit phone labels are authoritative, not subject to AI field classification.
  // Supports SA local and +27 numbers with spaces; never changes unrelated fields.
  const labelledPhones=[...p.text.matchAll(/\b(collection(?:\s+contact)?|delivery(?:\s+contact)?|customer(?:\s+contact)?)\s+(?:phone|number|cell|mobile)\s*(?:number)?\s*(?:is|:|-)?\s*(\+?27[\s-]?(?:\d[\s-]?){9}|0(?:\d[\s-]?){9})/gi)];
  for(const match of labelledPhones){
   const label=match[1].toLowerCase();
   const digits=match[2].replace(/[^\d+]/g,'');
   if(!/^(?:0\d{9}|\+?27\d{9})$/.test(digits))continue;
   data[label.startsWith('collection')?'collectionPhone':label.startsWith('delivery')?'deliveryPhone':'phone']=digits;
  }
  const logistics=dispatchDomain.interpret(p.text,['BTSA','Cheetah Express','DJ Bike Transport','Ross - Speedway Express','UBT','Bike Transport','Armand','Bike in Motion','George','Assets in Motion','Moto Movers'],new Date((p.timestamp||Date.now()/1000)*1000));
  Object.assign(data,logistics);

  data.route=routeFromAddresses(data)||data.route;
  const miss=missing(data);

  if(parsed.intent==='confirm'&&!/\b(save|add|process|record|capture|book|confirm)\b/i.test(p.text)){
   saveDraft(author,data);await dispatchBridge.recordDraft(author,data,p.messageId);await send('Draft retained. I have not saved a new booking from this message.');return res.json({waiting:true});
  }
  if(parsed.intent==='confirm'){
   if(miss.length){saveDraft(author,data);await dispatchBridge.recordDraft(author,data,p.messageId);await send(`I still need: ${miss.join(', ')}.`);return res.json({waiting:true,missing:miss});}
   const optional=['collectionPhone','deliveryPhone'].filter(k=>!data[k]);
   if(optional.length&&!/\b(?:anyway|without|skip)\b/i.test(p.text)){
    saveDraft(author,data,'awaiting_optional_phone');await dispatchBridge.recordDraft(author,data,p.messageId);
    await send('Missing optional: '+optional.join(', ')+'. Save without phone? Reply SAVE to proceed or send the number.');
    return res.json({waiting:true,optional});
   }
   const out=await commit(author,data,p.messageId);return res.json({committed:true,...out});
  }

  saveDraft(author,data);
  await dispatchBridge.recordDraft(author,data,p.messageId);
  if(miss.length){
   await send(`${summary(data)}\n\nStill need: *${miss.join(', ')}*\nSend the missing details in any format.`);
  }else{
   await send(`${summary(data)}\n\nEverything required is captured. Tell me to *add/save/process it* or send any correction.`);
  }
  res.json({ok:true,missing:miss,historyCandidates:candidates.length});
 }catch(e){console.error('Inbound error',e);res.status(500).json({error:e.message});}
});

// One-time recovery of two user-requested approval drafts; no SLA commit.
db.exec("CREATE TABLE IF NOT EXISTS recovery_draft_posts (draft_key TEXT PRIMARY KEY, posted_at TEXT NOT NULL)");
async function postRecoveredDrafts(){
 const drafts=[
  {key:'recovery-20261111-gurpreet-vw',text:`*ORDER DRAFT 1/2 — APPROVAL REQUIRED*
Customer: Gurpreet Kindra
Vehicle: VW Beetle
Route: Durban to Randburg
Rate: R4,500
Collection: Monday 16 November
Delivery: Tuesday 17 November
Assigned: BTSA
Collection contact: Chirjeev Kindra | 083 788 5566
Collection address: 166 Smiso Nkwanyana Road, Morningside, Durban, 4001
Delivery contact: Gurpreet Kindra | 082 963 1921
Delivery address: 44 7th Avenue, Parktown North, Randburg, 2193

Recovered from the existing group conversation. *DRAFT ONLY — NOT SAVED.*
Reply *Approve VW draft* or send corrections. No booking will be committed automatically.`},
  {key:'recovery-20261111-ronnie-ktm',text:`*ORDER DRAFT 2/2 — APPROVAL REQUIRED*
Customer: Ronnie (existing client, Rocket Racing)
Vehicle: KTM 390 Duke
Route: Rocket Racing, Pinetown to 27 Liefdesliedjie Crescent, Pellissier, Bloemfontein
Rate: R3,500
Collection: Monday 16 November
Delivery: Thursday 19 November
Assigned: BTSA Durban–Johannesburg portion; handover to Cheetah Express on 17 November for Johannesburg–Bloemfontein portion
Collection contact: Ronnie | +27 83 643 3360
Delivery contact: Adèle | +27 76 011 2379
Collection street address: Rocket Racing, Pinetown (full street address not verified)
Delivery street address: 27 Liefdesliedjie Crescent, Pellissier, Bloemfontein

Recovered from the existing group conversation. *DRAFT ONLY — NOT SAVED.*
Reply *Approve KTM draft* or send corrections. No booking will be committed automatically.`}
 ];
 for(const draft of drafts){
  if(db.prepare('SELECT 1 FROM recovery_draft_posts WHERE draft_key=?').get(draft.key))continue;
  try{
   await send(draft.text);
   db.prepare('INSERT OR IGNORE INTO recovery_draft_posts(draft_key,posted_at) VALUES(?,?)').run(draft.key,now());
   console.log('Recovered order approval draft posted',draft.key);
  }catch(error){console.error('Recovered order draft posting failed',draft.key,error.message);break;}
 }
}
app.listen(PORT,()=>{console.log(`BTSA Order Intake listening on ${PORT}; db=${DB_PATH}`);dispatchBridge.probe().catch(console.error);setTimeout(()=>postRecoveredDrafts().catch(console.error),5000);});

