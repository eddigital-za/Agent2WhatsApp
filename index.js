const { SharedClient, installIngress } = require("./shared-transport");
const express = require("express");
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "30mb", verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
app.use(cors());

const MEDIA_DIR = path.join("/tmp", "whatsapp-media");
const STATE_FILE = "/app/.wwebjs_auth/btsa-social-pending.json";
const PROOF_EVENTS_FILE = "/app/.wwebjs_auth/btsa-social-proof-events.json";
const PUBLISH_WEBHOOK_URL = "https://hook.eu2.make.com/yijj3ssp95599eb7qfbarmogpcbwffdb";
if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
app.use("/media", express.static(MEDIA_DIR, { fallthrough: false, maxAge: "1h" }));

function loadPending() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch (_) { return null; }
}

function savePending(value) {
  try {
    if (value) fs.writeFileSync(STATE_FILE, JSON.stringify(value));
    else if (fs.existsSync(STATE_FILE)) fs.unlinkSync(STATE_FILE);
  } catch (e) {
    console.error("Pending-state write failed:", e.message);
  }
}

function loadProofEvents() {
  try { return new Set(JSON.parse(fs.readFileSync(PROOF_EVENTS_FILE, "utf8"))); } catch (_) { return new Set(); }
}

function rememberProofEvent(eventId) {
  const events = loadProofEvents();
  events.add(eventId);
  fs.writeFileSync(PROOF_EVENTS_FILE, JSON.stringify([...events].slice(-1000)));
}

function validHmac(req) {
  const secret = process.env.AGENT_HANDOFF_SECRET || "";
  const supplied = String(req.get("x-btsa-signature") || "");
  if (!secret || !supplied || !req.rawBody) return false;
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  const a = Buffer.from(supplied); const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function getPublicBaseUrl() {
  return process.env.PUBLIC_BASE_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null);
}

function buildPublicMediaUrl(filename) {
  const publicBaseUrl = getPublicBaseUrl();
  if (!publicBaseUrl || !filename) return null;
  return `${publicBaseUrl.replace(/\/$/, "")}/media/${encodeURIComponent(filename)}`;
}

function extensionForMime(mimetype) {
  const extensions = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
  };
  return extensions[mimetype] || "bin";
}

function ensurePendingImageUrl(pending) {
  if (!pending) return null;

  if (pending.mediaData) {
    const fallbackName = `approved-source-${Date.now()}.${extensionForMime(pending.mediaType || "image/jpeg")}`;
    const filename = path.basename(pending.mediaFilename || fallbackName).replace(/[^a-zA-Z0-9._-]/g, "_");
    const mediaFilePath = path.join(MEDIA_DIR, filename);

    if (!fs.existsSync(mediaFilePath) || fs.statSync(mediaFilePath).size === 0) {
      fs.writeFileSync(mediaFilePath, Buffer.from(pending.mediaData, "base64"));
      console.log("Recreated pending approval media from persistent state:", filename);
    }

    const rebuiltUrl = buildPublicMediaUrl(filename);
    if (rebuiltUrl) return rebuiltUrl;
  }

  return pending.imageUrl || null;
}

function parseApprovalPlatforms(text) {
  const value = String(text || "");
  const selected = [];

  if (/\b(fb|facebook)\b/i.test(value)) selected.push("facebook");
  if (/\b(ig|instagram)\b/i.test(value)) selected.push("instagram");
  if (/\b(gbp|gmb|google business profile|google business|google)\b/i.test(value)) selected.push("gbp");

  return selected.length ? selected : ["facebook", "instagram", "gbp"];
}

const client = process.env.SHARED_BRIDGE_URL ? new SharedClient(process.env.SHARED_BRIDGE_URL) : new Client({
  authStrategy: new LocalAuth({ dataPath: "/app/.wwebjs_auth" }),
  puppeteer: {
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium",
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  },
});
installIngress(app, client);

let latestQr = null;

