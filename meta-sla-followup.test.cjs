"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { installMetaSlaFollowup, REMINDER_TEXT } = require("./meta-sla-followup.cjs");

const metaData = { contextInfo: { ctwaClid: "verified-click" } };

class FakeClient extends EventEmitter {
  constructor(messages) {
    super();
    this.info = { wid: { _serialized: "27676260225@c.us" } };
    this.messages = messages;
    this.sent = [];
  }
  async getChatById() { return { fetchMessages: async () => this.messages }; }
  async sendMessage(chatId, text) {
    this.sent.push({ chatId, text });
    return { id: { _serialized: `true_${chatId}_receipt-${this.sent.length}` } };
  }
}

function setup({ submitted = false, now = Date.parse("2026-12-12T10:00:00Z"), messages = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meta-sla-test-"));
  const client = new FakeClient(messages);
  const env = {
    META_SLA_FOLLOWUP_MODE: "live",
    META_SLA_COHORT_START: "2026-12-12T00:00:00Z",
    META_SLA_FOLLOWUP_HOURS: "1",
    META_SLA_STATUS_URL: "https://status.test/bridge/booking-status",
    SHARED_BRIDGE_TOKEN: "x".repeat(32),
  };
  const status = installMetaSlaFollowup({
    client, env, clock: () => now, statePath: path.join(dir, "state.json"),
    fetchFn: async () => ({ ok: true, json: async () => ({ checked: true, submitted }) }),
  });
  client.emit("ready");
  return { client, status, dir };
}

function inbound(ts = 1797062400) {
  return { fromMe: false, from: "27821234567@c.us", body: "Hello! Can I get more info on this?", timestamp: ts, type: "chat", id: { _serialized: "inbound-1" }, _data: metaData };
}

function sla(ts = 1797062401) {
  return { fromMe: true, to: "27821234567@c.us", body: "Please book https://biketransport.co.za/booking-form/?ts=1&route=A&price=1000", timestamp: ts, type: "chat", id: { _serialized: "sla-1" }, _data: {} };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 20));

test("arms only a verified Meta chat", async () => {
  const now = Date.parse("2026-12-12T10:00:00Z");
  const first = inbound(Math.floor(now / 1000));
  const link = sla(Math.floor(now / 1000) + 1);
  const { client, status } = setup({ now, messages: [first, link] });
  await flush();
  client.emit("message", first);
  client.emit("message_create", link);
  await flush();
  assert.equal(status().pending, 1);
});

test("ignores a non-Meta chat", async () => {
  const now = Date.parse("2026-12-12T10:00:00Z");
  const link = sla(Math.floor(now / 1000) + 1);
  const { client, status } = setup({ now, messages: [link] });
  await flush();
  client.emit("message_create", link);
  await flush();
  assert.equal(status().pending, 0);
});

test("sends one due reminder after verified sheet miss", async () => {
  let now = Date.parse("2026-12-12T10:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meta-sla-test-"));
  const first = inbound(Math.floor(now / 1000));
  const link = sla(Math.floor(now / 1000) + 1);
  const client = new FakeClient([first, link]);
  installMetaSlaFollowup({
    client,
    env: { META_SLA_FOLLOWUP_MODE: "live", META_SLA_COHORT_START: "2026-12-12T00:00:00Z", META_SLA_FOLLOWUP_HOURS: "1", META_SLA_STATUS_URL: "https://status.test", SHARED_BRIDGE_TOKEN: "x".repeat(32) },
    clock: () => now,
    statePath: path.join(dir, "state.json"),
    fetchFn: async () => ({ ok: true, json: async () => ({ checked: true, submitted: false }) }),
  });
  client.emit("ready");
  await flush();
  client.emit("message", first);
  client.emit("message_create", link);
  await flush();
  now += 3602000;
  client.emit("ready");
  await flush();
  assert.deepEqual(client.sent, [{ chatId: "27821234567@c.us", text: REMINDER_TEXT }]);
  client.emit("ready");
  await flush();
  assert.equal(client.sent.length, 1);
});

test("cancels when the SLA sheet contains the booking", async () => {
  let now = Date.parse("2026-12-12T10:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meta-sla-test-"));
  const first = inbound(Math.floor(now / 1000));
  const link = sla(Math.floor(now / 1000) + 1);
  const client = new FakeClient([first, link]);
  installMetaSlaFollowup({
    client,
    env: { META_SLA_FOLLOWUP_MODE: "live", META_SLA_COHORT_START: "2026-12-12T00:00:00Z", META_SLA_FOLLOWUP_HOURS: "1", META_SLA_STATUS_URL: "https://status.test", SHARED_BRIDGE_TOKEN: "x".repeat(32) },
    clock: () => now,
    statePath: path.join(dir, "state.json"),
    fetchFn: async () => ({ ok: true, json: async () => ({ checked: true, submitted: true }) }),
  });
  client.emit("ready");
  await flush();
  client.emit("message", first);
  client.emit("message_create", link);
  await flush();
  now += 3602000;
  client.emit("ready");
  await flush();
  assert.equal(client.sent.length, 0);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.equal(saved.records[0].state, "cancelled_order");
});

test("customer reply suppresses the reminder", async () => {
  let now = Date.parse("2026-12-12T10:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meta-sla-test-"));
  const first = inbound(Math.floor(now / 1000));
  const link = sla(Math.floor(now / 1000) + 1);
  const reply = { fromMe: false, from: "27821234567@c.us", body: "No thanks", timestamp: Math.floor(now / 1000) + 2, type: "chat", id: { _serialized: "reply-1" }, _data: {} };
  const client = new FakeClient([first, link, reply]);
  installMetaSlaFollowup({
    client,
    env: { META_SLA_FOLLOWUP_MODE: "live", META_SLA_COHORT_START: "2026-12-12T00:00:00Z", META_SLA_FOLLOWUP_HOURS: "1", META_SLA_STATUS_URL: "https://status.test", SHARED_BRIDGE_TOKEN: "x".repeat(32) },
    clock: () => now,
    statePath: path.join(dir, "state.json"),
    fetchFn: async () => ({ ok: true, json: async () => ({ checked: true, submitted: false }) }),
  });
  client.emit("ready");
  await flush();
  client.emit("message", first);
  client.emit("message_create", link);
  await flush();
  now += 3602000;
  client.emit("ready");
  await flush();
  assert.equal(client.sent.length, 0);
});

test("an uncertain WhatsApp send is locked and never retried", async () => {
  let now = Date.parse("2026-12-12T10:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meta-sla-test-"));
  const first = inbound(Math.floor(now / 1000));
  const link = sla(Math.floor(now / 1000) + 1);
  const client = new FakeClient([first, link]);
  let attempts = 0;
  client.sendMessage = async () => { attempts++; throw new Error("uncertain transport result"); };
  installMetaSlaFollowup({
    client,
    env: { META_SLA_FOLLOWUP_MODE: "live", META_SLA_COHORT_START: "2026-12-12T00:00:00Z", META_SLA_FOLLOWUP_HOURS: "1", META_SLA_STATUS_URL: "https://status.test", SHARED_BRIDGE_TOKEN: "x".repeat(32) },
    clock: () => now,
    statePath: path.join(dir, "state.json"),
    fetchFn: async () => ({ ok: true, json: async () => ({ checked: true, submitted: false }) }),
  });
  client.emit("ready");
  await flush();
  client.emit("message", first);
  client.emit("message_create", link);
  await flush();
  now += 3602000;
  client.emit("ready");
  await flush();
  client.emit("ready");
  await flush();
  assert.equal(attempts, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.equal(saved.records[0].state, "send_unknown");
});
