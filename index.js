try {require("./patch-whatsapp-media-send");} catch(e) {console.error("WhatsApp media compatibility patch unavailable:",e.message);}
const { SharedClient, installIngress } = require("./shared-transport");
const { installBridge } = require("./bridge-server");
const { routeQuoteRequest } = require("./quote-intake.cjs");
const express = require("express");
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const qrcode = require("qrcode-terminal");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

// Create the Express application
const app = express();

// Parse JSON request bodies
app.use(express.json({ limit: "30mb" }));

// Allow cross-origin requests for easier integration
app.use(cors());

// Temporary directory for WhatsApp media files
const MEDIA_DIR = path.join("/tmp", "whatsapp-media");

// Create the media directory if it does not already exist
if (!fs.existsSync(MEDIA_DIR)) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

// Make temporary WhatsApp media publicly accessible
app.use(
  "/media",
  express.static(MEDIA_DIR, {
    fallthrough: false,
    maxAge: "1h",
  })
);

// Initialize the WhatsApp client with LocalAuth so the session is stored locally
const client = process.env.SHARED_BRIDGE_URL ? new SharedClient(process.env.SHARED_BRIDGE_URL) : new Client({
  authStrategy: new LocalAuth({ dataPath: "/app/.wwebjs_auth", clientId: process.env.WHATSAPP_CLIENT_ID || undefined }),
  puppeteer: {
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium",
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  },
});
installIngress(app,client,{directInbound:true,groups:()=>[process.env.ORDER_INTAKE_GROUP_ID].filter(Boolean),controllers:[process.env.ALLOWED_DIRECT_ID||"263311610368253@lid"]});
const sharedBridge = installBridge(app, client, MessageMedia);
let metaQualifierStatus = () => ({mode:"off"});
try {
  metaQualifierStatus = require("./meta-qualifier-bridge.cjs").installMetaQualifier({app,client});
} catch { console.warn("Meta qualifier observer unavailable; existing routing unchanged"); }

let metaSlaFollowupStatus = () => ({mode:"off"});
try {
  metaSlaFollowupStatus = require("./meta-sla-followup.cjs").installMetaSlaFollowup({client});
} catch (error) {
  console.error("Meta SLA follow-up unavailable:", error.message);
}



let latestQr = null;
let gatewayReady=false;
let startupRecoveryUsed=false;
let startupTimer;

app.get("/health", (req, res) => {
  res.json({ok:true,whatsappReady:gatewayReady,ordersAlbumRelease:true,metaQualifier:metaQualifierStatus(),metaSlaFollowup:metaSlaFollowupStatus()});
});

