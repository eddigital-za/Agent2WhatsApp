"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { isMetaAd } = require("./meta-qualifier-bridge.cjs");

const SLA_LINK = /https?:\/\/(?:www\.)?biketransport\.co\.za\/(?:timestamp|booking-form)(?=[/?#\s]|$)/i;
const REMINDER_TEXT = "Howzit, please complete the booking form I sent so we can save your spot on the trailer and lock in your rate. Rates and availability can change as bookings come in, so if you’re holding off, let me know what you need from me before going ahead 👍🏼";
const DIRECT_CHAT = /^\d+@(?:lid|c\.us)$/;

function wid(value) {
  return value?._serialized || value?.$1 || (typeof value === "string" ? value : value?.user && value?.server ? `${value.user}@${value.server}` : "");
}

function messageId(message) {
  return wid(message?.id) || message?.id?.id || "";
}

function messageText(message) {
  return String(message?.body || message?._data?.body || message?._data?.caption || "").trim();
}

function chatIdFor(message) {
  return wid(message?.fromMe ? (message?.to || message?.id?.remote) : message?.from);
}

function fingerprint(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, 20);
}

function normalizeZaPhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("0027")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `27${digits.slice(1)}`;
  if (digits.length === 9) digits = `27${digits}`;
  return /^27\d{9}$/.test(digits) ? digits : "";
}

function isReminder(text) {
  return /please complete the booking form i sent so we can save your spot/i.test(String(text || ""));
}

