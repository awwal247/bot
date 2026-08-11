/**
 * WhatsApp PRO Bot — always-on Baileys worker + REST control API.
 *
 * Login uses a PAIRING CODE (no QR scanning):
 *   POST /api/pair { phone: "2348012345678" }  ->  { pairingCode: "ABCD-EFGH" }
 *   Enter it in WhatsApp > Linked devices > Link with phone number.
 *
 * Credentials are written to SESSION_DIR and reused on every restart, so the
 * bot stays linked "forever" until you unlink the device from your phone.
 */

import fs from "node:fs";
import path from "node:path";
import express from "express";
import cors from "cors";
import pino from "pino";
import { Boom } from "@hapi/boom";
import baileys from "@whiskeysockets/baileys";

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  jidNormalizedUser,
  proto,
} = baileys;

/* ------------------------------------------------------------------ config */

const PORT = Number(process.env.PORT || 3000);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const SESSION_DIR = process.env.SESSION_DIR || "./auth";
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
const SETTINGS_FILE = path.join(SESSION_DIR, "..", "bot-settings.json");

if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 16) {
  console.error(
    "[fatal] ADMIN_TOKEN is missing or too short. Set a long random value (openssl rand -hex 24).",
  );
  process.exit(1);
}

fs.mkdirSync(SESSION_DIR, { recursive: true });

const DEFAULT_FEATURES = {
  autoviewStatus: false,
  antidelete: false,
  autolikeStatus: false,
  alwaysOnline: false,
  fakeTyping: false,
  fakeRecording: false,
  autoRead: false,
  autoReact: false,
  chatbot: false,
  anticall: false,
  autoBio: false,
  antitag: false,
};

const DEFAULT_SETTINGS = {
  autoReactEmoji: "💚",
  chatbotPrompt:
    "You are the owner's friendly WhatsApp assistant. Reply briefly (max 2 sentences) and let them know the owner will get back soon.",
  bioText: "⚡ Powered by WhatsApp PRO • {time}",
  presence: "available",
};

function loadPersisted() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    return {
      features: { ...DEFAULT_FEATURES, ...(raw.features || {}) },
      settings: { ...DEFAULT_SETTINGS, ...(raw.settings || {}) },
    };
  } catch {
    return { features: { ...DEFAULT_FEATURES }, settings: { ...DEFAULT_SETTINGS } };
  }
}

const state = {
  ...loadPersisted(),
  connState: "closed",
  phone: null,
  pairingCode: null,
  startedAt: Date.now(),
};

function persist() {
  try {
    fs.writeFileSync(
      SETTINGS_FILE,
      JSON.stringify({ features: state.features, settings: state.settings }, null, 2),
    );
  } catch (err) {
    log("warn", `Could not persist settings: ${err.message}`);
  }
}

/* --------------------------------------------------------------------- log */

const logs = [];
function log(level, message) {
  const entry = { at: Date.now(), level, message };
  logs.push(entry);
  if (logs.length > 300) logs.shift();
  console.log(`[${level}] ${message}`);
}

/* ------------------------------------------------------------ message cache */

// Used by antidelete: keep the last N messages in memory keyed by message id.
const messageCache = new Map();
const CACHE_LIMIT = 1500;

function cacheMessage(key, msg) {
  if (!key?.id) return;
  if (messageCache.size >= CACHE_LIMIT) {
    messageCache.delete(messageCache.keys().next().value);
  }
  messageCache.set(key.id, { key, msg, at: Date.now() });
}

function extractText(msg) {
  if (!msg) return "";
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    ""
  );
}

/* ------------------------------------------------------------------- AI api */

async function aiReply(userText) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  const base = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: state.settings.chatbotPrompt },
          { role: "user", content: userText.slice(0, 2000) },
        ],
        max_tokens: 200,
      }),
    });
    if (!res.ok) {
      log("warn", `AI request failed [${res.status}]: ${await res.text()}`);
      return null;
    }
    const data = await res.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    log("warn", `AI request error: ${err.message}`);
    return null;
  }
}

/* --------------------------------------------------------------- WA socket */

let sock = null;
let pendingPairPhone = null;
let presenceTimer = null;
let bioTimer = null;
let reconnectAttempts = 0;