app.get("/health", (req, res) => {
  res.json({ ok: true, whatsappReady: Boolean(client.info) });
});
app.post("/proof", async (req, res) => {
  try {
    if (!validHmac(req)) return res.status(401).json({ error: "Invalid signature" });
    const event = req.body || {};
    if (event.eventType !== "delivery_proof_received" || !event.eventId) return res.status(400).json({ error: "Invalid proof event" });
    if (loadProofEvents().has(event.eventId)) return res.json({ success: true, deduplicated: true });
    const proof = event.proof || {}; const order = event.order || {}; const privacy = event.privacy || {};
    if (!proof.mediaData || !String(proof.mimeType || "").startsWith("image/")) return res.status(400).json({ error: "Image proof is required" });
    if (!process.env.MAKE_WEBHOOK_URL) return res.status(503).json({ error: "MAKE_WEBHOOK_URL is not configured" });
    const warnings = [privacy.containsFace ? "face visible" : "", privacy.containsNumberPlate ? "number plate visible" : "", privacy.containsAddressOrDocument ? "address or document visible" : "", privacy.note || ""].filter(Boolean).join("; ") || "none detected";
    const context = [
      "DELIVERY PROOF RECEIVED FROM THE SCHEDULING AGENT.",
      `Bike: ${order.bike || "motorcycle"}`,
      `Route: ${order.route || "not supplied"}`,
      `Privacy review: ${warnings}`,
      "Create a BTSA social caption draft for approval. Do not include the SLA number, customer name, exact address, or subcontractor. Flag any privacy concern clearly. Do not publish automatically."
    ].join("\n");
    const safeFilename = path.basename(proof.filename || `${event.eventId}.${extensionForMime(proof.mimeType)}`).replace(/[^a-zA-Z0-9._-]/g, "_");
    const mediaFilePath = path.join(MEDIA_DIR, safeFilename);
    fs.writeFileSync(mediaFilePath, Buffer.from(proof.mediaData, "base64"));
    const mediaUrl = buildPublicMediaUrl(safeFilename);
    if (!mediaUrl) throw new Error("Public media URL is not configured");
    const payload = {
      from: process.env.ALLOWED_GROUP_ID || "scheduling-agent",
      phone: "",
      text: context,
      messageId: event.eventId,
      timestamp: Math.floor(Date.now() / 1000),
      type: "image",
      hasMedia: true,
      mediaType: proof.mimeType,
      mediaFilename: safeFilename,
      mediaData: proof.mediaData,
      mediaUrl,
      media: { mimetype: proof.mimeType, filename: safeFilename, data: proof.mediaData, url: mediaUrl },
      source: "btsa-scheduling-agent",
      orderContext: { bike: order.bike || "", route: order.route || "", stage: proof.stage || "delivery" },
      privacy
    };
    const response = await fetch(process.env.MAKE_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (!response.ok) throw new Error(`Make webhook HTTP ${response.status}: ${await response.text()}`);
    rememberProofEvent(event.eventId);
    console.log("Scheduling proof handed to social draft workflow:", event.eventId);
    res.json({ success: true, deduplicated: false });
  } catch (error) {
    console.error("Scheduling proof intake failed:", error.message);
    res.status(500).json({ error: error.message });
  }
});
app.get("/qr", (req, res) => {
  if (!latestQr) {
    return res.send("<html><body style='font-family:Arial;text-align:center;padding:40px'><h2>Waiting for WhatsApp QR...</h2><p>Refresh this page in a few seconds.</p></body></html>");
  }
  res.send(`<!DOCTYPE html><html><head><title>WhatsApp QR</title><script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script></head><body style="font-family:Arial;text-align:center;padding:40px"><h2>Link WhatsApp</h2><p>WhatsApp → Linked Devices → Link a Device</p><div id="qrcode"></div><script>new QRCode(document.getElementById("qrcode"),{text:${JSON.stringify(latestQr)},width:320,height:320});</script></body></html>`);
});

client.on("qr", qr => {
  latestQr = qr;
  console.log("New WhatsApp QR generated. Open /qr to scan it.");
});
client.on("ready", () => console.log("WhatsApp Session is Ready and Connected!"));
client.on("authenticated", () => {
  latestQr = null;
  console.log("WhatsApp Session authenticated successfully!");
});

function repairSerializedMessageId(message) {
  const id = message?.id;
  if (!id) return null;

  const serialized = id._serialized || id.$1 ||
    (id.fromMe !== undefined && id.remote && id.id
      ? `${id.fromMe}_${id.remote}_${id.id}`
      : null);

  if (serialized && !id._serialized) {
    id._serialized = serialized;
    console.log("Repaired WhatsApp serialized message ID:", serialized);
  }
  return serialized;
}

async function downloadMediaFromEventData(message) {
  const d = message?._data || {};
  const mediaArgs = {
    directPath: d.directPath,
    encFilehash: d.encFilehash,
    filehash: d.filehash,
    mediaKey: d.mediaKey,
    mediaKeyTimestamp: d.mediaKeyTimestamp,
    type: d.type || message.type,
    mimetype: d.mimetype,
    filename: d.filename || null,
  };

  if (!mediaArgs.directPath || !mediaArgs.mediaKey) {
    throw new Error("event media metadata incomplete");
  }

  return await client.pupPage.evaluate(async (args) => {
    const managerModule = window.require("WAWebDownloadManager");
    const manager = managerModule.downloadManager || managerModule;
    const mockQpl = {
      addAnnotations() { return this; },
      addPoint() { return this; },
    };

    const decrypted = await manager.downloadAndMaybeDecrypt({
      directPath: args.directPath,
      encFilehash: args.encFilehash,
      filehash: args.filehash,
      mediaKey: args.mediaKey,
      mediaKeyTimestamp: args.mediaKeyTimestamp,
      type: args.type,
      signal: new AbortController().signal,
      downloadQpl: mockQpl,
    });

    const data = await window.WWebJS.arrayBufferToBase64Async(decrypted);
    return {
      data,
      mimetype: args.mimetype || "application/octet-stream",
      filename: args.filename || null,
    };
  }, mediaArgs);
}

async function getInboundMedia(message) {
  try {
    const media = await message.downloadMedia();
    if (media?.data) return media;
    throw new Error("downloadMedia returned no data");
  } catch (primaryError) {
    console.warn(
      "Standard downloadMedia failed; using event-data fallback:",
      primaryError?.message || String(primaryError)
    );
    const media = await downloadMediaFromEventData(message);
    if (!media?.data) throw new Error("event-data fallback returned no data");
    console.log("Event-data media fallback succeeded");
    return media;
  }
}

async function postJson(url, payload) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return response;
}