function promisedCompletionDue(replies) {
  if (!replies.length) return null;
  let dueAt = null;
  for (let i = 0; i < replies.length; i++) {
    const message = replies[i];
    let body = messageText(message).toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
    const next = replies[i + 1];
    if (next && Number(next.timestamp) - Number(message.timestamp) <= 120 && /^tomorrow\s*\**[.! ]*$/i.test(messageText(next))) {
      body += " tomorrow";
      i++;
    }
    const simplePromise = /^(?:(?:thanks?(?: you)?|okay|ok|yes|sure)[,.! ]+)*(?:i(?:'ll| will) |will )(?:do|fill(?: in| out)?|complete|submit|sign) (?:it(?: in| out)?|(?:the )?(?:booking )?form)(?: (?:in the am|in the morning|tomorrow(?: morning)?|tomo2))+[.! ]*$/i;
    if (!simplePromise.test(body) || !Number.isFinite(Number(message.timestamp))) return false;
    const local = new Date(Number(message.timestamp) * 1000 + 2 * 3600000);
    dueAt = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 2, 7);
  }
  return dueAt;
}

function installMetaSlaFollowup({ client, env = process.env, fetchFn = fetch, clock = Date.now, statePath } = {}) {
  if (!client || !(client instanceof EventEmitter || typeof client.on === "function")) throw new Error("WhatsApp client required");
  const mode = String(env.META_SLA_FOLLOWUP_MODE || "off");
  if (mode !== "live") return () => ({ mode: "off" });

  const file = statePath || env.META_SLA_STATE_FILE || "/app/.wwebjs_auth/meta-sla-followup.json";
  const hours = Math.max(1, Number(env.META_SLA_FOLLOWUP_HOURS || 24));
  const cohort = Date.parse(String(env.META_SLA_COHORT_START || ""));
  const expectedAccount = normalizeZaPhone(env.META_SLA_ACCOUNT_PHONE || "27676260225");
  const statusUrl = String(env.META_SLA_STATUS_URL || "");
  const token = String(env.SHARED_BRIDGE_TOKEN || "");
  const status = { mode: "live", accountVerified: false, bookingStatusVerified: false, pending: 0, sent: 0, cancelled: 0, sendUnknown: 0, errors: 0 };
  let linked = false;
  let processing = false;
  let state = { records: [], metaChats: {}, sends: [] };

  try { state = { ...state, ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch (_) {}
  if (!Array.isArray(state.records)) state.records = [];
  if (!state.metaChats || typeof state.metaChats !== "object") state.metaChats = {};
  if (!Array.isArray(state.sends)) state.sends = [];

  function refreshCounts() {
    status.pending = state.records.filter(row => row.state === "pending").length;
    status.sent = state.records.filter(row => row.state === "sent").length;
    status.cancelled = state.records.filter(row => String(row.state).startsWith("cancelled_")).length;
    status.sendUnknown = state.records.filter(row => row.state === "send_unknown").length;
  }

  function persist() {
    const fresh = clock() - 45 * 86400000;
    state.records = state.records.filter(row => Number(row.createdAt || 0) >= fresh).slice(-500);
    state.sends = state.sends.filter(at => Number(at) >= clock() - 3600000);
    for (const [key, at] of Object.entries(state.metaChats)) if (Number(at) < fresh) delete state.metaChats[key];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    refreshCounts();
  }

  async function verifyAccount() {
    const account = wid(client.info?.wid) || client.info?.wid?.user || "";
    if (normalizeZaPhone(account) === expectedAccount) return true;
    if (!account.endsWith("@lid") || typeof client.getContactLidAndPhone !== "function") return false;
    try {
      const mappings = await client.getContactLidAndPhone([account]);
      return Array.isArray(mappings) && mappings.some(item => normalizeZaPhone(wid(item?.pn) || item?.pn) === expectedAccount);
    } catch (_) { return false; }
  }

  async function resolvePhone(chatId) {
    if (chatId.endsWith("@c.us")) return normalizeZaPhone(chatId);
    if (typeof client.getContactLidAndPhone !== "function") return "";
    const mappings = await client.getContactLidAndPhone([chatId]);
    return normalizeZaPhone(wid(mappings?.[0]?.pn) || mappings?.[0]?.pn);
  }

  async function history(chatId, limit = 100) {
    try {
      const chat = await client.getChatById(chatId);
      const messages = await chat.fetchMessages({ limit });
      if (Array.isArray(messages)) return messages.sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
    } catch (_) {}
    if (!client.pupPage?.evaluate) throw new Error("WhatsApp history unavailable");
    const messages = await client.pupPage.evaluate(async ({ chatId, limit }) => {
      const chat = await window.WWebJS.getChat(chatId, { getAsModel: false });
      return (chat?.msgs?.getModelsArray() || []).slice(-limit).map(item => ({
        fromMe: item.id?.fromMe === true,
        body: String(item.body || item.caption || ""),
        timestamp: Number(item.t),
        id: { _serialized: item.id?._serialized || item.id?.$1 || item.id?.id || "" },
      })).sort((a, b) => a.timestamp - b.timestamp);
    }, { chatId, limit });
    if (!Array.isArray(messages)) throw new Error("WhatsApp history unavailable");
    return messages;
  }

  async function verifiedMetaChat(chatId) {
    const key = fingerprint(chatId);
    if (state.metaChats[key]) return true;
    const messages = await history(chatId, 100);
    const verified = messages.some(item => !item.fromMe && isMetaAd(item._data));
    if (verified) { state.metaChats[key] = clock(); persist(); }
    return verified;
  }

  async function checkBooking(phone) {
    if (!statusUrl || token.length < 32) throw new Error("SLA booking-status checker is not configured");
    const response = await fetchFn(statusUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ phone }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`SLA booking-status HTTP ${response.status}`);
    const result = await response.json();
    if (result?.checked !== true || typeof result?.submitted !== "boolean") throw new Error("SLA booking-status result is unverified");
    return result.submitted;
  }

  function noteInbound(message) {
    if (!linked || message.fromMe) return;
    const chatId = chatIdFor(message);
    if (!DIRECT_CHAT.test(chatId)) return;
    if (isMetaAd(message._data)) {
      state.metaChats[fingerprint(chatId)] = clock();
      persist();
    }
  }

  async function noteOutbound(message) {
    if (!linked || !message.fromMe || !Number.isFinite(cohort)) return;
    const text = messageText(message);
    if (!SLA_LINK.test(text)) return;
    const sentAt = Number(message.timestamp) * 1000;
    if (!Number.isFinite(sentAt) || sentAt < cohort || sentAt < clock() - 10 * 60000) return;
    const chatId = chatIdFor(message);
    const sourceId = messageId(message);
    if (!DIRECT_CHAT.test(chatId) || !sourceId || state.records.some(row => row.sourceId === sourceId)) return;
    if (!(await verifiedMetaChat(chatId))) return;
    const phone = await resolvePhone(chatId);
    if (!phone) throw new Error("Could not resolve customer phone");
    for (const row of state.records) if (row.chatId === chatId && row.state === "pending") row.state = "cancelled_superseded";
    state.records.push({ sourceId, chatId, phone, sourceText: text, sentAt, dueAt: sentAt + hours * 3600000, state: "pending", createdAt: clock(), updatedAt: clock() });
    persist();
    console.log("Meta SLA follow-up armed", { phone: phone.slice(-4), dueAt: new Date(sentAt + hours * 3600000).toISOString() });
  }

  async function processDue() {
    if (processing || !linked) return 0;
    processing = true;
    let processed = 0;
    try {
      for (const row of state.records.filter(item => item.state === "pending" && item.dueAt <= clock()).sort((a, b) => a.dueAt - b.dueAt).slice(0, 5)) {
        try {
          const messages = await history(row.chatId, 100);
          const sourceIndex = messages.findIndex(item => item.fromMe && messageId(item) === row.sourceId);
          if (sourceIndex < 0) throw new Error("Original SLA message is outside verifiable WhatsApp history");
          const later = messages.slice(sourceIndex + 1);
          if (later.some(item => item.fromMe && isReminder(messageText(item)))) { row.state = "cancelled_duplicate"; row.updatedAt = clock(); persist(); continue; }
          if (later.some(item => item.fromMe && SLA_LINK.test(messageText(item)))) { row.state = "cancelled_superseded"; row.updatedAt = clock(); persist(); continue; }
          const replies = later.filter(item => !item.fromMe);
          if (replies.length) {
            const promisedDue = promisedCompletionDue(replies);
            if (promisedDue === false) { row.state = "cancelled_reply"; row.updatedAt = clock(); persist(); continue; }
            if (promisedDue && promisedDue > clock()) { row.dueAt = promisedDue; row.updatedAt = clock(); persist(); continue; }
          }
          if (await checkBooking(row.phone)) { row.state = "cancelled_order"; row.updatedAt = clock(); persist(); continue; }
          state.sends = state.sends.filter(at => at >= clock() - 3600000);
          if (state.sends.length >= 10) throw new Error("Meta SLA hourly circuit limit reached");
          row.state = "sending";
          row.updatedAt = clock();
          state.sends.push(clock());
          persist();
          try {
            const sent = await client.sendMessage(row.chatId, REMINDER_TEXT);
            const receipt = messageId(sent);
            if (!receipt) throw new Error("WhatsApp reminder returned no receipt");
            row.state = "sent";
            row.messageId = receipt;
            row.updatedAt = clock();
            persist();
            processed++;
            console.log("Meta SLA follow-up accepted by WhatsApp", { phone: row.phone.slice(-4) });
          } catch (error) {
            row.state = "send_unknown";
            row.updatedAt = clock();
            row.error = String(error?.message || error).slice(0, 120);
            persist();
            console.error("Meta SLA send outcome unknown; retry blocked", { phone: row.phone.slice(-4) });
          }
        } catch (error) {
          status.errors++;
          row.failures = Number(row.failures || 0) + 1;
          if (row.failures >= 8) {
            row.state = "cancelled_unverifiable";
            row.updatedAt = clock();
            row.error = String(error?.message || error).slice(0, 120);
            persist();
            console.error("Meta SLA follow-up cancelled after repeated unverifiable history", { phone: row.phone.slice(-4) });
            continue;
          }
          row.dueAt = clock() + 15 * 60000;
          row.updatedAt = clock();
          row.error = String(error?.message || error).slice(0, 120);
          persist();
          console.error("Meta SLA follow-up check failed", row.error);
        }
      }
    } finally { processing = false; }
    return processed;
  }

  async function ready() {
    linked = await verifyAccount();
    status.accountVerified = linked;
    if (linked) {
      await checkBooking("27000000000");
      status.bookingStatusVerified = true;
      await processDue();
    }
  }

  client.on("ready", () => void ready().catch(error => { status.errors++; console.error("Meta SLA startup failed", error.message); }));
  client.on("disconnected", () => { linked = false; status.accountVerified = false; status.bookingStatusVerified = false; });
  client.on("message", message => { try { noteInbound(message); } catch (error) { status.errors++; } });
  client.on("message_create", message => { void noteOutbound(message).catch(error => { status.errors++; console.error("Meta SLA link capture failed", error.message); }); });
  const timer = setInterval(() => void processDue().catch(error => { status.errors++; console.error("Meta SLA worker failed", error.message); }), 60000);
  timer.unref?.();
  refreshCounts();
  return () => ({ ...status });
}

module.exports = { installMetaSlaFollowup, SLA_LINK, REMINDER_TEXT, promisedCompletionDue, normalizeZaPhone };
