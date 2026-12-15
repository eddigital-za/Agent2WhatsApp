"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {EventEmitter}=require("node:events");
const {installMetaQualifier,isMetaAd,templateText}=require("./meta-qualifier-bridge.prod.cjs");

const wait=()=>new Promise(resolve=>setTimeout(resolve,30));

test("recognises nested current CTWA metadata",()=>{
  assert.equal(isMetaAd({messageContextInfo:{referral:{conversionSource:"fb_ads"}}}),true);
});

test("replies once to a fresh verified Meta enquiry",async()=>{
  const client=new EventEmitter();
  client.info={wid:{user:"27676260225"}};
  const replies=[];
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"meta-qualifier-"));
  const status=installMetaQualifier({client,env:{META_QUALIFIER_MODE:"live_template",META_QUALIFIER_DATA_DIR:dataDir}});
  client.emit("ready");
  await wait();
  const message={
    fromMe:false,from:"27821234567@c.us",timestamp:Math.floor(Date.now()/1000),type:"chat",body:"Hello! Can I get more info on this?",
    id:{_serialized:"meta-1"},_data:{messageContextInfo:{referral:{conversionSource:"fb_ads"}}},
    reply:async(text)=>{replies.push(text);return {id:{_serialized:"reply-1"}};},
  };
  client.emit("message",message);
  await wait();
  client.emit("message",message);
  await wait();
  assert.deepEqual(replies,[templateText]);
  assert.equal(status().sent,1);
  assert.equal(status().deduplicated,1);
});
