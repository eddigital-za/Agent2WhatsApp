'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
class E{
 constructor(tag){this.tag=tag;this.children=[];this.style={};this.value='';this.textContent='';this.checked=false;this.hidden=false;this.classList={add:()=>{},toggle:()=>{}};}
 append(...items){for(const x of items){if(x&&typeof x==='object')x.parentElement=this;this.children.push(x);}}
 prepend(x){x.parentElement=this;this.children.unshift(x);}replaceChildren(...items){this.children=[];this.append(...items);}setAttribute(k,v){this[k]=v;}remove(){this.parentElement.children=this.parentElement.children.filter(x=>x!==this);}querySelector(s){return walk(this).find(e=>e.className===s.slice(1))||null;}scrollIntoView(){}getBoundingClientRect(){return {width:800};}setPointerCapture(){}click(){this.onclick?.();}
}
const walk=e=>[e,...e.children.flatMap(c=>typeof c==='object'?walk(c):[])];
const ids=new Map(),$=id=>{if(!ids.has(id))ids.set(id,new E('div'));return ids.get(id);};
const node=(tag,text,cls)=>{const e=new E(tag);e.textContent=text||'';e.className=cls||'';return e;};
const demo={externalId:'SLA-1',bike:'Demo bike',clientName:'Demo client',route:'Demo route',status:'New Order',contractor:'BTSA',version:1,collectionAddress:'-29.847, 31.009',deliveryAddress:'-29.727, 31.087'};
let sent, locationFailure=false, confirmedPin;
const result={id:'test',km:30,driveHours:1,start:{point:[31,-29],address:'Demo start'},finish:{point:[31,-29],address:'Demo finish'},departure:'2027-05-03T06:00:00Z',finishAt:'2027-05-03T08:00:00Z',initial:{bikes:0,cars:0},zones:[],geometry:[[31,-29],[31.1,-29.1]],directions:[[],[],[]],warnings:[],stops:[{point:[31.05,-29.05],address:'Demo pickup',label:'Demo bike',kind:'Collect',arrival:'2027-05-03T07:00:00Z',bikes:1,cars:0},{point:[31.1,-29.1],address:'Demo drop',label:'Demo bike',kind:'Deliver',arrival:'2027-05-03T08:00:00Z',bikes:0,cars:0}]};
const context=vm.createContext({$,node,selected:new Set(['SLA-1']),data:{orders:[demo]},bookingClosed:()=>false,workspacePanel:()=>{},document:{head:new E('head'),createElementNS:(_,tag)=>new E(tag)},Date,Intl,URL,Blob,setTimeout,api:async(url,body)=>{if(url==='/dispatch/selected-runs'&&!body)return {areas:[{name:'Demo buffer',lat:-26,lon:28,radius:1}],plans:[]};if(url==='/dispatch/run-areas')return body;if(url==='/dispatch/run-location'){confirmedPin=body;return {point:[body.lon,body.lat]};}sent=body;if(locationFailure)throw Object.assign(Error('Confirm one stop'),{locationIssues:[{id:'SLA-1:1:pickup',label:'Demo bike · Demo client',kind:'Collect',address:'123 Synthetic Street, Demo Town',candidates:[{point:[31,-29],label:'Synthetic Street, Demo Town'}]}]});return structuredClone(result);}});
vm.runInContext(fs.readFileSync('dispatch-selected-ui.js','utf8'),context);
(async()=>{
 await vm.runInContext('openSelectedRun()',context);
 const root=$('orderExtras'),form=walk(root).find(e=>e.tag==='form'),find=(label)=>walk(form).find(e=>e.tag==='label'&&e.textContent===label)?.children[0];
 assert.ok(form);assert.equal(form.noValidate,true,'Unselected hidden order fields must not block submission; the server validates selected inputs');assert.equal(find('What happens on this run?').value,'collect');
 find('Start location').value='-29.859, 31.026';find('Finish location').value='-29.859, 31.026';
 find('First stop (optional)').value='SLA-1:1:pickup';find('Last stop (optional)').value='SLA-1:1:drop';
 find('Leave at').value='2027-05-03T08:00';
 await form.onsubmit({preventDefault(){}});assert.equal(sent.items.length,1);assert.equal(sent.items[0].id,'SLA-1:1');assert.equal(sent.first,'SLA-1:1:pickup');assert.equal(sent.last,'SLA-1:1:drop');assert.ok(walk(root).some(e=>e.tag==='svg'));assert.ok(walk(root).some(e=>e.textContent==='Your planned run'));assert.ok(walk(root).some(e=>String(e.textContent).includes('All selected orders are included')));
 assert.ok(!walk(form).some(e=>String(e.textContent).includes('SLA-1')),'Order selection uses bikes, clients and routes rather than SLA labels');
 locationFailure=true;await form.onsubmit({preventDefault(){}});assert.ok(walk(form).some(e=>e.textContent==='Locations to confirm'));assert.ok(walk(form).some(e=>e.textContent==='Collect · Demo bike · Demo client'));assert.equal(sent.items.length,1);const confirm=walk(form).find(e=>e.textContent==='Confirm this entrance');await confirm.onclick();assert.equal(confirmedPin.address,'123 Synthetic Street, Demo Town');assert.equal(confirmedPin.lat,-29);assert.equal(confirmedPin.lon,31);locationFailure=false;await walk(form).find(e=>e.textContent==='Retry this run').onclick();assert.equal(sent.items.length,1);assert.ok(walk(root).some(e=>e.textContent==='Your planned run'));
 context.data.orders=[{...demo,status:'Collected'}];await vm.runInContext('openSelectedRun()',context);const second=walk(root).filter(e=>e.tag==='form').at(-1);const mode=walk(second).find(e=>e.tag==='label'&&e.textContent==='What happens on this run?').children[0];assert.equal(mode.value,'depot');const load=walk(second).find(e=>e.tag==='label'&&e.textContent.startsWith('Collect / load')).children[0];assert.equal(load.value,'','Collected bikes require current location, never the original pickup by default');mode.value='aboard';mode.onchange();assert.equal(load.parentElement.hidden,true);
 console.log('PASS: mobile run form, selected-order preselection, first/last pins, request payload, road-map rendering and already-collected loading-location guard. Synthetic UI only.');
})().catch(e=>{console.error(e);process.exitCode=1;});