async function startSock() {
  const { state: authState, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: authState,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false, // pairing code only — no QR needed
    browser: Browsers.macOS("Desktop"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: true,
  });

  state.connState = authState.creds.registered ? "connecting" : "pairing";

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !authState.creds.registered && pendingPairPhone) {
      // Request the 8-character pairing code instead of showing a QR.
      try {
        const code = await sock.requestPairingCode(pendingPairPhone);
        state.pairingCode = code?.match(/.{1,4}/g)?.join("-") || code;
        state.connState = "pairing";
        log("info", `Pairing code ready: ${state.pairingCode}`);
      } catch (err) {
        log("error", `Could not request pairing code: ${err.message}`);
      }
      pendingPairPhone = null;
    }

    if (connection === "open") {
      reconnectAttempts = 0;
      state.connState = "open";
      state.pairingCode = null;
      state.phone = jidNormalizedUser(sock.user?.id || "").split("@")[0] || null;
      log("info", `Connected as ${state.phone}`);
      applyPresenceLoop();
      applyBioLoop();
    }

    if (connection === "close") {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      state.connState = "closed";
      clearInterval(presenceTimer);
      clearInterval(bioTimer);

      if (loggedOut) {
        log("warn", "Device was unlinked from WhatsApp. Pair again to reconnect.");
        fs.rmSync(SESSION_DIR, { recursive: true, force: true });
        fs.mkdirSync(SESSION_DIR, { recursive: true });
        state.phone = null;
        setTimeout(() => startSock().catch((e) => log("error", e.message)), 2000);
        return;
      }

      reconnectAttempts += 1;
      const delay = Math.min(30000, 2000 * reconnectAttempts);
      log("warn", `Disconnected (${statusCode}). Reconnecting in ${delay / 1000}s…`);
      setTimeout(() => startSock().catch((e) => log("error", e.message)), delay);
    }
  });

  /* ---------------------------------------------------------- anticall */
  sock.ev.on("call", async (calls) => {
    if (!state.features.anticall) return;
    for (const call of calls) {
      if (call.status !== "offer") continue;
      try {
        await sock.rejectCall(call.id, call.from);
        log("info", `Rejected call from ${call.from}`);
      } catch (err) {
        log("warn", `Could not reject call: ${err.message}`);
      }
    }
  });

  /* --------------------------------------------------- incoming messages */
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const m of messages) {
      try {
        await handleMessage(m);
      } catch (err) {
        log("error", `Message handler failed: ${err.message}`);
      }
    }
  });

  /* --------------------------------------- antidelete (revoked messages) */
  sock.ev.on("messages.update", async (updates) => {
    if (!state.features.antidelete) return;
    for (const u of updates) {
      const isRevoke =
        u.update?.message === null ||
        u.update?.messageStubType === proto.WebMessageInfo.StubType.REVOKE;
      if (!isRevoke) continue;
      const cached = messageCache.get(u.key?.id);
      if (!cached) continue;
      const text = extractText(cached.msg.message) || "[media message]";
      const from = cached.key.participant || cached.key.remoteJid;
      const self = jidNormalizedUser(sock.user?.id || "");
      await sock.sendMessage(self, {
        text:
          `🗑️ *ANTIDELETE*\n\n` +
          `*From:* ${String(from).split("@")[0]}\n` +
          `*Chat:* ${String(cached.key.remoteJid).split("@")[0]}\n\n` +
          `${text}`,
      });
      log("info", `Recovered a deleted message from ${String(from).split("@")[0]}`);
    }
  });

  return sock;
}

async function handleMessage(m) {
  const jid = m.key?.remoteJid;
  if (!jid) return;
  const isStatus = jid === "status@broadcast";
  const fromMe = m.key.fromMe;

  if (!fromMe) cacheMessage(m.key, m);

  /* ------------------------------------------------------- status stuff */
  if (isStatus) {
    if (state.features.autoviewStatus) {
      await sock.readMessages([m.key]).catch(() => {});
    }
    if (state.features.autolikeStatus) {
      await sock
        .sendMessage(
          "status@broadcast",
          { react: { text: "💚", key: m.key } },
          { statusJidList: [m.key.participant].filter(Boolean) },
        )
        .catch(() => {});
    }
    return;
  }

  if (fromMe) return;

  const isGroup = jid.endsWith("@g.us");
  const text = extractText(m.message);
  const self = jidNormalizedUser(sock.user?.id || "");
  const mentions = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  const taggedMe = mentions.includes(self);

  /* ------------------------------------------------------------ antitag */
  if (state.features.antitag && isGroup && taggedMe) {
    await sock.chatModify({ mute: 8 * 60 * 60 * 1000 }, jid).catch(() => {});
    log("info", `Antitag: muted ${jid} for 8h after a group tag`);
    return;
  }

  /* ---------------------------------------------------------- auto read */
  if (state.features.autoRead) {
    await sock.readMessages([m.key]).catch(() => {});
  }

  /* --------------------------------------------------------- auto react */
  if (state.features.autoReact && !isGroup) {
    await sock
      .sendMessage(jid, { react: { text: state.settings.autoReactEmoji, key: m.key } })
      .catch(() => {});
  }

  /* -------------------------------------------- fake typing / recording */
  if (state.features.fakeTyping || state.features.fakeRecording) {
    const kind = state.features.fakeRecording ? "recording" : "composing";
    await sock.sendPresenceUpdate(kind, jid).catch(() => {});
    setTimeout(() => sock?.sendPresenceUpdate("paused", jid).catch(() => {}), 4000);
  }

  /* ------------------------------------------------------------ chatbot */
  if (state.features.chatbot && !isGroup && text) {
    const reply = await aiReply(text);
    if (reply) {
      await sock.sendMessage(jid, { text: reply }, { quoted: m }).catch(() => {});
      log("info", `Chatbot replied to ${jid.split("@")[0]}`);
    }
  }
}

