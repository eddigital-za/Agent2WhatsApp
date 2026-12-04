"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {installMetaQualifier,templateText}=require("./meta-qualifier-bridge.cjs");

const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
function setup(){
 const client=new EventEmitter();
 client.info={wid:{_serialized:"27676260225@c.us"}};
 const sent=[];
 client.sendMessage=async(id,text)=>{sent.push({id,text});return {id:{_serialized:`sent-${sent.length}`}};};
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"meta-template-"));
 const getStatus=installMetaQualifier({app:{},client,env:{META_QUALIFIER_MODE:"live_template",META_QUALIFIER_DATA_DIR:dir}});
 return {client,sent,getStatus,dir};
}
function msg(overrides={}){
 return {from:"27821234567@c.us",fromMe:false,timestamp:Date.now()/1000,type:"chat",body:"Hello! Can I get more info on this?",id:{_serialized:"in-1"},_data:{entryPointConversionSource:"ctwa_ad"},...overrides};
}

test("sends the approved template once for a verified Meta enquiry",async()=>{
 const {client,sent,getStatus,dir}=setup();
 client.emit("ready");await tick();
 client.emit("message",msg());client.emit("message",msg({id:{_serialized:"in-2"}}));await tick();
 assert.deepEqual(sent,[{id:"27821234567@c.us",text:templateText}]);
 assert.equal(getStatus().sent,1);assert.equal(getStatus().deduplicated,1);
 fs.rmSync(dir,{recursive:true,force:true});
});

test("ignores non-ad messages, groups and self messages",async()=>{
 const {client,sent,dir}=setup();client.emit("ready");await tick();
 client.emit("message",msg({_data:{},id:{_serialized:"ordinary"}}));
 client.emit("message",msg({from:"120363000000@g.us",id:{_serialized:"group"}}));
 client.emit("message",msg({fromMe:true,id:{_serialized:"self"}}));await tick();
 assert.equal(sent.length,0);fs.rmSync(dir,{recursive:true,force:true});
});
