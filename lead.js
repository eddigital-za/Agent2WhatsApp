try { require("./patch-whatsapp-media-send"); } catch (error) { console.error("WhatsApp media compatibility patch unavailable:", error.message); }
const { SharedClient, installIngress, request: bridgeRequest, auth } = require("./shared-transport");
const { installOutboundSafety } = require("./outbound-safety");
const express = require("express");
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const { DatabaseSync } = require("node:sqlite");
const fs = require("fs");
const path = require("path");
const { installSalesAgent } = require("./sales-agent");
const { resolveWhatsAppRecipient, findExactOutboundReceipts } = require("./whatsapp-recipient");
const { selectFirstTouchCandidates } = require("./first-touch-store");

const app = express();
app.use(express.json({ limit: "30mb" }));

const ALLOWED_ORIGINS = new Set([
  "https://biketransport.co.za",
  "https://www.biketransport.co.za",
]);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const TZ = "Africa/Johannesburg";
const REPORT_CHAT_ID = process.env.LEAD_REPORT_CHAT_ID || "120363413031194219@g.us";
const DB_PATH = "/app/.wwebjs_auth/btsa-leads.sqlite";
const SEND_LEDGER_PATH = "/app/.wwebjs_auth/btsa-send-ledger.json";

const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_row INTEGER UNIQUE,
  submitted_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  name TEXT,
  phone TEXT NOT NULL,
  pickup TEXT,
  dropoff TEXT,
  bike_type TEXT,
  bike_make TEXT,
  bike_model TEXT,
  urgency TEXT,
  estimated_price TEXT,
  manual_review INTEGER DEFAULT 0,
  first_touch_due_at TEXT,
  first_touch_sent_at TEXT,
  replied_at TEXT,
  followup_sent_at TEXT,
  duplicate_suppressed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(phone);
CREATE INDEX IF NOT EXISTS idx_leads_first_touch_due ON leads(first_touch_due_at);
CREATE INDEX IF NOT EXISTS idx_leads_followup ON leads(first_touch_sent_at, replied_at, followup_sent_at);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  lead_id INTEGER,
  phone TEXT,
  event_type TEXT NOT NULL,
  event_key TEXT UNIQUE,
  source TEXT,
  details TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
CREATE TABLE IF NOT EXISTS report_runs (
  report_date TEXT PRIMARY KEY,
  sent_at TEXT NOT NULL
);
`);

function isoNow() { return new Date().toISOString(); }
const FIRST_TOUCH_START_AT = (() => {
  const configured = process.env.FIRST_TOUCH_START_AT || "";
  const parsed = Date.parse(configured);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  const failClosed = isoNow();
  console.error("FIRST_TOUCH_START_AT is missing or invalid; first-touch recovery starts at service boot", failClosed);
  return failClosed;
})();
function addMinutesIso(iso, mins) { return new Date(new Date(iso).getTime() + mins * 60000).toISOString(); }
function addHoursIso(iso, hours) { return addMinutesIso(iso, hours * 60); }
function normalizeZaPhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0027")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `27${digits.slice(1)}`;
  if (digits.length === 9) digits = `27${digits}`;
  return digits;
}
function localNineDigit(value) {
  const intl = normalizeZaPhone(value);
  return intl.startsWith("27") && intl.length === 11 ? intl.slice(2) : intl;
}
function parseLeadTimestamp(value) {
  const s = String(value || "").trim();
  if (!s) return isoNow();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return new Date(s.replace(" ", "T") + "+02:00").toISOString();
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? isoNow() : d.toISOString();
}
function formatLocalDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const o = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${o.year}-${o.month}-${o.day}`;
}
function formatLocalTime(date = new Date()) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}
function localDateBounds(dateString) {
  const start = new Date(`${dateString}T00:00:00+02:00`);
  const end = new Date(start.getTime() + 86400000);
  return [start.toISOString(), end.toISOString()];
}
function previousLocalDate() {
  const today = formatLocalDate();
  return formatLocalDate(new Date(new Date(`${today}T00:00:00+02:00`).getTime() - 86400000));
}
function logEvent({ leadId = null, phone = null, type, key = null, source = "railway", details = null }) {
  try {
    db.prepare(`INSERT OR IGNORE INTO events(created_at,lead_id,phone,event_type,event_key,source,details) VALUES(?,?,?,?,?,?,?)`)
      .run(isoNow(), leadId, phone, type, key, source, details ? JSON.stringify(details) : null);
  } catch (e) { console.error("Event log error:", e.message); }
}