/* -------------------------------------------------- always online / autobio */

function applyPresenceLoop() {
  clearInterval(presenceTimer);
  presenceTimer = setInterval(() => {
    if (!sock || state.connState !== "open") return;
    if (state.features.alwaysOnline) {
      sock.sendPresenceUpdate("available").catch(() => {});
    }
  }, 30_000);
}

function applyBioLoop() {
  clearInterval(bioTimer);
  bioTimer = setInterval(() => {
    if (!sock || state.connState !== "open" || !state.features.autoBio) return;
    const bio = state.settings.bioText.replace(
      "{time}",
      new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
    );
    sock.updateProfileStatus(bio.slice(0, 139)).catch(() => {});
  }, 5 * 60_000);
}

/* --------------------------------------------------------------- REST API */

const app = express();
app.use(express.json());
app.use(
  cors({
    origin: CORS_ORIGIN === "*" ? true : CORS_ORIGIN.split(",").map((o) => o.trim()),
    allowedHeaders: ["Content-Type", "x-admin-token"],
  }),
);

app.get("/", (_req, res) => res.json({ ok: true, service: "whatsapp-pro-bot" }));
app.get("/health", (_req, res) => res.json({ ok: true, state: state.connState }));

app.use("/api", (req, res, next) => {
  if (req.get("x-admin-token") !== ADMIN_TOKEN) {
    return res.status(401).json({ error: "Invalid admin token" });
  }
  next();
});

app.get("/api/status", (_req, res) => {
  res.json({
    connected: state.connState === "open",
    state: state.connState,
    phone: state.phone,
    pairingCode: state.pairingCode,
    uptimeSeconds: Math.floor((Date.now() - state.startedAt) / 1000),
    features: state.features,
    settings: state.settings,
  });
});

app.get("/api/logs", (_req, res) => res.json({ logs: logs.slice(-120).reverse() }));

app.post("/api/pair", async (req, res) => {
  const phone = String(req.body?.phone || "").replace(/[^0-9]/g, "");
  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({ error: "Enter your full number in international format, digits only." });
  }
  if (state.connState === "open") {
    return res.status(409).json({ error: "Already linked. Log out first to pair a new number." });
  }
  try {
    if (!sock) await startSock();
    // requestPairingCode must run on a fresh, unregistered socket
    const code = await sock.requestPairingCode(phone);
    state.pairingCode = code?.match(/.{1,4}/g)?.join("-") || code;
    state.connState = "pairing";
    log("info", `Pairing code generated for +${phone}`);
    res.json({ pairingCode: state.pairingCode });
  } catch (err) {
    pendingPairPhone = phone;
    log("error", `Pairing failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/logout", async (_req, res) => {
  try {
    await sock?.logout().catch(() => {});
  } finally {
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    state.phone = null;
    state.pairingCode = null;
    state.connState = "closed";
    log("warn", "Logged out and cleared the session.");
    setTimeout(() => startSock().catch((e) => log("error", e.message)), 1500);
  }
  res.json({ ok: true });
});

app.post("/api/features", (req, res) => {
  for (const [k, v] of Object.entries(req.body || {})) {
    if (k in state.features && typeof v === "boolean") state.features[k] = v;
  }
  persist();
  log("info", `Features updated: ${Object.keys(req.body || {}).join(", ")}`);
  res.json({ features: state.features });
});

app.post("/api/settings", (req, res) => {
  const b = req.body || {};
  if (typeof b.autoReactEmoji === "string") state.settings.autoReactEmoji = b.autoReactEmoji.slice(0, 8);
  if (typeof b.chatbotPrompt === "string") state.settings.chatbotPrompt = b.chatbotPrompt.slice(0, 1000);
  if (typeof b.bioText === "string") state.settings.bioText = b.bioText.slice(0, 139);
  if (["available", "composing", "recording", "unavailable"].includes(b.presence)) {
    state.settings.presence = b.presence;
  }
  persist();
  res.json({ settings: state.settings });
});

app.listen(PORT, () => log("info", `Control API listening on :${PORT}`));

startSock().catch((err) => log("error", `Startup failed: ${err.message}`));

process.on("uncaughtException", (err) => log("error", `Uncaught: ${err.message}`));
process.on("unhandledRejection", (err) => log("error", `Unhandled: ${err}`));
