import express from "express";
import crypto from "crypto";
import QRCode from "qrcode";
import { BakongKHQR, khqrData, IndividualInfo } from "bakong-khqr";

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Basic security headers
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

app.use(express.json({ limit: "64kb" }));

// Catch malformed / oversized JSON without dumping stack traces
app.use((err, req, res, next) => {
  if (err?.type === "entity.too.large") {
    console.log(`Payload too large blocked on ${req.method} ${req.originalUrl}`);
    return res.status(413).json({ error: "Payload too large." });
  }
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    console.log(`Bad JSON blocked on ${req.method} ${req.originalUrl}`);
    return res.status(400).json({ error: "Invalid JSON body." });
  }
  next(err);
});

app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const BAKONG_ACCOUNT_ID = (process.env.BAKONG_ACCOUNT_ID || "").trim();
const BAKONG_MERCHANT_NAME = (process.env.BAKONG_MERCHANT_NAME || "ReachDawg").trim();
const BAKONG_API_TOKEN = (process.env.BAKONG_API_TOKEN || process.env.BAKONG_AIP || "").trim();
const BAKONG_API_URL = (process.env.BAKONG_API_URL || "https://api-bakong.nbc.gov.kh").replace(/\/+$/, "");
const ADMIN_CONFIRM_SECRET = (process.env.ADMIN_CONFIRM_SECRET || "").trim();

const BOT_STATUS_URL = (
  process.env.BOT_STATUS_URL ||
  "https://discord-rich-presence-production.up.railway.app/bot-status"
).trim();
const BOT_STATUS_SECRET = (process.env.BOT_STATUS_SECRET || "").trim();

const DISCORD_PAID_WEBHOOK_URL = (process.env.DISCORD_PAID_WEBHOOK_URL || "").trim();
const DISCORD_LOG_WEBHOOK_URL = (process.env.DISCORD_LOG_WEBHOOK_URL || "").trim();

const BANK_CODES = {
  aclb: "ACLEDA",
  wing: "Wing Bank",
  aba: "ABA Bank",
  devb: "Bakong / Dev Bank",
  amkb: "AMK",
  sath: "Sathapana",
  prnc: "Prince Bank",
  cana: "Canadia Bank"
};

const MAX_DONATIONS = 2000;
const donations = new Map();
let logQueue = Promise.resolve();

const KHQR_COOLDOWN_MS = Number(process.env.KHQR_COOLDOWN_MS || 30_000);
const KHQR_REUSE_WINDOW_MS = Number(process.env.KHQR_REUSE_WINDOW_MS || 2 * 60 * 1000);
const donateCooldownByIp = new Map();

// Lightweight in-memory rate limiter for /api/* (no extra package needed)
const API_RATE_WINDOW_MS = 60 * 1000;
const API_RATE_MAX = 30; // max 30 requests per IP per minute
const apiRateHits = new Map();

const BAKONG_DAILY_LIMIT = 100;
const MAX_DAILY_BAKONG_CHECKS = 95;
const CHECK_CACHE_MS = 15_000;

let dailyCheckCount = 0;
let dailyCheckDay = new Date().toISOString().slice(0, 10);
let bakongQuotaBlockedUntil = 0;
let lastQuotaWebhookAt = 0;
const inflightChecks = new Map();

let cachedBotStatus = null;
let cachedBotStatusAt = 0;

function getClientIp(req) {
  const xf = req.get("x-forwarded-for");
  if (typeof xf === "string" && xf.length > 0) return xf.split(",")[0].trim();
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function apiRateLimit(req, res, next) {
  const ip = getClientIp(req);
  const now = Date.now();
  let entry = apiRateHits.get(ip);

  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + API_RATE_WINDOW_MS };
    apiRateHits.set(ip, entry);
  }

  entry.count += 1;
  if (entry.count > API_RATE_MAX) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    res.setHeader("Retry-After", String(retryAfterSec));
    return res.status(429).json({ error: "Too many requests. Slow down.", retryAfterSec });
  }
  next();
}

app.use("/api/", apiRateLimit);