function readSendLedger() {
  try { return JSON.parse(fs.readFileSync(SEND_LEDGER_PATH, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") console.error("Send ledger read error:", e.message); return {}; }
}
function recordAcceptedSend(idempotencyKey, record) {
  if (!idempotencyKey) return;
  const ledger = readSendLedger();
  ledger[idempotencyKey] = { ...record, acceptedAt: isoNow() };
  const cutoff = Date.now() - 45 * 86400000;
  for (const [k, v] of Object.entries(ledger)) if (Date.parse(v.acceptedAt || 0) < cutoff) delete ledger[k];
  const tmp = `${SEND_LEDGER_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger), "utf8");
  fs.renameSync(tmp, SEND_LEDGER_PATH);
}
function removeAcceptedSend(idempotencyKey) {
  const ledger = readSendLedger();
  if (!ledger[idempotencyKey]) return;
  delete ledger[idempotencyKey];
  const tmp = `${SEND_LEDGER_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger), "utf8");
  fs.renameSync(tmp, SEND_LEDGER_PATH);
}

const approvalClient = process.env.SHARED_BRIDGE_URL ? new SharedClient(process.env.SHARED_BRIDGE_URL) : null;
const client = process.env.CUSTOMER_SESSION_LOCAL === "true" ? new Client({
  authStrategy: new LocalAuth({ dataPath: "/app/.wwebjs_auth" }),
  puppeteer: { headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium", args: ["--no-sandbox", "--disable-setuid-sandbox"] },
}) : (approvalClient || new Client({
  authStrategy: new LocalAuth({ dataPath: "/app/.wwebjs_auth" }),
  puppeteer: { headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium", args: ["--no-sandbox", "--disable-setuid-sandbox"] },
}));
let approvalGroupId = process.env.SALES_APPROVAL_GROUP_ID || "";
const salesSafety = installOutboundSafety(approvalClient || client, { file: "/app/.wwebjs_auth/sales-outbound-safety.json", perChat: 5 });
if (approvalClient && approvalClient !== client) installOutboundSafety(client, { file: "/app/.wwebjs_auth/customer-outbound-safety.json" });
if (process.env.SALES_CONVERSATION_ENABLED === "true") salesSafety.resume(process.env.SALES_CONTEXT_RELEASE || "website-leads");
app.get("/sales/safety", auth, (_req,res) => res.json(salesSafety.status()));
app.post("/sales/pause", auth, (_req,res) => { process.env.SALES_CONVERSATION_ENABLED = "false"; res.json({ paused: true, scope: "website-lead-conversations" }); });
app.post("/sales/resume", auth, (_req,res) => {
  process.env.SALES_CONVERSATION_ENABLED = "true";
  salesSafety.resume(process.env.SALES_CONTEXT_RELEASE || "website-leads");
  res.json({ paused: false, scope: "website-lead-conversations", cohortStart: process.env.SALES_LEAD_COHORT_START || null });
});
installIngress(app,client,{directInbound:process.env.CUSTOMER_SESSION_LOCAL !== "true",groups:()=>[approvalGroupId].filter(Boolean)});
let latestQr = null;
let lastInboundAt = null;

const sales = installSalesAgent({
  db, customerClient: client, approvalClient: approvalClient || client,
  approvalGroupId: () => approvalGroupId,
  reasonerUrl: process.env.SALES_REASONER_URL || "",
  token: process.env.SALES_AGENT_TOKEN || "",
  normalizePhone: normalizeZaPhone, localPhone: localNineDigit, logEvent, sendSlaReminder: sendWhatsApp,
});

app.post("/sales/order-confirmed", auth, async (req, res) => {
  try {
    const result = sales.onOrderConfirmed(req.body || {});
    await sales.processOrderConfirmations();
    res.status(result.deduplicated ? 200 : 202).json(result);
  } catch (error) {
    const status = /required|valid/i.test(error.message) ? 400 : 500;
    console.error("Order confirmation intake failed:", error.message);
    res.status(status).json({ error: error.message });
  }
});

async function sendWhatsApp({ phone, chatId, text, idempotencyKey }) {
  if (!text) throw new Error("Text is required");
  if (!client.info) throw new Error("WhatsApp session not ready");
  let targetChatId = chatId;
  if (!targetChatId && phone) {
    targetChatId = await resolveWhatsAppRecipient(client, phone, normalizeZaPhone);
  }
  if (!targetChatId) throw new Error("Valid phone or chatId required");
  const prior = idempotencyKey ? readSendLedger()[idempotencyKey] : null;
  if (prior) return { success: true, accepted: true, deduplicated: true, messageId: prior.messageId || null, chatId: prior.chatId || targetChatId };
  const sendStartedAt = Date.now() - 5000;
  const result = await client.sendMessage(targetChatId, text);
  let messageId = result?.id?._serialized || null;
  if (!messageId) {
    const receipts = await findExactOutboundReceipts(client, targetChatId, text, sendStartedAt);
    if (receipts.length === 1) messageId = receipts[0];
    else if (receipts.length > 1) throw new Error("Multiple matching WhatsApp receipts; send outcome is ambiguous");
  }
  if (!messageId) throw new Error("WhatsApp send returned no delivery receipt");
  recordAcceptedSend(idempotencyKey, { messageId, chatId: targetChatId });
  return { success: true, accepted: true, deduplicated: false, messageId, chatId: targetChatId };
}

function dispatchSenderPrefix() {
  return String(client.info?.wid?.user || "").slice(0, 4);
}

app.get("/bridge/status", auth, (_req, res) => {
  const accountPrefix = dispatchSenderPrefix();
  res.json({ whatsappReady: accountPrefix === "2772", accountPrefix });
});

app.post("/bridge/send", auth, async (req, res) => {
  if (dispatchSenderPrefix() !== "2772") return res.status(503).json({ error: "072 sender unavailable" });
  const { chatId, text, media, options } = req.body || {};
  if (!/^27\d{9}@c\.us$/.test(String(chatId || ""))) {
    return res.status(400).json({ error: "A South African customer number is required" });
  }
  const caption = media ? options?.caption : text;
  if (typeof caption !== "string" || !caption.trim() || caption.length > 4096 ||
      (media && (!/^image\/(jpeg|png|webp|heic)$/.test(media.mimetype) || typeof media.data !== "string" || !media.data || media.data.length > 8000000))) {
    return res.status(400).json({ error: "Provide a customer message with at most one image" });
  }
  try {
    const content = media ? new MessageMedia(media.mimetype, media.data, media.filename) : text;
    const result = await client.sendMessage(chatId, content, media ? { caption, waitUntilMsgSent: true } : { waitUntilMsgSent: true });
    res.json({ id: { _serialized: result?.id?._serialized || "" } });
  } catch (error) {
    console.error("Dispatch customer send failed:", error.message);
    res.status(500).json({ error: "Customer send needs reconciliation" });
  }
});

app.get("/health", (req, res) => {
  let dbOk = false;
  try { db.prepare("SELECT 1").get(); dbOk = true; } catch (_) {}
  res.json({ ok: true, customerWhatsappReady: Boolean(client.info), approvalWhatsappReady: Boolean((approvalClient || client).info), databaseReady: dbOk, salesReady: sales.ready(), conversationReady: sales.conversationReady(), salesScope: "website_leads_from_cohort", cohortStart: process.env.SALES_LEAD_COHORT_START || null, mode: "approval_required", lastInboundAt });
});
app.get("/qr", (req, res) => {
  if (!latestQr) return res.send("<html><body style='font-family:Arial;text-align:center;padding:40px'><h2>Waiting for WhatsApp QR...</h2><p>If already linked, the session may simply be starting.</p></body></html>");
  res.send(`<!DOCTYPE html><html><head><title>WhatsApp QR</title><script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script></head><body style="font-family:Arial;text-align:center;padding:40px"><h2>Link BTSA Lead Agent</h2><p>WhatsApp → Linked Devices → Link a Device</p><div id="qrcode"></div><script>new QRCode(document.getElementById("qrcode"),{text:${JSON.stringify(latestQr)},width:320,height:320});</script></body></html>`);
});
app.get("/monitor", (req, res) => {
  const today = formatLocalDate();
  const [start, end] = localDateBounds(today);
  const counts = db.prepare(`SELECT COUNT(*) submissions, COUNT(DISTINCT phone) unique_leads, SUM(first_touch_sent_at IS NOT NULL) first_touch_sent, SUM(replied_at IS NOT NULL) replied, SUM(followup_sent_at IS NOT NULL) followups_sent, SUM(duplicate_suppressed_at IS NOT NULL) duplicates_suppressed FROM leads WHERE submitted_at>=? AND submitted_at<?`).get(start, end);
  res.json({ date: today, ...counts, lastInboundAt });
});

app.post("/lead", async (req, res) => {
  try {
    const b = req.body || {};
    const phone = localNineDigit(b.phone);
    if (!/^\d{9}$/.test(phone)) return res.status(400).json({ error: "Valid SA phone required" });
    const submittedAt = parseLeadTimestamp(b.timestamp || b.submittedAt);
    const receivedAt = isoNow();
    const sheetRow = Number(b.rowNumber || b.sheetRow || 0) || null;
    if (sheetRow) {
      const existing = db.prepare("SELECT id FROM leads WHERE sheet_row=?").get(sheetRow);
      if (existing) return res.json({ success: true, accepted: true, deduplicated: true, leadId: existing.id });
    }
    const priorSent = db.prepare(`SELECT id, first_touch_sent_at FROM leads WHERE phone=? AND first_touch_sent_at IS NOT NULL AND first_touch_sent_at>=? ORDER BY first_touch_sent_at DESC LIMIT 1`).get(phone, addHoursIso(receivedAt, -24));
    const dueAt = addMinutesIso(receivedAt, 0.5);
    const result = db.prepare(`INSERT INTO leads(sheet_row,submitted_at,received_at,name,phone,pickup,dropoff,bike_type,bike_make,bike_model,urgency,estimated_price,manual_review,first_touch_due_at,duplicate_suppressed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(sheetRow, submittedAt, receivedAt, b.name || "", phone, b.pickup || "", b.dropoff || "", b.motorcycleType || b.bikeType || "", b.bikeMake || "", b.bikeModel || "", b.urgency || "", String(b.estimatedPrice || b.price || ""), b.manualReview ? 1 : 0, dueAt, priorSent ? receivedAt : null);
    const leadId = Number(result.lastInsertRowid);
    logEvent({ leadId, phone, type: "lead_received", key: sheetRow ? `lead-${sheetRow}` : null, source: b.source || "railway", details: { sheetRow } });
    if (priorSent) logEvent({ leadId, phone, type: "duplicate_suppressed", key: `duplicate-${leadId}`, details: { priorLeadId: priorSent.id } });
    res.json({ success: true, accepted: true, leadId, duplicateSuppressed: Boolean(priorSent), firstTouchDueAt: priorSent ? null : dueAt });
  } catch (e) { console.error("Lead ingest error:", e); res.status(500).json({ error: e.message }); }
});

app.post("/send", async (req, res) => {
  try { res.json(await sendWhatsApp(req.body || {})); }
  catch (e) { console.error("Send error:", e.message); res.status(500).json({ error: e.message }); }
});

const IGNORED_MESSAGE_TYPES = new Set(["e2e_notification","notification_template","notification_template_v2","protocol","ciphertext","revoked"]);
function serializedPhone(value) {
  const raw = value?._serialized || value?.user || value || "";
  return String(raw).replace(/@(c\.us|s\.whatsapp\.net)$/, "");
}
async function resolveInboundPhone(message) {
  const sourceId = message.author || message.from || "";
  if (sourceId.endsWith("@lid")) {
    try {
      const mappings = await client.getContactLidAndPhone([sourceId]);
      const mapping = Array.isArray(mappings) ? mappings[0] : mappings?.[sourceId] || mappings;
      const pn = serializedPhone(mapping?.pn || mapping?.phone || mapping?.phoneNumber);
      if (pn) {
        console.log("Resolved WhatsApp LID to phone", sourceId, pn.slice(-4));
        return pn;
      }
    } catch (error) {
      console.error("LID phone resolution failed:", sourceId, error.message);
    }
    return "";
  }
  try {
    const contact = await message.getContact();
    const phone = serializedPhone(contact?.number || contact?.id);
    if (phone) return phone;
  } catch (_) {}
  if (sourceId.endsWith("@c.us")) return sourceId.replace("@c.us", "");
  return "";
}
const seenInbound = new Set();
function messageGroupId(message) {
  const candidates = [
    message.from,
    message.to,
    message.id?.remote,
    message._data?.id?.remote,
    message._data?.to?._serialized,
    message._data?.from?._serialized,
  ];
  return candidates.map(value => value?._serialized || value || "").find(value => String(value).endsWith("@g.us")) || "";
}
async function handleInbound(message) {
  try {
    const id = message.id || {};
    if (!id._serialized) id._serialized = id.$1 || (id.fromMe !== undefined && id.remote && id.id ? `${id.fromMe}_${id.remote}_${id.id}` : "");
    const groupId = messageGroupId(message);
    if (process.env.SALES_ENABLED === "true" && !approvalGroupId && groupId) {
      try {
        const wanted = process.env.SALES_APPROVAL_GROUP_NAME || "BTSA Sales Approvals";
        const markerText = String(message.body || message._data?.body || message._data?.caption || "").trim();
        console.log("Unbound group event", {
          groupId,
          fromMe: Boolean(message.fromMe),
          author: String(message.author || ""),
          type: String(message.type || ""),
          hasReadableBody: Boolean(markerText),
        });
        const markerMatch = /^approval test(?: 2| 3| 4)?$/i.test(markerText);
        if (/^approval test/i.test(markerText)) console.log("Approval marker received", groupId, markerText);
        const chat = markerMatch ? null : await message.getChat();
        if (markerMatch || String(chat?.name || "").trim().toLowerCase() === wanted.trim().toLowerCase()) {
          approvalGroupId = groupId;
          console.log("Discovered sales approval group from message", approvalGroupId);
          await bridgeRequest(process.env.SHARED_BRIDGE_URL,"/bridge/refresh",{});
          console.log("Sales approval route refreshed");
        }
      } catch (error) { console.error("Message-based approval discovery failed:", error.message); }
    }
    if (groupId === approvalGroupId) {
      // Approval commands are accepted only when the shared 067 bridge forwards
      // them. Messages observed by the local 072 session include the bot's own
      // group replies and must never be treated as fresh human approvals.
      if (message._viaSharedBridge === true) await sales.onApproval(message);
      return;
    }
    if (message.fromMe || message.from === "status@broadcast" || message.from.endsWith("@broadcast") || groupId || IGNORED_MESSAGE_TYPES.has(message.type)) return;
    const messageId = message.id?._serialized || "";
    const inboundKey = messageId || [
      message.from || "",
      message.author || "",
      message.timestamp || "",
      message.type || "",
      message.body || "",
    ].join("|");
    if (seenInbound.has(inboundKey)) return;
    seenInbound.add(inboundKey);
    if (seenInbound.size > 5000) seenInbound.clear();
    const phone = localNineDigit(await resolveInboundPhone(message));
    if (!/^\d{9}$/.test(phone)) return console.error("Inbound skipped: invalid phone", message.from);
    lastInboundAt = isoNow();
    const lead = db.prepare("SELECT * FROM leads WHERE phone=? ORDER BY submitted_at DESC LIMIT 1").get(phone);
    if (lead) {
      if (!lead.replied_at) db.prepare("UPDATE leads SET replied_at=? WHERE id=?").run(lastInboundAt, lead.id);
      logEvent({ leadId: lead.id, phone, type: "reply_received", key: messageId || null, source: "whatsapp", details: { type: message.type } });
    } else {
      logEvent({ phone, type: "unmatched_reply", key: messageId || null, source: "whatsapp" });
    }
    console.log("Inbound reply recorded", { phone, leadId: lead?.id || null, messageId });
    await sales.onCustomer(message, lead, phone);
  } catch (e) { console.error("Inbound handler error:", e.message); }
}
client.on("message", handleInbound);

async function handleOutgoing(message) {
  try {
    if (!message.fromMe || messageGroupId(message) || message.from === "status@broadcast") return;
    const target = message.to || message.id?.remote || message._data?.to?._serialized || "";
    let phone = serializedPhone(target);
    if (String(target).endsWith("@lid")) {
      try {
        const mappings = await client.getContactLidAndPhone([target]);
        phone = serializedPhone(mappings?.[0]?.pn || mappings?.[0]?.phone || mappings?.[0]?.phoneNumber);
      } catch (error) { console.error("Outgoing LID phone resolution failed:", error.message); }
    }
    phone = localNineDigit(phone);
    if (/^\d{9}$/.test(phone)) await sales.onOutgoing(message, phone);
  } catch (error) { console.error("Outgoing sales observer error:", error.message); }
}
client.on("message_create", handleOutgoing);

// Recover recent outgoing links if WhatsApp's live event stream misses one.
let slaCaptureRunning = false;
async function reconcileRecentSlaLinks() {
  if (slaCaptureRunning || !client.info || !client.pupPage?.evaluate) return;
  slaCaptureRunning = true;
  try {
    const since = Math.max(Date.parse("2026-11-26T19:30:00Z"),Date.now()-20*60000)/1000;
    const links = await client.pupPage.evaluate(since => {
      const wid = x => x?._serialized || x?.$1 || (typeof x === 'string' ? x : `${x?.user}@${x?.server}`);
      return window.require("WAWebCollections").Chat.getModelsArray().filter(chat=>Number(chat.t)>=since)
        .flatMap(chat=>{
          const to=wid(chat.id);
          if (!/^\d+@(?:lid|c\.us)$/.test(to) || !chat.msgs) return [];
          const link=chat.msgs.getModelsArray().filter(m=>m.id?.fromMe===true && m.t>=since && /https?:\/\/(?:www\.)?biketransport\.co\.za\/(?:booking-form|timestamp)(?=[/?#\s]|$)/i.test(m.body||m.caption||""))
            .sort((a,b)=>b.t-a.t)[0];
          return link?[{fromMe:true,to,timestamp:link.t,body:link.body||link.caption,id:{_serialized:link.id?._serialized||link.id?.$1,remote:to,fromMe:true,id:link.id?.id}}]:[];
        }).slice(0,25);
    },since);
    for (const link of links) {
      const id=link.id._serialized || (link.id.id && `true_${link.to}_${link.id.id}`);
      if (!id || db.prepare("SELECT 1 FROM sales_sla_followups WHERE source_message_id=?").get(id)) continue;
      await handleOutgoing(link);
    }
  } catch (error) {console.warn("SLA reminder capture check failed:",error.message);}
  finally {slaCaptureRunning=false;}
}
if (process.env.CUSTOMER_SESSION_LOCAL === "true") setInterval(reconcileRecentSlaLinks,300000).unref();

// One authorized catch-up on the existing 072 session. No scan on subsequent starts.
const catchupEnd = Date.parse("2026-11-26T18:32:28Z");
const catchupKey = "sla-48h-catchup-20261126-loaded";
let catchupRunning = false;
let catchupAttempts = 0;
async function runSlaCatchup() {
  if (Date.now() > catchupEnd + 3*3600000 || catchupAttempts>=3 || db.prepare("SELECT 1 FROM events WHERE event_key=?").get(catchupKey)) {
    clearInterval(catchupTimer);
    return;
  }
  if (!client.info || catchupRunning || Date.now() < catchupEnd) return;
  catchupRunning = true;
  catchupAttempts++;
  console.log("SLA catch-up scan started", {attempt:catchupAttempts});
  try {
    const counts = await sales.recoverSlaLinks({ start:catchupEnd-48*3600000, end:catchupEnd,
      resolvePhone: chat => resolveInboundPhone({ from:chat.id?._serialized || chat.id?.$1, getContact:()=>chat.getContact() }) });
    logEvent({type:"sla_catchup_completed",key:catchupKey,details:counts});
    console.log("SLA catch-up scan completed", JSON.stringify(counts));
    await sales.processDueFollowups();
  } catch (error) {console.error("SLA catch-up stopped:", error.message);}
  finally {catchupRunning=false;}
}
const catchupTimer = process.env.CUSTOMER_SESSION_LOCAL === "true" ? setInterval(runSlaCatchup,30000) : null;
if (catchupTimer) client.on("ready",runSlaCatchup);

// One-time follow-up for the corrected, user-identified 24 November conversation.
const promiseAuditKey = "sla-corrected-followup-20261126-8977";
if (process.env.CUSTOMER_SESSION_LOCAL === "true" && Date.now() < Date.parse("2026-11-27T00:00:00+02:00")) {
  const timer = setInterval(async () => {
    if (!client.info) return;
    clearInterval(timer);
    if (db.prepare("SELECT 1 FROM events WHERE event_key=?").get(promiseAuditKey)) return;
    try {
      const phone = "717438977";
      const ids = [`27${phone}@c.us`];
      try {ids.unshift(await resolveWhatsAppRecipient(client,phone,normalizeZaPhone));} catch {}
      const outcome = await sales.followUpVerifiedBooking({phone,chatIds:ids,linkTs:1795542658,send:sendWhatsApp,allowDiscussion:true,
        text:"Howzit, just following up on the JHB to Cape Town shipment. I saw your group invite, but it’s expired. Happy to discuss it here, or you can send me a fresh invite if that’s easier 👍🏼"});
      logEvent({type:"sla_corrected_followup",key:promiseAuditKey,details:{outcome}});
      console.log("SLA corrected follow-up 8977:",outcome);
    } catch(e) {console.error("SLA corrected follow-up failed",e.message);}
  },15000);
  timer.unref();
}

function logFirstTouchStatus() {
  try {
    const counts = db.prepare(`SELECT COUNT(*) total, SUM(first_touch_sent_at IS NOT NULL) sent, SUM(first_touch_sent_at IS NULL AND replied_at IS NULL AND duplicate_suppressed_at IS NULL AND first_touch_due_at<=?) pending, SUM(manual_review=1) manual_review, SUM(duplicate_suppressed_at IS NOT NULL) suppressed FROM leads WHERE submitted_at>=?`).get(isoNow(), FIRST_TOUCH_START_AT);
    console.log("First-touch status recovery cohort", JSON.stringify({ whatsappReady: Boolean(client.info), firstTouchStartAt: FIRST_TOUCH_START_AT, ...counts }));
  } catch (error) { console.error("First-touch status query failed:", error.message); }
}
setInterval(logFirstTouchStatus, 60000);
setTimeout(logFirstTouchStatus, 15000);

function firstTouchText(lead) {
  return `Hi ${lead.name || "there"}, thanks for reaching out to Bike Transport South Africa 🇿🇦\n\nI see you already got an estimate from our website 💪\n${[lead.bike_make, lead.bike_model].filter(Boolean).join(" ")}\nRoute: ${lead.pickup} → ${lead.dropoff}${!lead.manual_review && lead.estimated_price ? ` with an estimate of R${lead.estimated_price}` : ""}${lead.urgency ? ` | ${lead.urgency}` : ""}\n\nHow soon do you need transport? Availability and routing change quickly, so this allows me to secure the best rate before slots fill.\n\nThanks, Duane`;
}

async function reconcileUnverifiedFirstTouches() {
  if (!process.env.SHARED_BRIDGE_URL || !client.info) return;
  const rows = db.prepare(`SELECT l.* FROM leads l
    WHERE l.submitted_at>=? AND l.first_touch_sent_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM events e WHERE e.lead_id=l.id AND e.event_type='first_touch_sent' AND e.details LIKE '%"messageId":null%')
      AND NOT EXISTS (SELECT 1 FROM events r WHERE r.lead_id=l.id AND r.event_type IN ('first_touch_receipt_verified','first_touch_receipt_missing','first_touch_receipt_ambiguous'))
    ORDER BY l.id`).all(FIRST_TOUCH_START_AT);
  for (const lead of rows) {
    try {
      const text = firstTouchText(lead);
      const receipt = await bridgeRequest(process.env.SHARED_BRIDGE_URL, "/bridge/outbound-receipt", {
        chatId: `${normalizeZaPhone(lead.phone)}@c.us`, text,
        since: Math.floor((Date.parse(lead.received_at) - 60000) / 1000),
      });
      if (!Number.isInteger(receipt.count)) continue;
      if (receipt.count === 1 && receipt.id) {
        logEvent({ leadId: lead.id, phone: lead.phone, type: "first_touch_receipt_verified", key: `first-touch-receipt-verified-${lead.id}`, details: { messageId: receipt.id } });
        console.log("First-touch receipt verified", JSON.stringify({ leadId: lead.id, messageId: receipt.id }));
      } else if (receipt.count === 0) {
        const key = `lead-first-touch-phone-${lead.phone}-${formatLocalDate(new Date(lead.submitted_at))}`;
        db.prepare("UPDATE leads SET first_touch_sent_at=NULL WHERE id=?").run(lead.id);
        removeAcceptedSend(key);
        logEvent({ leadId: lead.id, phone: lead.phone, type: "first_touch_receipt_missing", key: `first-touch-receipt-missing-${lead.id}` });
        console.log("First-touch released for safe retry", JSON.stringify({ leadId: lead.id }));
      } else {
        logEvent({ leadId: lead.id, phone: lead.phone, type: "first_touch_receipt_ambiguous", key: `first-touch-receipt-ambiguous-${lead.id}`, details: { count: receipt.count } });
        console.error("First-touch receipt ambiguous; not retrying", JSON.stringify({ leadId: lead.id, count: receipt.count }));
      }
    } catch (error) { console.error("First-touch receipt check deferred", JSON.stringify({ leadId: lead.id, error: error.message })); }
  }
}

async function processFirstTouches() {
  if (!client.info) return;
  const rows = selectFirstTouchCandidates(db, FIRST_TOUCH_START_AT, isoNow());
  for (const lead of rows) {
    const key = `lead-first-touch-phone-${lead.phone}-${formatLocalDate(new Date(lead.submitted_at))}`;
    const text = firstTouchText(lead);
    try {
      const out = await sendWhatsApp({ phone: lead.phone, text, idempotencyKey: key });
      if (out.deduplicated) db.prepare("UPDATE leads SET duplicate_suppressed_at=? WHERE id=?").run(isoNow(), lead.id);
      else db.prepare("UPDATE leads SET first_touch_sent_at=? WHERE id=?").run(isoNow(), lead.id);
      logEvent({ leadId: lead.id, phone: lead.phone, type: out.deduplicated ? "first_touch_suppressed" : "first_touch_sent", key: `${key}-event-${lead.id}`, details: out });
      console.log("First-touch dispatch", JSON.stringify({ leadId: lead.id, result: out.deduplicated ? "suppressed" : "sent", messageId: out.messageId || null }));
    } catch (e) {
      if (e.message === "Duplicate outbound suppressed") {
        // A prior send was reserved by the outbound circuit before WhatsApp delivery.
        // Never retry blindly: reconcile against WhatsApp chat history first.
        try {
          const resolvedChatId = await resolveWhatsAppRecipient(client, lead.phone, normalizeZaPhone);
          const receipts = await findExactOutboundReceipts(client, resolvedChatId, text, Date.parse(lead.received_at) - 60000);
          if (receipts.length === 1) {
            db.prepare("UPDATE leads SET first_touch_sent_at=? WHERE id=?").run(isoNow(), lead.id);
            logEvent({ leadId: lead.id, phone: lead.phone, type: "first_touch_reconciled", key: `reconciled-${lead.id}`, details: { messageId: receipts[0] } });
            console.log("First-touch reconciled", JSON.stringify({ leadId: lead.id, messageId: receipts[0] }));
            continue;
          }
        } catch (lookupError) { console.error("First-touch reconciliation failed", JSON.stringify({ leadId: lead.id, error: lookupError.message })); }
      }
      console.error("First-touch dispatch failed", JSON.stringify({ leadId: lead.id, error: e.message }));
      logEvent({ leadId: lead.id, phone: lead.phone, type: "first_touch_failed", key: `first-touch-failed-${lead.id}-${Date.now()}`, details: { error: e.message } });
    }
  }
}

function followupLocation(value) {
  const parts = String(value || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!parts.length) return "";
  const noStreet = parts.filter(p => !/^\d+\s/.test(p) && !/^\d{4}$/.test(p) && !/south africa/i.test(p));
  return noStreet[0] || parts[0];
}

async function processFollowups() {
  if (!client.info) return;
  const cutoff = addHoursIso(isoNow(), -24);
  // Follow-up eligibility is phone-level, not row-level. A repeat enquiry can create
  // more than one lead row for the same customer; any reply after this lead's first
  // touch closes the automated follow-up sequence for every older row on that phone.
  const rows = db.prepare(`SELECT l.* FROM leads l WHERE l.first_touch_sent_at IS NOT NULL AND l.first_touch_sent_at<=? AND l.replied_at IS NULL AND l.followup_sent_at IS NULL AND NOT EXISTS (SELECT 1 FROM leads r WHERE r.phone=l.phone AND r.replied_at IS NOT NULL AND r.replied_at>=l.first_touch_sent_at) ORDER BY l.first_touch_sent_at ASC LIMIT 20`).all(cutoff);
  for (const lead of rows) {
    const key = `lead-24h-followup-${lead.id}`;
    const pickup = followupLocation(lead.pickup);
    const dropoff = followupLocation(lead.dropoff);
    const text = `Hi ${lead.name || "there"}, just checking in on your ${[lead.bike_make, lead.bike_model].filter(Boolean).join(" ")} transport from ${pickup || lead.pickup} to ${dropoff || lead.dropoff}. If you still need it moved, let me know and I’ll check the current route availability and best rate for you.\n\nThanks, Duane`;
    try {
      const out = await sendWhatsApp({ phone: lead.phone, text, idempotencyKey: key });
      db.prepare("UPDATE leads SET followup_sent_at=? WHERE id=?").run(isoNow(), lead.id);
      logEvent({ leadId: lead.id, phone: lead.phone, type: "followup_sent", key: `${key}-event`, details: out });
    } catch (e) { logEvent({ leadId: lead.id, phone: lead.phone, type: "followup_failed", key: `followup-failed-${lead.id}-${Date.now()}`, details: { error: e.message } }); }
  }
}

async function maybeSendDailyReport() {
  if (!client.info || formatLocalTime() !== "06:00") return;
  const reportDate = previousLocalDate();
  if (db.prepare("SELECT 1 FROM report_runs WHERE report_date=?").get(reportDate)) return;
  const [start, end] = localDateBounds(reportDate);
  const m = db.prepare(`SELECT
    COUNT(*) submissions,
    COUNT(DISTINCT phone) unique_leads,
    SUM(first_touch_sent_at IS NOT NULL) first_touch_sent,
    SUM(duplicate_suppressed_at IS NOT NULL) duplicates_suppressed,
    SUM(manual_review=1) manual_review,
    SUM(first_touch_sent_at IS NOT NULL AND replied_at IS NOT NULL AND (followup_sent_at IS NULL OR replied_at < followup_sent_at)) first_touch_responses,
    SUM(followup_sent_at IS NOT NULL) followups_sent,
    SUM(followup_sent_at IS NOT NULL AND replied_at IS NOT NULL AND replied_at >= followup_sent_at) followup_responses,
    SUM(first_touch_sent_at IS NOT NULL AND replied_at IS NOT NULL) workflow_responses
    FROM leads WHERE submitted_at>=? AND submitted_at<?`).get(start, end);
  const firstTouchSent = Number(m.first_touch_sent || 0);
  const firstTouchResponses = Number(m.first_touch_responses || 0);
  const followupsSent = Number(m.followups_sent || 0);
  const followupResponses = Number(m.followup_responses || 0);
  const workflowResponses = Number(m.workflow_responses || 0);
  const firstTouchRate = firstTouchSent ? Math.round((firstTouchResponses / firstTouchSent) * 100) : 0;
  const followupRate = followupsSent ? Math.round((followupResponses / followupsSent) * 100) : 0;
  const workflowRate = firstTouchSent ? Math.round((workflowResponses / firstTouchSent) * 100) : 0;
  const text = `BTSA LEAD REPORT — ${reportDate}\n\nSubmissions: ${m.submissions || 0}\nUnique leads: ${m.unique_leads || 0}\nDuplicate/repeat submissions suppressed: ${m.duplicates_suppressed || 0}\nFirst-touch WhatsApps sent: ${firstTouchSent}\nReplied before 24h follow-up: ${firstTouchResponses}/${firstTouchSent} (${firstTouchRate}%)\n24h follow-ups sent: ${followupsSent}\nReplied after 24h follow-up: ${followupResponses}/${followupsSent} (${followupRate}%)\nTotal workflow responses: ${workflowResponses}/${firstTouchSent} (${workflowRate}%)\nManual-review enquiries: ${m.manual_review || 0}`;
  try {
    await sendWhatsApp({ chatId: REPORT_CHAT_ID, text, idempotencyKey: `lead-daily-report-${reportDate}` });
    db.prepare("INSERT INTO report_runs(report_date,sent_at) VALUES(?,?)").run(reportDate, isoNow());
    logEvent({ type: "daily_report_sent", key: `report-${reportDate}`, details: { reportDate } });
  } catch (e) { console.error("Daily report failed:", e.message); }
}

client.on("qr", qr => { latestQr = qr; console.log("New WhatsApp QR generated. Open /qr to scan it."); });
let startupTimer;
let startupRecoveryAttempts = 0;
let customerReady = false;
let recoveryInProgress = false;
client.on("authenticated", () => {
  latestQr = null;
  console.log("WhatsApp authenticated.");
  if (customerReady || startupTimer) return;
  startupTimer = setTimeout(() => {
    startupTimer = null;
    recoverCustomerSession().catch(error => console.error("072 readiness recovery error:", error.message));
  }, 35000);
  startupTimer.unref();
});
client.on("ready", () => {
  customerReady = true;
  startupRecoveryAttempts = 0;
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
});
client.on("disconnected", () => { customerReady = false; });
async function recoverCustomerSession() {
  if (customerReady || client.info || recoveryInProgress || !client.pupPage || client.pupPage.isClosed()) return;
  recoveryInProgress = true;
  startupRecoveryAttempts++;
  console.warn("072 authenticated but not ready; reloading session", startupRecoveryAttempts);
  try { await client.pupPage.reload({ waitUntil: "domcontentloaded", timeout: 30000 }); }
  catch (error) { console.error("072 readiness reload failed:", error.message); }
  finally { recoveryInProgress = false; }
}
setInterval(() => {
  if (!customerReady && !client.info && !startupTimer && startupRecoveryAttempts < 6) {
    recoverCustomerSession().catch(error => console.error("072 readiness watchdog:", error.message));
  }
}, 90000);
client.on("loading_screen", (percent, message) => console.log("WhatsApp loading:", percent, message));
client.on("change_state", state => console.log("WhatsApp state:", state));
client.on("ready", () => console.log("BTSA Lead WhatsApp service is ready."));
client.on("auth_failure", message => console.error("Authentication failed:", message));
client.on("disconnected", reason => console.log("WhatsApp disconnected:", reason));
if (approvalClient && approvalClient !== client) approvalClient.on("ready", () => console.log("BTSA approval bridge is ready."));

function removeChromiumLocks(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) removeChromiumLocks(full);
    else if (["SingletonLock","SingletonSocket","SingletonCookie"].includes(entry.name)) { try { fs.unlinkSync(full); } catch (_) {} }
  }
}
removeChromiumLocks("/app/.wwebjs_auth");
client.initialize().catch(error=>console.error("Shared transport initialization failed:",error.message));
async function discoverApprovalRoute() {
  if (process.env.SALES_ENABLED !== "true") return;
  if (!approvalClient || approvalClient === client) return;
  try {
    if (!approvalGroupId) {
      const wanted = process.env.SALES_APPROVAL_GROUP_NAME || "BTSA Sales Approvals";
      // The customer (072) session is a member of the approval group and can
      // enumerate chats reliably even when the shared 067 bridge cannot.
      const groups = await client.getChats();
      const found = groups.find(g => String(g.name || "").trim().toLowerCase() === wanted.trim().toLowerCase());
      if (!found) throw new Error(`Approval group not found: ${wanted}`);
      approvalGroupId = found.id._serialized;
      console.log("Discovered sales approval group", approvalGroupId);
    }
    await bridgeRequest(process.env.SHARED_BRIDGE_URL,"/bridge/refresh",{});
    console.log("Sales approval route refreshed");
  } catch (error) { console.error("Approval route discovery will retry:", error.message); }
}
if (approvalClient && approvalClient !== client) approvalClient.initialize().then(discoverApprovalRoute).catch(error=>console.error("Approval transport initialization failed:",error.message));
setInterval(() => { if (!sales.ready()) discoverApprovalRoute(); }, 30000);
setInterval(() => { reconcileUnverifiedFirstTouches().catch(console.error); }, 60000);
setInterval(() => { processFirstTouches().catch(console.error); }, 30000);
setInterval(() => { processFollowups().catch(console.error); }, 300000);
setInterval(() => { sales.processInboundConversations().catch(console.error); }, 2000);
let slaWorkerReportedReady = false;
setInterval(() => {
  if (client.info && process.env.SALES_REASONER_URL && process.env.SALES_AGENT_TOKEN && !slaWorkerReportedReady) {
    slaWorkerReportedReady = true;
    console.log("SLA reminder worker active on WhatsApp");
  }
  sales.processDueFollowups().catch(console.error);
}, 60000);
setInterval(() => { sales.processLeadSequence().catch(console.error); }, 300000);
setInterval(() => { sales.processOrderConfirmations().catch(console.error); }, 60000);
setInterval(() => { maybeSendDailyReport().catch(console.error); }, 60000);


app.post("/bridge/booking-status", auth, async (req, res) => {
  try {
    const phone = normalizeZaPhone(req.body?.phone);
    if (!/^27\d{9}$/.test(phone)) {
      return res.status(400).json({ error: "Valid South African phone required" });
    }

    const reasonerUrl = String(process.env.SALES_REASONER_URL || "").replace(/\/$/, "");
    const token = String(process.env.SALES_AGENT_TOKEN || "");
    if (!reasonerUrl || !token) {
      return res.status(503).json({ error: "Booking status unavailable" });
    }

    const response = await fetch(`${reasonerUrl}/sales/booking-status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ phone }),
      signal: AbortSignal.timeout(30000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.checked !== true || typeof payload?.submitted !== "boolean") {
      return res.status(502).json({ error: "Booking status could not be verified" });
    }

    res.set("Cache-Control", "no-store").json({
      checked: true,
      submitted: payload.submitted,
    });
  } catch (error) {
    console.error("Booking status bridge failed:", error.message);
    res.status(502).json({ error: "Booking status could not be verified" });
  }
});

const PORT = 4000;
app.listen(PORT, () => console.log(`BTSA Lead service listening on ${PORT}; SQLite ${DB_PATH}`));