client.on("message", async (message) => {
  try {
    if (message.fromMe) return;

    const ALLOWED_DIRECT_ID = process.env.ALLOWED_DIRECT_ID || "263311610368253@lid";
    const ALLOWED_GROUP_ID = process.env.ALLOWED_GROUP_ID;
    const EXTRA_ALLOWED_GROUP_IDS = String(process.env.EXTRA_ALLOWED_GROUP_IDS || "")
      .split(",").map(v => v.trim()).filter(Boolean);
    const allowedGroups = new Set([ALLOWED_GROUP_ID, ...EXTRA_ALLOWED_GROUP_IDS].filter(Boolean));
    const isGroup = message.from.endsWith("@g.us");

    if (isGroup) {
      if (!allowedGroups.size) {
        console.log("GROUP DETECTED:", message.from);
        return;
      }
      if (!allowedGroups.has(message.from)) return;
    } else if (message.from !== ALLOWED_DIRECT_ID) {
      return;
    }

    const incomingText = (message.body || "").trim();
    const command = incomingText.toLowerCase();
    const pending = loadPending();

    if (!message.hasMedia && pending?.chatId === message.from && /^(approve|approved|post|publish)(?=\s|[,:.!]|$)/i.test(command)) {
      if (pending.status === "publishing") {
        console.log("Duplicate approval ignored while publishing is already in progress");
        await client.sendMessage(message.from, "Publishing is already in progress.");
        return;
      }

      console.log("Approval received for pending social draft");
      const platforms = parseApprovalPlatforms(incomingText);
      const imageUrl = ensurePendingImageUrl(pending);
      if (!imageUrl) throw new Error("No approved image is available for publishing");

      savePending({ ...pending, status: "publishing", selectedPlatforms: platforms, imageUrl });

      try {
        await postJson(PUBLISH_WEBHOOK_URL, {
          action: "approve",
          chatId: message.from,
          caption: pending.caption,
          imageUrl,
          mediaType: pending.mediaType || "image/jpeg",
          originalContext: pending.originalContext || "",
          draftCreatedAt: pending.createdAt || null,
          platforms,
        });
        savePending(null);
        console.log("Approved social draft handed to publishing workflow:", platforms.join(", "));
      } catch (publishError) {
        savePending({ ...pending, status: "pending", imageUrl });
        throw publishError;
      }
      return;
    }

    const explicitEdit = /^(edit|change|revise|rewrite)(:|\s|$)/i.test(command);
    const naturalEdit = /^(?:please\s+)?(?:remove|drop|replace|shorten|reword|split|break up|make it|add|ad(?=\s+(?:a\s+|an\s+|the\s+)?(?:relevant\s+)?(?:buy[ /-]*sell\s+)?(?:cta|call to action)\b)|keep|use|no more)\b/i.test(command);
    if (!message.hasMedia && pending?.chatId === message.from && (explicitEdit || naturalEdit)) {
      if (pending.status === "publishing") {
        await client.sendMessage(message.from, "Publishing is already in progress, so this draft can no longer be edited.");
        return;
      }

      const editInstruction = explicitEdit
        ? incomingText.replace(/^(edit|change|revise|rewrite)\s*:?\s*/i, "").trim()
        : incomingText;

      if (!editInstruction) {
        await client.sendMessage(
          message.from,
          "Send the change after EDIT, for example: EDIT: remove the model name"
        );
        return;
      }

      console.log("Edit received for pending social draft");
      const imageUrl = ensurePendingImageUrl(pending);
      if (!imageUrl || (!pending.mediaData && pending.mediaFilename && !fs.existsSync(path.join(MEDIA_DIR, path.basename(pending.mediaFilename))))) {
        await client.sendMessage(message.from, "Please resend the original photo with your caption instructions so I can revise the draft.");
        return;
      }
      const editPayload = {
        from: message.from,
        phone: message.from.replace("@c.us", ""),
        text: `EDIT REQUEST: ${editInstruction}\nCURRENT DRAFT: ${pending.caption}\nORIGINAL CONTEXT: ${pending.originalContext || ""}`,
        messageId: repairSerializedMessageId(message) || "",
        timestamp: message.timestamp,
        type: "image",
        hasMedia: true,
        mediaType: pending.mediaType || "image/jpeg",
        mediaFilename: pending.mediaFilename || "approved-source.jpg",
        mediaData: pending.mediaData || null,
        mediaUrl: imageUrl,
        media: {
          mimetype: pending.mediaType || "image/jpeg",
          filename: pending.mediaFilename || "approved-source.jpg",
          data: pending.mediaData || "",
          url: imageUrl,
        },
      };

      if (!process.env.MAKE_WEBHOOK_URL) {
        throw new Error("MAKE_WEBHOOK_URL is not configured");
      }
      await postJson(process.env.MAKE_WEBHOOK_URL, editPayload);
      return;
    }

    const repairedId = repairSerializedMessageId(message);
    const payload = {
      from: message.from,
      phone: message.from.replace("@c.us", ""),
      text: message.body || "",
      messageId: repairedId || "",
      timestamp: message.timestamp,
      type: message.type,
      hasMedia: message.hasMedia,
      mediaType: null,
      mediaFilename: null,
      mediaData: null,
      mediaUrl: null,
      media: null,
    };

    if (message.hasMedia) {
      try {
        const media = await getInboundMedia(message);
        const extension = extensionForMime(media.mimetype);
        const generatedFilename = `whatsapp-${message.type || "media"}-${message.timestamp}-${Date.now()}.${extension}`;
        const finalFilename = path.basename(media.filename || generatedFilename)
          .replace(/[^a-zA-Z0-9._-]/g, "_");
        const mediaFilePath = path.join(MEDIA_DIR, finalFilename);

        fs.writeFileSync(mediaFilePath, Buffer.from(media.data || "", "base64"));
        payload.mediaUrl = buildPublicMediaUrl(finalFilename);
        payload.mediaType = media.mimetype || "";
        payload.mediaFilename = finalFilename;
        payload.mediaData = media.data || "";
        payload.media = {
          mimetype: media.mimetype || "",
          filename: finalFilename,
          data: media.data || "",
          url: payload.mediaUrl,
        };

        console.log("Media downloaded:", media.mimetype, finalFilename);
        console.log("Public media URL:", payload.mediaUrl);
      } catch (mediaError) {
        payload.media = {
          error: "downloadMedia failed",
          details: mediaError?.message || String(mediaError),
        };
        console.error(
          "Media download failed after fallback:",
          mediaError?.message || mediaError
        );
      }
    }

    console.log("Incoming WhatsApp message:", {
      from: payload.from,
      text: payload.text,
      messageId: payload.messageId,
      type: payload.type,
      hasMedia: payload.hasMedia,
      mediaType: payload.mediaType,
      mediaFilename: payload.mediaFilename,
      mediaDataPresent: Boolean(payload.mediaData),
      mediaUrl: payload.mediaUrl,
    });

    if (!process.env.MAKE_WEBHOOK_URL) {
      return console.error("MAKE_WEBHOOK_URL is not configured");
    }

    const response = await fetch(process.env.MAKE_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      return console.error("Make webhook failed:", response.status, await response.text());
    }
    console.log("Message forwarded to Make successfully");
  } catch (error) {
    console.error("Error forwarding WhatsApp message to Make:", error);
  }
});