function syncQuotaDay() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dailyCheckDay) {
    dailyCheckDay = today;
    dailyCheckCount = 0;
    bakongQuotaBlockedUntil = 0;
    lastQuotaWebhookAt = 0;
  }
}

function canCallBakong() {
  syncQuotaDay();
  if (Date.now() < bakongQuotaBlockedUntil) return false;
  return dailyCheckCount < MAX_DAILY_BAKONG_CHECKS;
}

function blockBakongUntilNextUtcMidnight() {
  const now = new Date();
  bakongQuotaBlockedUntil = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

function cleanupDonations() {
  const now = Date.now();
  for (const [key, rec] of donations.entries()) {
    if (now > rec.expiresAt + 30 * 60 * 1000) donations.delete(key);
  }
  while (donations.size > MAX_DONATIONS) {
    const oldestKey = donations.keys().next().value;
    if (!oldestKey) break;
    donations.delete(oldestKey);
  }
  for (const [ip, entry] of donateCooldownByIp.entries()) {
    if (now > Math.max(entry.expiresAt || 0, (entry.lastAt || 0) + KHQR_REUSE_WINDOW_MS)) {
      donateCooldownByIp.delete(ip);
    }
  }
  for (const [ip, entry] of apiRateHits.entries()) {
    if (now > entry.resetAt) apiRateHits.delete(ip);
  }
}

setInterval(cleanupDonations, 5 * 60 * 1000).unref();

function enqueueWebhook(url, payload) {
  if (!url) return;
  logQueue = logQueue
    .then(() =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      })
    )
    .catch(() => {});
}

function sendRailwayLog(level, title, details = {}) {
  const colorMap = { info: 0x38bdf8, warn: 0xf59e0b, error: 0xef4444 };
  const iconMap = { info: "🛰️", warn: "⚠️", error: "🛑" };
  const formatted = Object.entries(details)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `• **${k}:** \`${String(v).slice(0, 120)}\``)
    .join("\n");

  enqueueWebhook(DISCORD_LOG_WEBHOOK_URL, {
    username: "Railway Telemetry",
    embeds: [{
      title: `${iconMap[level] || "🪵"} ${title}`,
      description: formatted || "No extra details.",
      color: colorMap[level] || 0x64748b,
      timestamp: new Date().toISOString(),
      footer: { text: "reachdawg.devs.surf • Railway" }
    }]
  });
}

function sendBakongQuotaReport(reason, extra = {}) {
  syncQuotaDay();
  const used = Math.min(BAKONG_DAILY_LIMIT, dailyCheckCount);
  const remaining = Math.max(0, BAKONG_DAILY_LIMIT - used);
  const now = Date.now();

  if ((reason === "quota_guard" || reason === "missing_verify_flag") && now - lastQuotaWebhookAt < 10 * 60 * 1000) return;
  if (reason === "quota_guard" || reason === "missing_verify_flag") lastQuotaWebhookAt = now;

  enqueueWebhook(DISCORD_LOG_WEBHOOK_URL, {
    username: "Railway Telemetry",
    embeds: [{
      title: remaining === 0 ? "🛑 Bakong Quota Exhausted" : "📊 Bakong Quota Report",
      description: reason,
      color: remaining === 0 ? 0xef4444 : 0x38bdf8,
      fields: [
        { name: "📉 Est. Left", value: `**${remaining} / ${BAKONG_DAILY_LIMIT}**`, inline: true },
        { name: "🔢 Used (est.)", value: `\`${used}\``, inline: true },
        ...(extra.md5 ? [{ name: "🔑 MD5", value: `\`${String(extra.md5).slice(0, 8)}\``, inline: true }] : [])
      ],
      timestamp: new Date().toISOString()
    }]
  });
}

function extractPaymentMeta(txData, donation) {
  const d = txData && typeof txData === "object" ? txData : {};
  const fromId = typeof d.fromAccountId === "string" ? d.fromAccountId.trim() : "";
  const handle = fromId.includes("@") ? fromId.split("@")[0] : "";
  const code = fromId.includes("@") ? fromId.split("@")[1].toLowerCase() : "";
  return {
    senderName: d.senderName || d.fromName || d.payerName || d.accountHolder || handle || "Bakong Supporter",
    bankName: d.bankName || d.sourceBank || d.institution || BANK_CODES[code] || (code ? code.toUpperCase() : "Bakong / Partner Bank"),
    fromId,
    txId: d.hash || d.txHash || d.transactionId || d.referenceId || d.externalRef || donation.md5.slice(0, 12),
    amountVal: d.amount ?? donation.amount,
    currencyVal: d.currency || donation.currency
  };
}