app.get("/qr", (req, res) => {
  if (!latestQr) {
    return res.send(`
      <html>
        <body style="font-family:Arial;text-align:center;padding:40px;">
          <h2>Waiting for WhatsApp QR...</h2>
          <p>Refresh this page in a few seconds.</p>
        </body>
      </html>
    `);
  }

  res.send(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>WhatsApp QR</title>
        <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
      </head>
      <body style="font-family:Arial;text-align:center;padding:40px;">
        <h2>Link WhatsApp</h2>
        <p>WhatsApp → Linked Devices → Link a Device</p>

        <div id="qrcode" style="display:inline-block;margin-top:20px;"></div>

        <script>
          new QRCode(document.getElementById("qrcode"), {
            text: ${JSON.stringify("${latestQr}")},
            width: 320,
            height: 320
          });
        </script>
      </body>
    </html>
  `.replace('"${latestQr}"', JSON.stringify(latestQr)));
});

// Log the QR code to the terminal so it can be scanned from the WhatsApp app
client.on("qr", (qr) => {
  latestQr = qr;
  console.log("New WhatsApp QR generated. Open /qr to scan it.");
});

// Log when the WhatsApp client is ready
client.on("disconnected",()=>{gatewayReady=false;});
client.on("ready", () => {
  gatewayReady=true;
  clearTimeout(startupTimer);
  console.log("WhatsApp Session is Ready and Connected!");
});

// Log when the WhatsApp client is authenticated
client.on("authenticated", () => {
  latestQr = null;
  console.log("WhatsApp Session authenticated successfully!");
  if(!startupRecoveryUsed&&!startupTimer&&client.pupPage){
    startupTimer=setTimeout(async()=>{
      if(gatewayReady||startupRecoveryUsed||!client.pupPage||client.pupPage.isClosed())return;
      startupRecoveryUsed=true;
      console.warn("WhatsApp authenticated without receive readiness; reloading the same saved session once");
      try{await client.pupPage.reload({waitUntil:"domcontentloaded",timeout:30000});}
      catch(e){console.error("WhatsApp startup recovery failed:",e.name);}
    },35000);
    startupTimer.unref();
  }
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
    try {
      const media = await downloadMediaFromEventData(message);
      if (!media?.data) throw new Error("event-data fallback returned no data");
      return media;
    } catch (fallbackError) {
      const isOrdersGroup = message.from === process.env.ORDER_INTAKE_GROUP_ID;
      const isSocialsGroup = message.from === "120363405502858156@g.us" && sharedBridge.hasRoute(message.from);
      if (message.type !== "image" || (!isOrdersGroup && !isSocialsGroup)) throw fallbackError;
      const downloader=require("./orders-photo-download");
      let media;
      try{media=await downloader.downloadPhoto(message._data);}catch(initial){
        const refreshed=await client.pupPage.evaluate((id)=>{
          const collection=window.require("WAWebCollections").Msg;
          const model=collection.getModelsArray().find(x=>x.id?.id===id);
          if(!model)return null;
          const raw=model.attributes||{};
          const read=k=>model[k]??model["__x_"+k]??raw[k];
          let mediaKey=read("mediaKey");
          if(mediaKey instanceof ArrayBuffer)mediaKey=Array.from(new Uint8Array(mediaKey));
          else if(ArrayBuffer.isView(mediaKey))mediaKey=Array.from(mediaKey);
          return {mediaKey,directPath:read("directPath"),clientUrl:read("clientUrl"),deprecatedMms3Url:read("deprecatedMms3Url"),mimetype:read("mimetype"),filename:read("filename")};
        },message.id.id);
        if(!refreshed)throw initial;
        media=await downloader.downloadPhoto(refreshed);
      }
      console.log("Orders photo recovered through authenticated media fallback");
      return media;
    }
  }
}


const {createAlbumCollector,albumContext}=require("./orders-photo-album");
async function forwardOrders(payload){
  const response=await fetch(process.env.ORDER_INTAKE_WEBHOOK_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(45000)});
  if(!response.ok)throw Error("Order intake HTTP "+response.status);
  console.log("Message forwarded to Order Intake successfully");
}
const orderAlbums=createAlbumCollector({send:forwardOrders,legacy:forwardOrders});

// One explicitly selected album can be recovered after a download failure.
let recoveryAttempted=false;
client.on("ready",async()=>{
 const ids=String(process.env.ORDERS_RECOVERY_PHOTO_IDS||"").split(",").filter(Boolean);
 if(recoveryAttempted||ids.length<2||ids.length>12||!process.env.ORDER_INTAKE_WEBHOOK_URL||!process.env.ORDER_INTAKE_GROUP_ID)return;
 recoveryAttempted=true;
 try{
  const group=process.env.ORDER_INTAKE_GROUP_ID;
  if(!ids.every(id=>id.startsWith("false_"+group+"_")))throw Error("Recovery IDs do not belong to Orders");
  console.log("Orders recovery: locating exact image IDs");
  const found=await client.pupPage.evaluate(async (ids)=>{
    const Msg=window.require("WAWebCollections").Msg;
    const out=[];
    for(const serialized of ids){
      const bare=serialized.split("_")[2];
      let m=Msg.getModelsArray().find(x=>x.id?.id===bare);
      if(!m)try{m=(await Msg.getMessagesById([serialized]))?.messages?.find(x=>x.id?.id===bare);}catch{}
      if(!m){out.push(null);continue;}
      const plain=window.WWebJS.getMessageModel(m);
      try{const q=window.require("WAWebQuotedMsgModelUtils").getQuotedMsgObj(m);if(q)plain.recoveryQuote={body:q.body||q.caption,id:q.id?._serialized};}catch{}
      out.push(plain);
    }
    return out;
  },ids);
  const Message=require("whatsapp-web.js/src/structures/Message");
  const parts=found.map(raw=>raw?new Message(client,raw):null);
  if(parts.some(m=>!m||m.from!==group||m.type!=="image"))throw Error("Selected album photos are not all present in WhatsApp history");
  const parents=new Set(parts.map(m=>albumContext(m).parentId));
  if(parents.size!==1||parents.has(""))throw Error("Recovery photos do not share one album");
  const anchor=parts.find(m=>/^collected[.!]?$/i.test(m.body||"")&&m.hasQuotedMsg);
  if(!anchor)throw Error("The selected album has no quoted collection update");
  let quoted=anchor._data?.recoveryQuote;
  if(!quoted?.body)try{quoted=await anchor.getQuotedMessage();}catch{}
  if(!quoted?.body&&anchor._data?.quotedMsg)quoted={body:anchor._data.quotedMsg.body||anchor._data.quotedMsg.caption,id:anchor._data.quotedStanzaID};
  if(!quoted?.body)throw Error("Original booking quote not available");
  console.log("Orders recovery: matched all image IDs and original quote");
  const photos=await Promise.all(parts.map(getInboundMedia));
  if(photos.reduce((n,p)=>n+p.data.length,0)>18000000)throw Error("Recovered album exceeds intake size");
  await forwardOrders({from:group,author:anchor.author,messageId:"recovery-"+[...parents][0],text:anchor.body,hasMedia:true,quotedText:quoted.body,quotedMessageId:quoted.id?._serialized||quoted.id,albumPhotos:photos.map(p=>({type:p.mimetype,data:p.data}))});
  console.log("Orders recovery forwarded:",photos.length,"photos");
 }catch(e){console.error("Orders album recovery held:",e.message);}
});

// Forward incoming WhatsApp messages to Make.com
client.on("message", async (message) => {
  try {
    // Ignore messages sent by this WhatsApp account itself
    if (message.fromMe) return;
    if (await routeQuoteRequest(message, process.env, fetch, async (sender, id) => {
      const mappings = await client.getContactLidAndPhone([sender, id]);
      const serialized = value => value?._serialized || value;
      return mappings.some(({ lid, pn }) => serialized(lid) === sender && serialized(pn) === id);
    })) return;

    // Allowed direct controller
    const ALLOWED_DIRECT_ID =
      process.env.ALLOWED_DIRECT_ID || "263311610368253@lid";

    // Allowed BTSA groups. ALLOWED_GROUP_ID remains the primary Orders group.
    // EXTRA_ALLOWED_GROUP_IDS can contain comma-separated additional BTSA groups.
    const ALLOWED_GROUP_ID = process.env.ALLOWED_GROUP_ID;
    const EXTRA_ALLOWED_GROUP_IDS = String(process.env.EXTRA_ALLOWED_GROUP_IDS || "")
      .split(",").map(v => v.trim()).filter(Boolean);
    const ORDER_INTAKE_GROUP_ID = process.env.ORDER_INTAKE_GROUP_ID || "";
    const allowedGroups = new Set([ALLOWED_GROUP_ID, ORDER_INTAKE_GROUP_ID, ...EXTRA_ALLOWED_GROUP_IDS].filter(Boolean));

    // Check whether this is a group message
    const isGroup = message.from.endsWith("@g.us");

    if (isGroup) {
      if (!allowedGroups.size) {
        console.log("GROUP DETECTED:", message.from);
        return;
      }
      if (!allowedGroups.has(message.from) && !sharedBridge.hasRoute(message.from) && !sharedBridge.pending(message.from)) {
        console.log("Ignored group message from:", message.from);
        return;
      }
    } else {
      // Ignore every direct message except yours
      if (message.from !== ALLOWED_DIRECT_ID) {
        return;
      }
    }

    repairSerializedMessageId(message);
    const orderAlbum=isGroup&&message.from===ORDER_INTAKE_GROUP_ID&&process.env.ORDER_INTAKE_WEBHOOK_URL?albumContext(message):null;
    const payload = {
      from: message.from,
      phone: message.from.replace("@c.us", ""),
      author: message.author || message.from,
      text: message.body || "",
      messageId: message.id?._serialized || "",
      timestamp: message.timestamp,
      type: message.type,
      hasMedia: message.hasMedia,

      // Explicit media fields for easy mapping in Make.com
      mediaType: null,
      mediaFilename: null,
      mediaData: null,
      mediaUrl: null,

      // Keep the existing media object as well
      media: null,

      // Reply/quoted-message context for conversational order lookup.
      quotedText: message._data?.quotedMsg?.body || message._data?.quotedMsg?.caption || null,
      quotedMessageId: message._data?.quotedStanzaID || null,
      quotedAuthor: null,
      quotedFrom: null,
    };

    // Preserve the message being replied to. Failure here must never block
    // the existing WhatsApp/Make workflows.
    if (message.hasQuotedMsg) {
      try {
        const quoted = await message.getQuotedMessage();
        payload.quotedText = quoted?.body || payload.quotedText;
        payload.quotedMessageId = quoted?.id?._serialized || payload.quotedMessageId;
        payload.quotedAuthor = quoted?.author || "";
        payload.quotedFrom = quoted?.from || "";
      } catch (quotedError) {
        console.error("Could not read quoted WhatsApp message:", quotedError?.message || quotedError);
      }
    }

    // Download attached media if present
    if (message.hasMedia) {
      try {
        // Work around current whatsapp-web.js @lid media bug where
        // message.id._serialized may be missing on incoming media.
        if (
          message.id &&
          !message.id._serialized &&
          message.id.fromMe !== undefined &&
          message.id.remote &&
          message.id.id
        ) {
          message.id._serialized =
            `${message.id.fromMe}_${message.id.remote}_${message.id.id}`;

          console.log(
            "Reconstructed WhatsApp message ID for media download:",
            message.id._serialized
          );
        }

        const media = await getInboundMedia(message);

        if (media) {
          // Determine a sensible file extension from the MIME type
          let extension = "bin";

          if (media.mimetype === "image/jpeg") {
            extension = "jpg";
          } else if (media.mimetype === "image/png") {
            extension = "png";
          } else if (media.mimetype === "image/webp") {
            extension = "webp";
          } else if (media.mimetype === "image/gif") {
            extension = "gif";
          } else if (media.mimetype === "video/mp4") {
            extension = "mp4";
          } else if (media.mimetype === "video/quicktime") {
            extension = "mov";
          }

          // WhatsApp often provides no filename for images,
          // so generate one when necessary.
          const generatedFilename =
            `whatsapp-${message.type || "media"}-${message.timestamp}-${Date.now()}.${extension}`;

          const originalFilename =
            media.filename || generatedFilename;

          // Sanitize the filename before writing it to disk
          const finalFilename = path
            .basename(originalFilename)
            .replace(/[^a-zA-Z0-9._-]/g, "_");

          // Convert the WhatsApp Base64 media into the actual file bytes
          const mediaBuffer = Buffer.from(media.data || "", "base64");

          // Save the media temporarily on Railway
          const mediaFilePath = path.join(MEDIA_DIR, finalFilename);

          fs.writeFileSync(mediaFilePath, mediaBuffer);

          // Determine this Railway service's public URL
          const publicBaseUrl =
            process.env.PUBLIC_BASE_URL ||
            (
              process.env.RAILWAY_PUBLIC_DOMAIN
                ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
                : null
            );

          if (publicBaseUrl) {
            payload.mediaUrl =
              `${publicBaseUrl.replace(/\/$/, "")}/media/${encodeURIComponent(finalFilename)}`;
          } else {
            console.error(
              "Could not generate mediaUrl. Set PUBLIC_BASE_URL or ensure RAILWAY_PUBLIC_DOMAIN exists."
            );
          }

          // Populate explicit fields for Make.com
          payload.mediaType = media.mimetype || "";
          payload.mediaFilename = finalFilename;
          payload.mediaData = media.data || "";

          // Preserve the nested media object
          payload.media = {
            mimetype: media.mimetype || "",
            filename: finalFilename,
            data: media.data || "",
            url: payload.mediaUrl,
          };

          console.log(
            "Media downloaded:",
            media.mimetype,
            finalFilename
          );

          console.log(
            "Media saved:",
            mediaFilePath
          );

          console.log(
            "Public media URL:",
            payload.mediaUrl
          );
        } else {
          payload.media = {
            error: "downloadMedia returned no data",
          };

          console.error(
            "Message reported media, but downloadMedia returned nothing"
          );
        }
      } catch (mediaError) {
        payload.media = {
          error: "downloadMedia failed",
          details: mediaError?.message || String(mediaError),
        };

        console.error(
          "Media download failed:",
          mediaError?.message || mediaError
        );
      }
    }

    console.log("Incoming WhatsApp message:", {
      from: payload.from,
      phone: payload.phone,
      text: payload.text,
      messageId: payload.messageId,
      timestamp: payload.timestamp,
      type: payload.type,
      hasMedia: payload.hasMedia,
      mediaType: payload.mediaType,
      mediaFilename: payload.mediaFilename,
      mediaDataPresent: Boolean(payload.mediaData),
      mediaUrl: payload.mediaUrl,
    });

    if (isGroup && sharedBridge.hasRoute(message.from)) {
      await sharedBridge.forward(message.from, payload);
      return;
    }
    // A worker still using its own browser retains ownership until cutover.
    if (isGroup && sharedBridge.pending(message.from)) return;

    // Orders-group messages also feed the dedicated conversational manual-order intake.
    // This is additive: the existing Make/Social handoff remains unchanged.
    if (isGroup && message.from === ORDER_INTAKE_GROUP_ID && process.env.ORDER_INTAKE_WEBHOOK_URL) {
      try {
        if(orderAlbum?.parentId && orderAlbums.accept({...payload,media:null},orderAlbum)) return;
        await forwardOrders(payload);
      } catch (intakeError) {
        console.error("Order intake forwarding failed:", intakeError?.message || intakeError);
      }
    }

    if (!process.env.MAKE_WEBHOOK_URL) {
      console.error("MAKE_WEBHOOK_URL is not configured");
      return;
    }

    const response = await fetch(process.env.MAKE_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.error(
        "Make webhook failed:",
        response.status,
        await response.text()
      );
      return;
    }

    console.log("Message forwarded to Make successfully");
  } catch (error) {
    console.error("Error forwarding WhatsApp message to Make:", error);
  }
});

// Handle connection errors and disconnections gracefully
client.on("auth_failure", (message) => {
  console.error("Authentication failed:", message);
});

client.on("disconnected", (reason) => {
  console.log("WhatsApp client disconnected:", reason);
});

// Protected endpoint to discover WhatsApp group chat IDs for allowlist configuration
app.get("/debug/groups", async (req, res) => {
  try {
    // Check for required token parameter
    const token = req.query.token;
    const expectedToken = process.env.GROUPS_DEBUG_TOKEN;

    if (!expectedToken || token !== expectedToken) {
      return res.status(403).end();
    }

    // Check if WhatsApp session is authenticated
    if (!client.info) {
      return res.status(503).json({ error: "Session not ready" });
    }

    // Fetch all chats and filter for groups only
    const chats = await client.getChats();
    const groups = chats
      .filter((chat) => chat.isGroup)
      .map((chat) => ({
        name: chat.name,
        id: chat.id._serialized,
      }));

    res.status(200).json(groups);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Send a message to a phone number or group via the WhatsApp session
app.post("/send", async (req, res) => {
  try {
    const { phone, chatId, text } = req.body;

    if (!text) {
      return res.status(400).send({ error: "Text is required" });
    }

    // Check if WhatsApp session is authenticated and ready
    if (!client.info) {
      return res.status(503).send({
        error: "WhatsApp session not ready. Scan QR code at /qr endpoint first.",
        ready: false,
      });
    }

    let targetChatId;

    // Support both phone (direct message) and chatId (group or direct) formats
    if (chatId) {
      // Validate chatId format
      if (!chatId.endsWith("@g.us") && !chatId.endsWith("@c.us")) {
        return res.status(400).send({
          error: "Invalid chatId. Must end with @g.us (group) or @c.us (direct).",
        });
      }
      targetChatId = chatId;
    } else if (phone) {
      // Normalize the phone number and format it for WhatsApp Web (direct message)
      targetChatId = `${phone.replace(/\D/g, "")}@c.us`;
    } else {
      return res.status(400).send({
        error: "Either phone or chatId is required",
      });
    }

    // Send the message using the active WhatsApp session
    await client.sendMessage(targetChatId, text);

    res.status(200).send({ success: true, message: "Message sent successfully" });
  } catch (error) {
    console.error("Error sending message:", error);
    res.status(500).send({ error: error.message });
  }
});

// Remove stale Chromium profile locks after Railway restarts
function removeChromiumLocks(dir) {
  if (!fs.existsSync(dir)) return;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      removeChromiumLocks(fullPath);
      continue;
    }

    if (
      entry.name === "SingletonLock" ||
      entry.name === "SingletonSocket" ||
      entry.name === "SingletonCookie"
    ) {
      try {
        fs.unlinkSync(fullPath);
        console.log(`Removed stale Chromium lock: ${fullPath}`);
      } catch (error) {
        console.error(`Could not remove lock ${fullPath}:`, error.message);
      }
    }
  }
}

removeChromiumLocks("/app/.wwebjs_auth");

// Remove temporary WhatsApp media files older than 1 hour
function cleanupOldMediaFiles() {
  try {
    if (!fs.existsSync(MEDIA_DIR)) return;

    const oneHourAgo = Date.now() - 60 * 60 * 1000;

    for (const entry of fs.readdirSync(MEDIA_DIR, { withFileTypes: true })) {
      if (!entry.isFile()) continue;

      const filePath = path.join(MEDIA_DIR, entry.name);

      try {
        const stats = fs.statSync(filePath);

        if (stats.mtimeMs < oneHourAgo) {
          fs.unlinkSync(filePath);
          console.log(`Removed old temporary media file: ${filePath}`);
        }
      } catch (error) {
        console.error(
          `Could not inspect/remove temporary media file ${filePath}:`,
          error.message
        );
      }
    }
  } catch (error) {
    console.error(
      "Temporary media cleanup failed:",
      error.message
    );
  }
}

// Clean temporary media every 15 minutes
setInterval(cleanupOldMediaFiles, 15 * 60 * 1000);

// One-time, read-only contact diagnostic. Logs aggregate counts only.
client.once("ready", async () => {
  try {
    if (typeof client.getContacts !== "function") {
      console.log("Contact diagnostic: unavailable (getContacts unsupported)");
      return;
    }
    const contacts = await client.getContacts();
    const count = term => contacts.filter(c =>
      String(c.name || c.pushname || c.shortName || "").toLowerCase().includes(term)
    ).length;
    console.log("Contact diagnostic:", JSON.stringify({
      status: "success",
      dealer: count("dealer"),
      weBuyCars: count("we buy cars")
    }));
  } catch (error) {
    console.error("Contact diagnostic: failed", error.name || "Error");
  }
});

// Start the WhatsApp client and the Express server
client.initialize().catch(error=>console.error("Bridge initialization failed:",error.message));

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Microservice running on port ${PORT}`);
});