client.on("auth_failure", message => console.error("Authentication failed:", message));
client.on("disconnected", reason => console.log("WhatsApp client disconnected:", reason));

app.post("/send", async (req, res) => {
  try {
    const {
      phone,
      chatId,
      text,
      imageUrl,
      mediaUrl,
      mediaType,
      mediaFilename,
      mediaData,
      originalContext,
      saveDraft,
      sendImage,
    } = req.body;

    if (!text) return res.status(400).send({ error: "Text is required" });
    if (!client.info) {
      return res.status(503).send({ error: "WhatsApp session not ready", ready: false });
    }

    let targetChatId;
    if (chatId) targetChatId = chatId;
    else if (phone) targetChatId = `${phone.replace(/\D/g, "")}@c.us`;
    else return res.status(400).send({ error: "Either phone or chatId is required" });

    const finalImageUrl = imageUrl || mediaUrl || null;
    const outgoingText = saveDraft ? text.replace(/\s*—\s*/g, ", ") : text;

    if (saveDraft || finalImageUrl) {
      const sourceFilename = mediaFilename && path.basename(mediaFilename);
      const sourceFile = sourceFilename && path.join(MEDIA_DIR, sourceFilename);
      const storedMedia = mediaData || (sourceFile && buildPublicMediaUrl(sourceFilename) === finalImageUrl && fs.existsSync(sourceFile)
        ? fs.readFileSync(sourceFile).toString("base64")
        : null);
      savePending({
        chatId: targetChatId,
        caption: outgoingText,
        imageUrl: finalImageUrl,
        mediaType: mediaType || "image/jpeg",
        mediaFilename: mediaFilename || null,
        mediaData: storedMedia,
        originalContext: originalContext || "",
        createdAt: new Date().toISOString(),
        status: "pending",
      });
      console.log("Pending social draft saved for approval");
    }

    if (sendImage && finalImageUrl) {
      const media = await MessageMedia.fromUrl(finalImageUrl, { unsafeMime: true });
      await client.sendMessage(targetChatId, media, { caption: outgoingText });
    } else {
      await client.sendMessage(targetChatId, outgoingText);
    }

    res.status(200).send({ success: true });
  } catch (error) {
    res.status(500).send({ error: error.message });
  }
});

function removeChromiumLocks(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removeChromiumLocks(fullPath);
      continue;
    }
    if (["SingletonLock", "SingletonSocket", "SingletonCookie"].includes(entry.name)) {
      try { fs.unlinkSync(fullPath); } catch (_) {}
    }
  }
}

removeChromiumLocks("/app/.wwebjs_auth");
client.initialize().catch(error => console.error("WhatsApp initialization failed:", error.message));

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Microservice running on port ${PORT}`));