function sendPaidAlert(donation, txData) {
  if (donation.discordSent) return;
  donation.discordSent = true;
  const { senderName, bankName, fromId, txId, amountVal, currencyVal } = extractPaymentMeta(txData, donation);
  const formattedAmount = currencyVal === "KHR"
    ? `${Number(amountVal).toLocaleString("en-US")} ៛`
    : `$${Number(amountVal).toFixed(2)} USD`;
  const paidUnix = Math.floor((donation.paidAt || Date.now()) / 1000);
  const fields = [
    { name: "👤 Sender", value: `\`${senderName}\``, inline: true },
    { name: "🏦 Bank", value: `\`${bankName}\``, inline: true },
    { name: "💵 Amount", value: `**${formattedAmount}**`, inline: true },
    { name: "🧾 Tx ID", value: `\`${txId}\``, inline: false },
    { name: "🔑 MD5 Ref", value: `\`${donation.md5.slice(0, 12)}…\``, inline: true },
    { name: "🕒 Date", value: `<t:${paidUnix}:F> (<t:${paidUnix}:R>)`, inline: true }
  ];
  if (fromId) fields.splice(2, 0, { name: "🪪 Account", value: `\`${fromId}\``, inline: false });

  enqueueWebhook(DISCORD_PAID_WEBHOOK_URL, {
    username: "ReachDawg Tip Jar",
    embeds: [{
      author: { name: "KHQR Payment Confirmed" },
      title: `💸 +${formattedAmount} received`,
      description: "✨ New tip landed on **reachdawg.devs.surf**",
      color: 0x10b981,
      fields,
      timestamp: new Date(donation.paidAt || Date.now()).toISOString(),
      footer: { text: `${donation.merchantName} • Bakong KHQR` }
    }]
  });
}

function generateKhqrPayload(info) {
  if (typeof BakongKHQR?.generateIndividual === "function") return BakongKHQR.generateIndividual(info);
  try {
    const client = new BakongKHQR();
    if (typeof client?.generateIndividual === "function") return client.generateIndividual(info);
    if (typeof client?.generate === "function") return client.generate(info);
  } catch {}
  return null;
}

app.get("/api/bot-status", async (_req, res) => {
  if (cachedBotStatus && Date.now() - cachedBotStatusAt < 5000) {
    return res.json(cachedBotStatus);
  }
  try {
    const resp = await fetch(BOT_STATUS_URL, {
      headers: BOT_STATUS_SECRET ? { "x-bot-secret": BOT_STATUS_SECRET } : {}
    });
    if (!resp.ok) return res.status(502).json({ online: false, error: "Bot status HTTP error" });
    const data = await resp.json();
    cachedBotStatus = data;
    cachedBotStatusAt = Date.now();
    return res.json(data);
  } catch {
    return res.status(502).json({ online: false, error: "Bot unreachable" });
  }
});

app.post("/api/donate", async (req, res) => {
  try {
    cleanupDonations();
    const amount = Number(req.body?.amount);
    const currency = req.body?.currency === "KHR" ? "KHR" : "USD";

    if (!BAKONG_ACCOUNT_ID) {
      return res.status(500).json({ error: "BAKONG_ACCOUNT_ID is not set in Railway variables." });
    }
    if (!Number.isFinite(amount) || amount < 0.01 || amount > 100000) {
      return res.status(400).json({ error: "Minimum amount is $0.01." });
    }

    const ip = getClientIp(req);
    const now = Date.now();
    const cooldownEntry = donateCooldownByIp.get(ip);

    if (cooldownEntry && now < cooldownEntry.expiresAt) {
      const existing = donations.get(cooldownEntry.md5);
      if (
        existing &&
        existing.status === "pending" &&
        now - cooldownEntry.lastAt < KHQR_REUSE_WINDOW_MS &&
        Number(existing.amount) === amount &&
        existing.currency === currency
      ) {
        const retryAfterSec = Math.max(1, Math.ceil((KHQR_COOLDOWN_MS - (now - cooldownEntry.lastAt)) / 1000));
        return res.status(429).json({
          md5: existing.md5, amount: existing.amount, currency: existing.currency,
          merchantName: existing.merchantName, expiresAt: existing.expiresAt,
          qrDataUrl: existing.qrDataUrl, reused: true, retryAfterSec,
          error: `Reusing active KHQR. Wait ${retryAfterSec}s before generating a new one.`
        });
      }
    }

    if (cooldownEntry && now - cooldownEntry.lastAt < KHQR_COOLDOWN_MS) {
      const retryAfterSec = Math.max(1, Math.ceil((KHQR_COOLDOWN_MS - (now - cooldownEntry.lastAt)) / 1000));
      return res.status(429).json({ error: `Cooldown active. Try again in ${retryAfterSec}s.`, retryAfterSec });
    }

    const expiresAt = now + 15 * 60 * 1000;
    const currencyCode = currency === "KHR" ? khqrData?.currency?.khr || "KHR" : khqrData?.currency?.usd || "USD";
    const info = new IndividualInfo(BAKONG_ACCOUNT_ID, BAKONG_MERCHANT_NAME, "Phnom Penh", {
      currency: currencyCode, amount, expirationTimestamp: expiresAt
    });

    const khqr = generateKhqrPayload(info);
    const qrString = khqr?.data?.qr || khqr?.qr;
    if (!qrString) return res.status(500).json({ error: khqr?.status?.message || "Failed to generate KHQR." });

    const md5 = khqr?.data?.md5 || khqr?.md5 || crypto.createHash("md5").update(qrString).digest("hex");
    const qrDataUrl = await QRCode.toDataURL(qrString, { margin: 2, width: 320 });

    const record = {
      md5, amount, currency, merchantName: BAKONG_MERCHANT_NAME, qrDataUrl,
      status: "pending", createdAt: now, expiresAt, paidAt: null,
      lastCheckedAt: 0, discordSent: false, noteSent: false
    };
    donations.set(md5, record);
    donateCooldownByIp.set(ip, { lastAt: now, md5, amount, currency, expiresAt });

    return res.json({ md5, amount, currency, merchantName: BAKONG_MERCHANT_NAME, expiresAt, qrDataUrl });
  } catch (err) {
    sendRailwayLog("error", "KHQR Generation Failed", { message: err?.message || err });
    return res.status(500).json({ error: err?.message || "KHQR generation error." });
  }
});

app.get("/api/donate/status/:md5", async (req, res) => {
  const { md5 } = req.params;
  const donation = donations.get(md5);

  if (!donation) return res.status(404).json({ error: "Donation not found." });
  if (donation.status === "paid") {
    if (!donation.paidAt) donation.paidAt = Date.now();
    sendPaidAlert(donation, null);
    return res.json(donation);
  }
  if (Date.now() >= donation.expiresAt) {
    donation.status = "expired";
    return res.json(donation);
  }

  const verifyRequested = req.query?.verify === "1" || req.get("x-verify-paid") === "1";
  if (!verifyRequested) {
    sendBakongQuotaReport("missing_verify_flag", { md5 });
    return res.json({ status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, verifyRequired: true });
  }
  if (!BAKONG_API_TOKEN) {
    return res.json({ status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, debug: "missing_token" });
  }
  if (donation.lastCheckedAt && Date.now() - donation.lastCheckedAt < CHECK_CACHE_MS) {
    sendBakongQuotaReport("cache_hit", { md5 });
    return res.json({ status: donation.status, amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, cached: true });
  }
  if (!canCallBakong()) {
    sendBakongQuotaReport("quota_guard", { md5 });
    return res.json({ status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, quotaExceeded: true });
  }
  if (inflightChecks.has(md5)) {
    sendBakongQuotaReport("dedupe_hit", { md5 });
    return res.json(await inflightChecks.get(md5));
  }

  const checkPromise = (async () => {
    donation.lastCheckedAt = Date.now();
    dailyCheckCount += 1;

    const resp = await fetch(`${BAKONG_API_URL}/v1/check_transaction_by_md5`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${BAKONG_API_TOKEN}` },
      body: JSON.stringify({ md5 })
    });
    const data = await resp.json().catch(() => ({}));

    const msg = String(data?.responseMessage || "").toLowerCase();
    if (msg.includes("daily request limit") || msg.includes("limit exceeded")) {
      dailyCheckCount = BAKONG_DAILY_LIMIT;
      blockBakongUntilNextUtcMidnight();
      sendBakongQuotaReport("daily_limit_hit", { md5, httpStatus: resp.status });
      return { status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, quotaExceeded: true };
    }

    const isPaid = resp.ok && (data?.responseCode === 0 || data?.responseCode === "0") && Boolean(data?.data);
    if (isPaid) {
      donation.status = "paid";
      if (!donation.paidAt) donation.paidAt = Date.now();
      sendPaidAlert(donation, data.data);
      return donation;
    }

    return { status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, bakongCode: data?.responseCode ?? null };
  })()
    .catch(() => ({ status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, debug: "fetch_error" }))
    .finally(() => inflightChecks.delete(md5));

  inflightChecks.set(md5, checkPromise);
  return res.json(await checkPromise);
});

app.post("/api/donate/confirm", (req, res) => {
  if (!ADMIN_CONFIRM_SECRET || req.get("x-admin-secret") !== ADMIN_CONFIRM_SECRET) {
    return res.status(401).json({ error: "Unauthorized." });
  }
  const md5 = String(req.body?.md5 || "").trim();
  const donation = donations.get(md5);
  if (!donation) return res.status(404).json({ error: "Donation not found." });

  donation.status = "paid";
  if (!donation.paidAt) donation.paidAt = Date.now();
  sendPaidAlert(donation, {
    senderName: req.body?.senderName || "Manual Admin Confirm",
    bankName: req.body?.bankName || "Bakong",
    hash: req.body?.txId || `MANUAL-${md5.slice(0, 8)}`
  });
  return res.json({ ok: true, donation });
});

app.post("/api/donate/note", (req, res) => {
  const md5 = String(req.body?.md5 || "").trim();
  const note = String(req.body?.note || "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!md5 || !note) return res.status(400).json({ error: "Note is required." });

  const donation = donations.get(md5);
  if (!donation || donation.status !== "paid") return res.status(403).json({ error: "Payment not confirmed yet." });
  if (donation.noteSent) return res.json({ ok: true, duplicate: true });

  donation.noteSent = true;
  enqueueWebhook(DISCORD_PAID_WEBHOOK_URL, {
    username: "ReachDawg Tip Jar",
    embeds: [{
      title: "💌 Supporter Note",
      description: `“${note}”`,
      color: 0x38bdf8,
      fields: [
        { name: "💵 Amount", value: `$${Number(donation.amount).toFixed(2)} ${donation.currency}`, inline: true },
        { name: "🔑 Ref", value: `\`${md5.slice(0, 12)}\``, inline: true }
      ],
      timestamp: new Date().toISOString()
    }]
  });

  return res.json({ ok: true });
});

// Final fallback error handler
app.use((err, req, res, _next) => {
  sendRailwayLog("error", "Unhandled Route Error", { path: req.originalUrl, error: err?.message || err });
  return res.status(500).json({ error: "Internal server error." });
});

process.on("uncaughtException", (err) => {
  console.error("uncaughtException:", err);
  sendRailwayLog("error", "Uncaught Exception", { error: err?.message || err });
});
process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection:", reason);
  sendRailwayLog("error", "Unhandled Rejection", { error: String(reason) });
});

app.listen(PORT, () => {
  console.log(`ReachDawg server running on port ${PORT}`);
  sendRailwayLog("info", "Service Started", { port: PORT, merchant: BAKONG_MERCHANT_NAME, tokenLoaded: Boolean(BAKONG_API_TOKEN) });
});
