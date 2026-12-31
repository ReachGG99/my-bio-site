import express from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import QRCode from "qrcode";
import { BakongKHQR, khqrData, IndividualInfo } from "bakong-khqr";

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Basic security headers (allow Discord Activity iframe framing)
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.removeHeader("X-Frame-Options");
  res.setHeader(
    "Content-Security-Policy",
    "frame-ancestors 'self' https://discord.com https://*.discord.com https://*.discordsays.com"
  );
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

const PUBLIC_DIR = path.join(process.cwd(), "public");
const INDEX_HTML_PATH = path.join(PUBLIC_DIR, "index.html");

// "/" stays as the default `links` tab; do NOT include "links" here.
const TAB_ROUTES = new Set(["music", "game", "somluy", "leaderboard", "discord"]);

function serveTabPage(res, tabName) {
  res.setHeader("X-Initial-Tab", tabName);
  res.setHeader("Cache-Control", "no-store");
  return res.sendFile(INDEX_HTML_PATH);
}

// Serve static assets without letting public/index.html bypass X-Initial-Tab
app.use(express.static(PUBLIC_DIR, { index: false }));

app.get("/", (_req, res) => serveTabPage(res, "links"));

for (const tab of TAB_ROUTES) {
  app.get(`/${tab}`, (_req, res) => serveTabPage(res, tab));
}

// Backward-compatible redirects for older tab slugs
app.get("/donate", (_req, res) => res.redirect(301, "/somluy"));
app.get("/status", (_req, res) => res.redirect(301, "/discord"));

const PORT = process.env.PORT || 3000;
const BAKONG_ACCOUNT_ID = (process.env.BAKONG_ACCOUNT_ID || "").trim();
const BAKONG_MERCHANT_NAME = (process.env.BAKONG_MERCHANT_NAME || "ReachDawg").trim();
const BAKONG_API_TOKEN = (process.env.BAKONG_API_TOKEN || process.env.BAKONG_AIP || "").trim();
const BAKONG_API_URL = (process.env.BAKONG_API_URL || "https://api-bakong.nbc.gov.kh").replace(/\/+$/, "");
// Optional: route ONLY MD5 checks through a proxy/relay if Railway's IP gets 503 from Bakong
const BAKONG_CHECK_URL = (
  process.env.BAKONG_CHECK_URL || `${BAKONG_API_URL}/v1/check_transaction_by_md5`
).trim();
const ADMIN_CONFIRM_SECRET = (process.env.ADMIN_CONFIRM_SECRET || "").trim();

const DISCORD_USER_ID = (process.env.DISCORD_USER_ID || "1058688233782902846").trim();
const LANYARD_API_URL = (process.env.LANYARD_API_URL || "https://api.lanyard.rest").replace(/\/+$/, "");

const BOT_STATUS_URL = (
  process.env.BOT_STATUS_URL ||
  "https://discord-rich-presence-production.up.railway.app/bot-status"
).trim();
const BOT_STATUS_SECRET = (process.env.BOT_STATUS_SECRET || "").trim();

function isValidDiscordWebhook(url) {
  return /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/i.test(String(url || "").trim());
}

const rawPaidWebhook = (process.env.DISCORD_PAID_WEBHOOK_URL || "").trim();
const rawLogWebhook = (process.env.DISCORD_LOG_WEBHOOK_URL || "").trim();
const rawVisitWebhook = (
  process.env.DISCORD_VISIT_WEBHOOK_URL ||
  rawLogWebhook ||
  rawPaidWebhook
).trim();

const DISCORD_PAID_WEBHOOK_URL = isValidDiscordWebhook(rawPaidWebhook) ? rawPaidWebhook : "";
const DISCORD_LOG_WEBHOOK_URL = isValidDiscordWebhook(rawLogWebhook) ? rawLogWebhook : "";
const DISCORD_VISIT_WEBHOOK_URL = isValidDiscordWebhook(rawVisitWebhook) ? rawVisitWebhook : "";

// Persistent Railway Volume storage (/data)
const DATA_DIR = (process.env.RAILWAY_VOLUME_MOUNT_PATH || "/data").trim() || "/data";
const STATS_FILE = path.join(DATA_DIR, "stats.json");
const VISITORS_FILE = path.join(DATA_DIR, "visitors.json");
const LEADERBOARD_FILE = path.join(DATA_DIR, "leaderboard.json");
const DAILY_VIEWS_FILE = path.join(DATA_DIR, "daily_views.json");
const GEO_CACHE_FILE = path.join(DATA_DIR, "geo_cache.json");
const DONATIONS_FILE = path.join(DATA_DIR, "donations.json");

const FX_RATE = 4000;
const MAX_DONATIONS = 2000;
const MAX_LEADERBOARD_ENTRIES = 5000;
const MAX_TX_HISTORY = 25000;
const MD5_RE = /^[a-f0-9]{32}$/;

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, filePath);
  } catch (err) {
    console.error(`Failed writing ${filePath}:`, err?.message || err);
  }
}

function addBoundedToSet(set, value, maxSize) {
  if (set.has(value)) return;
  if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

const statsState = (() => {
  const saved = readJsonSafe(STATS_FILE, { totalViews: 0, byCountry: {}, byDevice: {} });
  return {
    totalViews: Number(saved.totalViews) || 0,
    byCountry: saved.byCountry && typeof saved.byCountry === "object" ? saved.byCountry : {},
    byDevice: saved.byDevice && typeof saved.byDevice === "object" ? saved.byDevice : {}
  };
})();

const visitorsSet = (() => {
  const saved = readJsonSafe(VISITORS_FILE, { ids: [] });
  return new Set(Array.isArray(saved.ids) ? saved.ids.slice(-50000) : []);
})();

const leaderboardState = (() => {
  const saved = readJsonSafe(LEADERBOARD_FILE, {
    totalReceivedUsd: 0,
    totalReceivedKhr: 0,
    paidCount: 0,
    recordedMd5: [],
    entries: [],
    txHistory: []
  });
  return {
    totalReceivedUsd: Number(saved.totalReceivedUsd) || 0,
    totalReceivedKhr: Number(saved.totalReceivedKhr) || 0,
    paidCount: Number(saved.paidCount) || 0,
    recordedMd5: new Set(Array.isArray(saved.recordedMd5) ? saved.recordedMd5.slice(-5000) : []),
    entries: Array.isArray(saved.entries) ? saved.entries : [],
    txHistory: Array.isArray(saved.txHistory) ? saved.txHistory.slice(-MAX_TX_HISTORY) : []
  };
})();

const dailyViewsState = (() => {
  const saved = readJsonSafe(DAILY_VIEWS_FILE, { day: "", keys: [] });
  const today = new Date().toISOString().slice(0, 10);
  const validKeys = saved.day === today && Array.isArray(saved.keys) ? saved.keys : [];
  return { day: today, keys: new Set(validKeys.slice(-50000)) };
})();

const geoCache = new Map(Object.entries(readJsonSafe(GEO_CACHE_FILE, {})));

function persistStats() {
  writeJsonSafe(STATS_FILE, {
    totalViews: statsState.totalViews,
    byCountry: statsState.byCountry,
    byDevice: statsState.byDevice
  });
}

function persistVisitors() {
  writeJsonSafe(VISITORS_FILE, { ids: Array.from(visitorsSet).slice(-50000) });
}

function persistLeaderboard() {
  writeJsonSafe(LEADERBOARD_FILE, {
    totalReceivedUsd: leaderboardState.totalReceivedUsd,
    totalReceivedKhr: leaderboardState.totalReceivedKhr,
    paidCount: leaderboardState.paidCount,
    recordedMd5: Array.from(leaderboardState.recordedMd5).slice(-5000),
    entries: leaderboardState.entries.slice(0, MAX_LEADERBOARD_ENTRIES),
    txHistory: leaderboardState.txHistory.slice(-MAX_TX_HISTORY)
  });
}

function persistDailyViews() {
  writeJsonSafe(DAILY_VIEWS_FILE, {
    day: dailyViewsState.day,
    keys: Array.from(dailyViewsState.keys).slice(-50000)
  });
}

function persistGeoCache() {
  const obj = {};
  for (const [k, v] of Array.from(geoCache.entries()).slice(-2000)) obj[k] = v;
  writeJsonSafe(GEO_CACHE_FILE, obj);
}

const BANK_CODES = {
  aclb: "ACLEDA",
  wing: "Wing Bank",
  aba: "ABA Bank",
  devb: "Bakong / Dev Bank",
  amkb: "AMK",
  sath: "Sathapana",
  prnc: "Prince Bank",
  cana: "Canadia Bank",
  chip: "Chip Mong Bank",
  cmcb: "Chip Mong Bank",
  ftb: "FTB Bank",
  ppcb: "PPCBank",
  spnb: "Phillip Bank",
  hklb: "Hattha Bank",
  wbkh: "KB PRASAC",
  kbsk: "KB PRASAC",
  trmc: "TrueMoney",
  emny: "eMoney",
  bakong: "Bakong Wallet"
};

const donations = (() => {
  const saved = readJsonSafe(DONATIONS_FILE, { items: [] });
  const map = new Map();
  const now = Date.now();
  const items = Array.isArray(saved.items) ? saved.items : [];
  for (const rec of items) {
    if (!rec?.md5) continue;
    if (now > (rec.expiresAt || 0) + 24 * 60 * 60 * 1000) continue;
    map.set(String(rec.md5).toLowerCase(), {
      ...rec,
      recorded: Boolean(rec.recorded || rec.status === "paid")
    });
  }
  return map;
})();

function persistDonations() {
  const items = Array.from(donations.values()).slice(-MAX_DONATIONS);
  writeJsonSafe(DONATIONS_FILE, { items });
}

function toPublicDonation(donation, extra = {}) {
  return {
    md5: donation.md5,
    status: donation.status,
    amount: donation.amount,
    currency: donation.currency,
    merchantName: donation.merchantName,
    donorName: donation.anonymous ? "Anonymous" : donation.donorName,
    anonymous: Boolean(donation.anonymous),
    country: donation.country || "Unknown",
    countryFlag: donation.countryFlag || "🌐",
    createdAt: donation.createdAt,
    expiresAt: donation.expiresAt,
    paidAt: donation.paidAt || null,
    noteSent: Boolean(donation.noteSent),
    ...extra
  };
}

let logQueue = Promise.resolve();

const KHQR_COOLDOWN_MS = Number(process.env.KHQR_COOLDOWN_MS || 30_000);
const KHQR_REUSE_WINDOW_MS = Number(process.env.KHQR_REUSE_WINDOW_MS || 2 * 60 * 1000);
const donateCooldownByIp = new Map();

const API_RATE_WINDOW_MS = 60 * 1000;
const API_RATE_MAX = 120;
const apiRateHits = new Map();

const BAKONG_DAILY_LIMIT = 100;
const MAX_DAILY_BAKONG_CHECKS = 95;
const CHECK_CACHE_MS = 20_000;
const BAKONG_503_BACKOFF_MS = Number(process.env.BAKONG_503_BACKOFF_MS || 90_000);
const BAKONG_503_LOG_COOLDOWN_MS = Number(process.env.BAKONG_503_LOG_COOLDOWN_MS || 10 * 60 * 1000);

let dailyCheckCount = 0;
let dailyCheckDay = new Date().toISOString().slice(0, 10);
let bakongQuotaBlockedUntil = 0;
let lastQuotaWebhookAt = 0;
let last503WebhookAt = 0;
const inflightChecks = new Map();

let cachedBotStatus = null;
let cachedBotStatusAt = 0;

function normalizeDonorName(rawName, anonymous) {
  if (anonymous) return { anonymous: true, key: "", name: "Anonymous" };
  const cleaned = String(rawName || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24)
    .toLowerCase();
  if (!cleaned || cleaned === "anonymous") {
    return { anonymous: true, key: "", name: "Anonymous" };
  }
  return { anonymous: false, key: `user:${cleaned}`, name: cleaned };
}

function getClientIp(req) {
  const cfIp = req.get("cf-connecting-ip");
  if (cfIp) return cfIp.trim();
  const xf = req.get("x-forwarded-for");
  if (typeof xf === "string" && xf.length > 0) return xf.split(",")[0].trim();
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function isPrivateOrLocalIp(ip) {
  return (
    !ip ||
    ip === "unknown" ||
    ip === "::1" ||
    ip.startsWith("127.") ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ||
    ip.startsWith("fc") ||
    ip.startsWith("fd")
  );
}

function getHeaderCountry(req) {
  const raw =
    req.get("cf-ipcountry") ||
    req.get("x-country-code") ||
    req.get("x-vercel-ip-country") ||
    req.get("fly-client-country") ||
    "";
  const cleaned = String(raw).trim().toUpperCase();
  if (!cleaned || cleaned === "XX" || cleaned === "T1") return "";
  return cleaned;
}

function countryFlagEmoji(code) {
  const c = String(code || "").trim().toUpperCase();
  if (c === "LOCAL") return "🏠";
  if (!/^[A-Z]{2}$/.test(c)) return "🌐";
  const base = 0x1f1e6 - 65;
  return String.fromCodePoint(base + c.charCodeAt(0), base + c.charCodeAt(1));
}

function formatCountryWithFlag(code) {
  const c = String(code || "Unknown").trim().toUpperCase() || "UNKNOWN";
  return `${countryFlagEmoji(c)} ${c}`;
}

async function resolveCountry(req, ip) {
  const headerCountry = getHeaderCountry(req);
  if (headerCountry) return headerCountry;
  if (isPrivateOrLocalIp(ip)) return "Local";

  const cached = geoCache.get(ip);
  if (cached && Date.now() - (cached.at || 0) < 7 * 24 * 60 * 60 * 1000 && cached.country) {
    return cached.country;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const resp = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, { signal: controller.signal });
    const data = await resp.json().catch(() => null);
    const code = String(data?.country_code || "").trim().toUpperCase();
    if (data?.success && /^[A-Z]{2}$/.test(code)) {
      geoCache.set(ip, { country: code, at: Date.now() });
      persistGeoCache();
      return code;
    }
  } catch {
    // Ignore geo lookup timeouts so visits still work
  } finally {
    clearTimeout(timer);
  }
  return "Unknown";
}

function hashIp(ip) {
  return crypto.createHash("sha256").update(String(ip || "unknown")).digest("hex").slice(0, 16);
}

function parseDeviceInfo(uaRaw) {
  const ua = String(uaRaw || "");
  const isTablet = /ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua);
  const isMobile = !isTablet && /iphone|ipod|android.*mobile|windows phone|blackberry|opera mini|mobile/i.test(ua);
  const formFactor = isTablet ? "Tablet" : isMobile ? "Mobile" : "Desktop";

  let os = "Other";
  if (/iphone|ipad|ipod/i.test(ua)) os = "iOS";
  else if (/android/i.test(ua)) os = "Android";
  else if (/windows/i.test(ua)) os = "Windows";
  else if (/mac os x|macintosh/i.test(ua)) os = "macOS";
  else if (/linux/i.test(ua)) os = "Linux";

  let browser = "Browser";
  if (/edg\//i.test(ua)) browser = "Edge";
  else if (/opr\//i.test(ua)) browser = "Opera";
  else if (/chrome|crios/i.test(ua)) browser = "Chrome";
  else if (/firefox|fxios/i.test(ua)) browser = "Firefox";
  else if (/safari/i.test(ua)) browser = "Safari";

  return { formFactor, os, browser, label: `${formFactor} · ${os} · ${browser}` };
}

function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return "";
}

function getCallerPlayerToken(req) {
  const headerTok = String(req.get("x-player-token") || "").trim();
  const bodyTok = String(req.body?.playerToken || "").trim();
  const cookieTok = String(readCookie(req, "rd_player_token") || "").trim();
  return headerTok || bodyTok || cookieTok;
}

function hashPlayerToken(token) {
  const clean = String(token || "").trim();
  if (!clean) return "";
  return crypto.createHash("sha256").update(clean).digest("hex").slice(0, 32);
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
  let changed = false;
  for (const [key, rec] of donations.entries()) {
    if (now > (rec.expiresAt || 0) + 24 * 60 * 60 * 1000) {
      donations.delete(key);
      changed = true;
    }
  }
  while (donations.size > MAX_DONATIONS) {
    const oldestKey = donations.keys().next().value;
    if (!oldestKey) break;
    donations.delete(oldestKey);
    changed = true;
  }
  if (changed) persistDonations();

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
  if (!url || !isValidDiscordWebhook(url)) return;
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

function sendRailwayLog(level, title, details = {}, options = {}) {
  const formatted = Object.entries(details)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `• **${k}:** \`${String(v).slice(0, 120)}\``)
    .join("\n");

  console.log(`[${level.toUpperCase()}] ${title}`, details);

  if (options.skipWebhook) return;

  const colorMap = { info: 0x38bdf8, warn: 0xf59e0b, error: 0xef4444 };
  const iconMap = { info: "🛰️", warn: "⚠️", error: "🛑" };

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

  if (reason === "quota_guard" && now - lastQuotaWebhookAt < 10 * 60 * 1000) return;
  if (reason === "quota_guard") lastQuotaWebhookAt = now;

  enqueueWebhook(DISCORD_LOG_WEBHOOK_URL, {
    username: "Railway Telemetry",
    embeds: [{
      title: remaining === 0 ? "🛑 Bakong Quota Exhausted" : "📊 Bakong Quota Report",
      description: reason,
      color: remaining === 0 ? 0xef4444 : 0x38bdf8,
      fields: [
        { name: "📉 Est. Left", value: `**${remaining} / ${BAKONG_DAILY_LIMIT}**`, inline: true },
        { name: "🔢 Used (est.)", value: `\`${used}\``, inline: true },
        ...(extra.md5 ? [{ name: "🔑 MD5 (Full)", value: `\`${String(extra.md5).trim()}\``, inline: false }] : [])
      ],
      timestamp: new Date().toISOString()
    }]
  });
}

function extractPaymentMeta(txData, donation) {
  const d = txData && typeof txData === "object" ? txData : {};
  const fromId = typeof d.fromAccountId === "string" ? d.fromAccountId.trim() : "";
  const handle = fromId.includes("@") ? fromId.split("@")[0] : "";
  const rawCode = fromId.includes("@") ? fromId.split("@")[1].toLowerCase() : "";
  const code = rawCode.replace(/[^a-z0-9]/g, "");

  const explicitBank =
    d.bankName ||
    d.sourceBank ||
    d.institution ||
    d.fromBank ||
    d.bank ||
    "";

  const matchedBank =
    explicitBank ||
    BANK_CODES[code] ||
    (code.startsWith("aba") ? "ABA Bank" : "") ||
    (code.startsWith("acl") ? "ACLEDA" : "") ||
    (code ? code.toUpperCase() : "Bakong");

  const isAnon = Boolean(donation?.anonymous);
  const donorLabel = isAnon
    ? "Anonymous"
    : (donation?.donorName || d.senderName || d.fromName || d.payerName || d.accountHolder || handle || "supporter").toLowerCase();

  return {
    senderName: donorLabel,
    bankName: matchedBank,
    fromId: isAnon ? "" : fromId,
    txId:
      d.hash ||
      d.txHash ||
      d.transactionId ||
      d.referenceId ||
      d.externalRef ||
      donation.md5.slice(0, 12),
    amountVal: d.amount ?? donation.amount,
    currencyVal: d.currency || donation.currency
  };
}

function computePoints(usd, khr) {
  return (Number(usd) || 0) + (Number(khr) || 0) / FX_RATE;
}

function sortLeaderboardEntries() {
  leaderboardState.entries.sort((a, b) => {
    const aPts = computePoints(a.totalUsd, a.totalKhr);
    const bPts = computePoints(b.totalUsd, b.totalKhr);
    if (bPts !== aPts) return bPts - aPts;
    return (Number(b.bestScore) || 0) - (Number(a.bestScore) || 0);
  });
}

function ensureLeaderboardEntry(key, name, anonymous = false, meta = {}) {
  let entry = leaderboardState.entries.find((e) => e.key === key);
  if (!entry) {
    entry = {
      key,
      name: anonymous ? "Anonymous" : String(name || "supporter").toLowerCase(),
      anonymous: Boolean(anonymous),
      bankName: meta.bankName || "Bakong",
      country: meta.country || "Unknown",
      countryFlag: meta.countryFlag || "🌐",
      ownerTokenHash: meta.ownerTokenHash || "",
      totalUsd: 0,
      totalKhr: 0,
      donationsCount: 0,
      lastPaidAt: null,
      note: "",
      currentScore: 0,
      bestScore: 0,
      maxCombo: 0,
      totalScore: 0,
      gamesPlayed: 0,
      lastScoreAt: null
    };
    leaderboardState.entries.push(entry);
  }
  if (entry.maxCombo === undefined) entry.maxCombo = 0;
  if (meta.bankName) entry.bankName = meta.bankName;
  if (meta.country && meta.country !== "Unknown") entry.country = meta.country;
  if (meta.countryFlag && meta.countryFlag !== "🌐") entry.countryFlag = meta.countryFlag;
  if (meta.ownerTokenHash && !entry.ownerTokenHash) entry.ownerTokenHash = meta.ownerTokenHash;
  return entry;
}

function recordPaidLeaderboard(donation, txData) {
  if (!donation || donation.recorded || leaderboardState.recordedMd5.has(donation.md5)) return;
  const meta = extractPaymentMeta(txData, donation);
  const amountNum = Number(meta.amountVal ?? donation.amount) || 0;
  const currency = meta.currencyVal === "KHR" ? "KHR" : "USD";
  const paidAt = donation.paidAt || Date.now();
  const isAnon = Boolean(donation.anonymous);
  const country = donation.country || "Unknown";
  const countryFlag = donation.countryFlag || countryFlagEmoji(country);

  donation.recorded = true;
  addBoundedToSet(leaderboardState.recordedMd5, donation.md5, 5000);
  leaderboardState.paidCount += 1;
  if (currency === "KHR") leaderboardState.totalReceivedKhr += amountNum;
  else leaderboardState.totalReceivedUsd += amountNum;

  const key = isAnon
    ? `anon:${donation.md5}`
    : (donation.donorKey || `user:${meta.senderName.toLowerCase()}`);
  donation.entryKey = key;

  leaderboardState.txHistory.push({
    type: "tip",
    md5: donation.md5,
    key,
    name: isAnon ? "Anonymous" : meta.senderName.toLowerCase(),
    anonymous: isAnon,
    bankName: meta.bankName,
    country,
    countryFlag,
    amountUsd: currency === "KHR" ? 0 : amountNum,
    amountKhr: currency === "KHR" ? amountNum : 0,
    score: 0,
    maxCombo: 0,
    paidAt
  });
  if (leaderboardState.txHistory.length > MAX_TX_HISTORY) {
    leaderboardState.txHistory = leaderboardState.txHistory.slice(-MAX_TX_HISTORY);
  }

  const entry = ensureLeaderboardEntry(
    key,
    isAnon ? "Anonymous" : meta.senderName.toLowerCase(),
    isAnon,
    { bankName: meta.bankName, country, countryFlag }
  );
  if (currency === "KHR") entry.totalKhr = (Number(entry.totalKhr) || 0) + amountNum;
  else entry.totalUsd = (Number(entry.totalUsd) || 0) + amountNum;
  entry.donationsCount = (Number(entry.donationsCount) || 0) + 1;
  entry.lastPaidAt = paidAt;

  sortLeaderboardEntries();
  persistLeaderboard();
}

function buildTopCountries(entries, boardType) {
  const map = new Map();
  for (const e of entries) {
    const code = String(e.country || "Unknown").toUpperCase();
    if (code === "UNKNOWN" || code === "LOCAL") continue;
    const cur = map.get(code) || {
      country: code,
      countryFlag: e.countryFlag || countryFlagEmoji(code),
      count: 0,
      value: 0
    };
    cur.count += 1;
    cur.value += boardType === "game" ? (Number(e.bestScore) || 0) : (Number(e.points) || 0);
    map.set(code, cur);
  }
  return Array.from(map.values())
    .sort((a, b) => b.value - a.value || b.count - a.count)
    .slice(0, 8);
}

function buildBoard(boardType, range, now = Date.now()) {
  const isGame = boardType === "game";
  const cutoff =
    range === "weekly" ? now - 7 * 24 * 60 * 60 * 1000 :
    range === "monthly" ? now - 30 * 24 * 60 * 60 * 1000 :
    0;

  const metaByKey = new Map();
  for (const e of leaderboardState.entries) metaByKey.set(e.key, e);

  if (!cutoff) {
    const filtered = leaderboardState.entries.filter((e) =>
      isGame
        ? (Number(e.bestScore) || 0) > 0 || (Number(e.currentScore) || 0) > 0
        : (Number(e.totalUsd) || 0) > 0 || (Number(e.totalKhr) || 0) > 0
    );

    const mapped = filtered.map((e) => {
      const totalUsd = Number((Number(e.totalUsd) || 0).toFixed(2));
      const totalKhr = Math.round(Number(e.totalKhr) || 0);
      const points = Number(computePoints(totalUsd, totalKhr).toFixed(4));
      const bestScore = Number(e.bestScore) || 0;
      const maxCombo = Number(e.maxCombo) || 0;
      const country = e.country || "Unknown";
      return {
        key: e.key,
        name: e.anonymous ? "Anonymous" : String(e.name || "supporter").toLowerCase(),
        anonymous: Boolean(e.anonymous),
        bankName: e.bankName || "Bakong",
        country,
        countryFlag: e.countryFlag || countryFlagEmoji(country),
        totalUsd,
        totalKhr,
        points,
        donationsCount: Number(e.donationsCount) || 0,
        lastPaidAt: e.lastPaidAt || null,
        note: e.note || "",
        currentScore: Number(e.currentScore) || 0,
        bestScore,
        maxCombo,
        totalScore: Number(e.totalScore) || bestScore,
        gamesPlayed: Number(e.gamesPlayed) || 0,
        lastScoreAt: e.lastScoreAt || null
      };
    });

    mapped.sort((a, b) =>
      isGame
        ? b.bestScore - a.bestScore || b.maxCombo - a.maxCombo || b.points - a.points
        : b.points - a.points || b.bestScore - a.bestScore
    );

    const totalUsd = mapped.reduce((s, e) => s + e.totalUsd, 0);
    const totalKhr = mapped.reduce((s, e) => s + e.totalKhr, 0);

    return {
      board: isGame ? "game" : "luy",
      range: "alltime",
      totalReceivedUsd: Number(totalUsd.toFixed(2)),
      totalReceivedKhr: Math.round(totalKhr),
      totalPoints: Number(computePoints(totalUsd, totalKhr).toFixed(4)),
      paidCount: leaderboardState.paidCount,
      topCountries: buildTopCountries(mapped, isGame ? "game" : "luy"),
      entries: mapped
    };
  }

  const grouped = new Map();
  let txCount = 0;

  for (const tx of leaderboardState.txHistory) {
    if ((tx.paidAt || 0) < cutoff) continue;
    const isTip = tx.type !== "score" && ((Number(tx.amountUsd) || 0) > 0 || (Number(tx.amountKhr) || 0) > 0);
    const scoreVal = Number(tx.score) || 0;
    const comboVal = Number(tx.maxCombo ?? tx.combo) || 0;
    if (isGame && scoreVal <= 0) continue;
    if (!isGame && !isTip) continue;
    if (isTip) txCount += 1;

    const key = tx.key || (tx.anonymous ? `anon:${tx.md5}` : `user:${tx.name}`);
    const base = metaByKey.get(key);
    const country = tx.country || base?.country || "Unknown";
    const cur = grouped.get(key) || {
      key,
      name: tx.anonymous ? "Anonymous" : String(tx.name || "supporter").toLowerCase(),
      anonymous: Boolean(tx.anonymous),
      bankName: tx.bankName || base?.bankName || "Bakong",
      country,
      countryFlag: tx.countryFlag || base?.countryFlag || countryFlagEmoji(country),
      totalUsd: 0,
      totalKhr: 0,
      donationsCount: 0,
      lastPaidAt: 0,
      note: base?.note || "",
      currentScore: Number(base?.currentScore) || 0,
      bestScore: 0,
      maxCombo: 0,
      totalScore: Number(base?.totalScore) || 0,
      gamesPlayed: Number(base?.gamesPlayed) || 0,
      lastScoreAt: base?.lastScoreAt || null
    };

    cur.totalUsd += Number(tx.amountUsd) || 0;
    cur.totalKhr += Number(tx.amountKhr) || 0;
    if (isTip) {
      cur.donationsCount += 1;
      cur.lastPaidAt = Math.max(cur.lastPaidAt, tx.paidAt || 0);
    }
    if (scoreVal > cur.bestScore) cur.bestScore = scoreVal;
    if (comboVal > cur.maxCombo) cur.maxCombo = comboVal;
    grouped.set(key, cur);
  }

  const mapped = Array.from(grouped.values())
    .map((e) => {
      const totalUsd = Number(e.totalUsd.toFixed(2));
      const totalKhr = Math.round(e.totalKhr);
      return {
        ...e,
        totalUsd,
        totalKhr,
        maxCombo: Number(e.maxCombo) || 0,
        points: Number(computePoints(totalUsd, totalKhr).toFixed(4))
      };
    })
    .sort((a, b) =>
      isGame
        ? b.bestScore - a.bestScore || b.maxCombo - a.maxCombo || b.points - a.points
        : b.points - a.points || b.bestScore - a.bestScore
    );

  const totalUsd = mapped.reduce((s, e) => s + e.totalUsd, 0);
  const totalKhr = mapped.reduce((s, e) => s + e.totalKhr, 0);

  return {
    board: isGame ? "game" : "luy",
    range,
    totalReceivedUsd: Number(totalUsd.toFixed(2)),
    totalReceivedKhr: Math.round(totalKhr),
    totalPoints: Number(computePoints(totalUsd, totalKhr).toFixed(4)),
    paidCount: txCount,
    topCountries: buildTopCountries(mapped, isGame ? "game" : "luy"),
    entries: mapped
  };
}

function getHighestPointsSummary() {
  const now = Date.now();
  const pickTop = (board) => {
    const top = board.entries[0] || null;
    if (!top) return null;
    return {
      name: top.name,
      anonymous: top.anonymous,
      bankName: top.bankName,
      country: top.country,
      countryFlag: top.countryFlag,
      points: top.points,
      totalUsd: top.totalUsd,
      totalKhr: top.totalKhr,
      bestScore: top.bestScore,
      maxCombo: Number(top.maxCombo) || 0,
      donationsCount: top.donationsCount,
      lastPaidAt: top.lastPaidAt
    };
  };

  return {
    fxRate: FX_RATE,
    luy: {
      weekly: pickTop(buildBoard("luy", "weekly", now)),
      monthly: pickTop(buildBoard("luy", "monthly", now)),
      alltime: pickTop(buildBoard("luy", "alltime", now))
    },
    game: {
      weekly: pickTop(buildBoard("game", "weekly", now)),
      monthly: pickTop(buildBoard("game", "monthly", now)),
      alltime: pickTop(buildBoard("game", "alltime", now))
    }
  };
}

function attachNoteToLeaderboard(md5, note) {
  const donation = donations.get(md5);
  if (!donation) return;
  const key = donation.entryKey || (donation.anonymous ? `anon:${md5}` : donation.donorKey);
  if (!key) return;
  const entry = leaderboardState.entries.find((e) => e.key === key);
  if (entry) {
    entry.note = note;
    persistLeaderboard();
  }
}

function sendPaidAlert(donation, txData) {
  recordPaidLeaderboard(donation, txData);
  if (donation.discordSent) return;
  donation.discordSent = true;
  persistDonations();
  const { senderName, bankName, fromId, txId, amountVal, currencyVal } = extractPaymentMeta(txData, donation);
  const formattedAmount = currencyVal === "KHR"
    ? `${Number(amountVal).toLocaleString("en-US")} ៛`
    : `$${Number(amountVal).toFixed(2)} USD`;
  const paidUnix = Math.floor((donation.paidAt || Date.now()) / 1000);
  const fields = [
    { name: "👤 Sender", value: `\`${donation.anonymous ? "Anonymous" : senderName}\``, inline: true },
    { name: "🏦 Bank", value: `\`${bankName}\``, inline: true },
    { name: "💵 Amount", value: `**${formattedAmount}**`, inline: true },
    { name: "🧾 Tx ID", value: `\`${txId}\``, inline: false },
    { name: "🔑 MD5 (Full)", value: `\`${donation.md5}\``, inline: false },
    { name: "🕒 Date", value: `<t:${paidUnix}:F> (<t:${paidUnix}:R>)`, inline: true }
  ];
  if (!donation.anonymous && fromId) {
    fields.splice(2, 0, { name: "🪪 Account", value: `\`${fromId}\``, inline: false });
  }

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

function buildIndividualKhqrInfo(accountId, merchantName, currency, amount, expiresAt) {
  const currencyCode = currency === "KHR"
    ? khqrData?.currency?.khr || "KHR"
    : khqrData?.currency?.usd || "USD";
  const numericAmount = currency === "KHR" ? Math.round(amount) : Number(amount.toFixed(2));
  const opts = {
    currency: currencyCode,
    amount: numericAmount,
    expirationTimestamp: expiresAt
  };
  try {
    return new IndividualInfo(accountId, merchantName, "Phnom Penh", opts);
  } catch {
    return new IndividualInfo(accountId, merchantName, "Phnom Penh", {
      currency: currencyCode,
      amount: numericAmount
    });
  }
}

function buildActivityIconUrl(activity) {
  if (!activity || typeof activity !== "object") return null;
  const appId = activity.application_id;
  const assets = activity.assets;
  if (appId && assets?.large_image) {
    const img = String(assets.large_image);
    if (img.startsWith("mp:external/")) {
      return `https://media.discordapp.net/external/${img.slice("mp:external/".length)}`;
    }
    return `https://cdn.discordapp.com/app-assets/${appId}/${img}.png?size=128`;
  }
  if (appId && assets?.small_image) {
    const img = String(assets.small_image);
    if (img.startsWith("mp:external/")) {
      return `https://media.discordapp.net/external/${img.slice("mp:external/".length)}`;
    }
    return `https://cdn.discordapp.com/app-assets/${appId}/${img}.png?size=128`;
  }
  return null;
}

function formatLanyardActivities(d) {
  const rawList = Array.isArray(d?.activities) ? d.activities : [];
  const items = [];

  if (d?.listening_to_spotify && d?.spotify) {
    items.push({
      id: "spotify",
      type: 2,
      kind: "spotify",
      name: "Spotify",
      title: d.spotify.song || "Listening to Spotify",
      details: d.spotify.song || "",
      state: d.spotify.artist ? `by ${d.spotify.artist}` : "",
      album: d.spotify.album || "",
      iconUrl: d.spotify.album_art_url || null,
      startTimestamp: d.spotify.timestamps?.start || null,
      endTimestamp: d.spotify.timestamps?.end || null
    });
  }

  for (const act of rawList) {
    if (!act || act.type === 4) continue;
    const kind =
      act.type === 2 ? "listening" :
      act.type === 1 ? "streaming" :
      act.type === 3 ? "watching" :
      act.type === 5 ? "competing" :
      "playing";
    const prefix =
      kind === "listening" ? "Listening to" :
      kind === "streaming" ? "Streaming" :
      kind === "watching" ? "Watching" :
      kind === "competing" ? "Competing in" :
      "Playing";

    items.push({
      id: act.id || `${act.name || "act"}-${act.type}`,
      type: act.type,
      kind,
      prefix,
      name: act.name || "Activity",
      title: act.name || "Activity",
      details: act.details || "",
      state: act.state || "",
      iconUrl: buildActivityIconUrl(act),
      startTimestamp: act.timestamps?.start || null,
      endTimestamp: act.timestamps?.end || null
    });
  }

  return items;
}

async function fetchOptionalBotTelemetry() {
  if (!BOT_STATUS_URL) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1600);
  try {
    const resp = await fetch(BOT_STATUS_URL, {
      signal: controller.signal,
      headers: BOT_STATUS_SECRET ? { "x-bot-secret": BOT_STATUS_SECRET } : {}
    });
    if (!resp.ok) return null;
    return await resp.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Game music playlist (scans public/gamemusic recursively, ignores .gitkeep)
const GAMEMUSIC_DIR = path.join(PUBLIC_DIR, "gamemusic");
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac|aac|mp4)$/i;

function scanAudioFilesRecursive(dirPath, relPrefix = "") {
  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...scanAudioFilesRecursive(fullPath, relPath));
    } else if (entry.isFile() && AUDIO_EXT_RE.test(entry.name)) {
      results.push(relPath);
    }
  }
  return results;
}

app.get("/api/playlist", (_req, res) => {
  try {
    if (!fs.existsSync(GAMEMUSIC_DIR)) {
      return res.json({ files: [], tracks: [] });
    }

    const relFiles = scanAudioFilesRecursive(GAMEMUSIC_DIR).sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
    );

    const files = relFiles.map(
      (rel) => `/gamemusic/${rel.split("/").map(encodeURIComponent).join("/")}`
    );

    const tracks = relFiles.map((rel, idx) => {
      const baseName = rel.split("/").pop().replace(/\.[^.]+$/, "");
      return {
        id: `server-${idx}`,
        title: baseName.replace(/[-_]+/g, " ").trim() || baseName,
        url: files[idx],
        kind: "server"
      };
    });

    return res.json({ files, tracks });
  } catch (err) {
    console.error("Playlist scan failed:", err);
    return res.status(500).json({ error: "Failed to read gamemusic folder" });
  }
});

app.get("/api/tab-config", (_req, res) => {
  res.json({
    defaultTab: "links",
    defaultPath: "/",
    tabs: Array.from(TAB_ROUTES)
  });
});

app.get("/api/health", (_req, res) => {
  syncQuotaDay();
  res.json({
    ok: true,
    bakongConfigured: Boolean(BAKONG_ACCOUNT_ID && BAKONG_API_TOKEN),
    checkUrl: BAKONG_CHECK_URL,
    quotaUsedEst: dailyCheckCount,
    quotaBlocked: Date.now() < bakongQuotaBlockedUntil,
    pendingDonations: donations.size
  });
});

// Visitor counter (1 per IP + phone/device per day) + country flag & device + Discord webhook log
app.post("/api/visit", async (req, res) => {
  const ip = getClientIp(req);
  const country = await resolveCountry(req, ip);
  const countryDisplay = formatCountryWithFlag(country);
  const device = parseDeviceInfo(req.get("user-agent"));
  const tab = String(req.body?.tab || "links").slice(0, 24);
  const today = new Date().toISOString().slice(0, 10);

  if (dailyViewsState.day !== today) {
    dailyViewsState.day = today;
    dailyViewsState.keys.clear();
    persistDailyViews();
  }

  let vid = readCookie(req, "rd_vid");
  let isNewVisitor = false;
  if (!vid) {
    vid = crypto.randomBytes(16).toString("hex");
    const isSecure = req.secure || req.get("x-forwarded-proto") === "https";
    res.setHeader(
      "Set-Cookie",
      `rd_vid=${vid}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${isSecure ? "; Secure" : ""}`
    );
  }
  if (!visitorsSet.has(vid)) {
    addBoundedToSet(visitorsSet, vid, 50000);
    isNewVisitor = true;
    persistVisitors();
  }

  const dailyKey = `${today}|${hashIp(ip)}|${vid}`;
  const alreadyCountedToday = dailyViewsState.keys.has(dailyKey);

  if (!alreadyCountedToday) {
    addBoundedToSet(dailyViewsState.keys, dailyKey, 50000);
    persistDailyViews();

    statsState.totalViews += 1;
    statsState.byCountry[country] = (statsState.byCountry[country] || 0) + 1;
    statsState.byDevice[device.formFactor] = (statsState.byDevice[device.formFactor] || 0) + 1;
    persistStats();

    enqueueWebhook(DISCORD_VISIT_WEBHOOK_URL, {
      username: "ReachDawg Visits",
      embeds: [{
        title: isNewVisitor ? "🆕 New Visitor Entered" : "👀 Daily Unique Visit (+1)",
        color: isNewVisitor ? 0x38bdf8 : 0x0284c7,
        fields: [
          { name: "📊 Total Views", value: `**${statsState.totalViews.toLocaleString("en-US")}**`, inline: true },
          { name: "🌍 Country", value: `**${countryDisplay}**`, inline: true },
          { name: "📱 Device", value: `\`${device.label}\``, inline: false },
          { name: "📑 Tab", value: `\`${tab}\``, inline: true },
          { name: "👥 Unique", value: `\`${visitorsSet.size.toLocaleString("en-US")}\``, inline: true }
        ],
        timestamp: new Date().toISOString(),
        footer: { text: "reachdawg.devs.surf • /data" }
      }]
    });
  }

  return res.json({
    ok: true,
    counted: !alreadyCountedToday,
    totalViews: statsState.totalViews,
    uniqueVisitors: visitorsSet.size,
    isNewVisitor,
    country,
    countryFlag: countryFlagEmoji(country),
    countryDisplay,
    device: device.label
  });
});

function handleScoreSave(req, res, isFinalOverride = false) {
  const player = normalizeDonorName(req.body?.playerName ?? req.body?.name, Boolean(req.body?.anonymous));
  if (player.anonymous || !player.key) {
    return res.status(400).json({ error: "Player name is required to save score." });
  }

  const rawScore = Number(req.body?.score);
  if (!Number.isFinite(rawScore) || rawScore < 0) {
    return res.status(400).json({ error: "Invalid score." });
  }

  const rawCombo = Number(req.body?.maxCombo ?? req.body?.combo);
  const maxCombo = Number.isFinite(rawCombo) && rawCombo > 0
    ? Math.min(Math.floor(rawCombo), 1_000_000)
    : 0;

  const score = Math.min(Math.floor(rawScore), 1_000_000_000);
  const isFinal = Boolean(isFinalOverride || req.body?.isFinal);
  const sessionId = String(req.body?.sessionId || "").slice(0, 64);
  const now = Date.now();

  const callerToken = getCallerPlayerToken(req);
  const callerTokenHash = hashPlayerToken(callerToken);

  const existing = leaderboardState.entries.find((e) => e.key === player.key && !e.anonymous);
  if (existing?.ownerTokenHash && callerTokenHash !== existing.ownerTokenHash) {
    return res.status(409).json({
      conflict: true,
      name: existing.name,
      bestScore: Number(existing.bestScore) || 0,
      maxCombo: Number(existing.maxCombo) || 0,
      country: existing.country || "Unknown",
      countryFlag: existing.countryFlag || "🌐",
      warning: `Name "${existing.name}" is already claimed on the leaderboard. Pick another name to save.`
    });
  }

  const headerCountry = getHeaderCountry(req);
  const country = headerCountry || existing?.country || "Unknown";
  const countryFlag = headerCountry ? countryFlagEmoji(headerCountry) : (existing?.countryFlag || "🌐");

  const issuedToken = callerToken || crypto.randomBytes(16).toString("hex");
  const issuedHash = hashPlayerToken(issuedToken);

  const entry = ensureLeaderboardEntry(player.key, player.name, false, {
    country,
    countryFlag,
    ownerTokenHash: existing?.ownerTokenHash || issuedHash
  });

  const prevBest = Number(entry.bestScore) || 0;
  const savedHigher = score > prevBest;
  entry.bestScore = Math.max(prevBest, score);
  entry.maxCombo = Math.max(Number(entry.maxCombo) || 0, maxCombo);
  entry.currentScore = Math.max(Number(entry.currentScore) || 0, score);
  entry.totalScore = Math.max(Number(entry.totalScore) || 0, entry.bestScore);
  if (isFinal) {
    entry.gamesPlayed = (Number(entry.gamesPlayed) || 0) + 1;
  }
  entry.lastScoreAt = now;

  leaderboardState.txHistory.push({
    type: "score",
    sessionId,
    key: player.key,
    name: player.name,
    anonymous: false,
    country,
    countryFlag,
    score,
    maxCombo,
    amountUsd: 0,
    amountKhr: 0,
    paidAt: now
  });
  if (leaderboardState.txHistory.length > MAX_TX_HISTORY) {
    leaderboardState.txHistory = leaderboardState.txHistory.slice(-MAX_TX_HISTORY);
  }

  sortLeaderboardEntries();
  persistLeaderboard();

  const isSecure = req.secure || req.get("x-forwarded-proto") === "https";
  res.setHeader(
    "Set-Cookie",
    `rd_player_token=${encodeURIComponent(issuedToken)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${isSecure ? "; Secure" : ""}`
  );

  return res.json({
    ok: true,
    savedHigher,
    savedMidGame: !isFinal,
    playerToken: issuedToken,
    entry: {
      key: entry.key,
      name: entry.name,
      country: entry.country,
      countryFlag: entry.countryFlag,
      currentScore: entry.currentScore,
      bestScore: entry.bestScore,
      maxCombo: Number(entry.maxCombo) || 0,
      totalScore: entry.totalScore,
      gamesPlayed: entry.gamesPlayed,
      totalUsd: Number((entry.totalUsd || 0).toFixed(2)),
      totalKhr: Math.round(entry.totalKhr || 0),
      lastScoreAt: entry.lastScoreAt
    }
  });
}

app.post("/api/score/save", (req, res) => handleScoreSave(req, res, false));
app.post("/api/score/end", (req, res) => handleScoreSave(req, res, true));

app.get("/api/leaderboard/check", (req, res) => {
  const donor = normalizeDonorName(req.query?.name, false);
  if (donor.anonymous || !donor.key) {
    return res.json({ exists: false, ownedByCaller: false });
  }
  const entry = leaderboardState.entries.find((e) => e.key === donor.key && !e.anonymous);
  if (!entry) {
    return res.json({ exists: false, ownedByCaller: false });
  }
  const callerHash = hashPlayerToken(getCallerPlayerToken(req));
  const ownedByCaller = !entry.ownerTokenHash || (callerHash && callerHash === entry.ownerTokenHash);

  return res.json({
    exists: true,
    ownedByCaller,
    name: entry.name,
    totalUsd: Number((entry.totalUsd || 0).toFixed(2)),
    totalKhr: Math.round(entry.totalKhr || 0),
    donationsCount: entry.donationsCount || 0,
    bestScore: Number(entry.bestScore) || 0,
    maxCombo: Number(entry.maxCombo) || 0,
    currentScore: Number(entry.currentScore) || 0,
    bankName: entry.bankName || "Bakong",
    country: entry.country || "Unknown",
    countryFlag: entry.countryFlag || "🌐"
  });
});

app.get("/api/leaderboard", (req, res) => {
  const boardType = String(req.query?.board || "").toLowerCase() === "game" ? "game" : "luy";
  const range = ["weekly", "monthly", "alltime"].includes(String(req.query?.range || ""))
    ? String(req.query.range)
    : "alltime";
  const rawLimit = Number(req.query?.limit);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
  const board = buildBoard(boardType, range);

  return res.json({
    board: board.board,
    range: board.range,
    totalViews: statsState.totalViews,
    uniqueVisitors: visitorsSet.size,
    totalReceivedUsd: board.totalReceivedUsd,
    totalReceivedKhr: board.totalReceivedKhr,
    totalPoints: board.totalPoints,
    paidCount: board.paidCount,
    entriesCount: board.entries.length,
    topCountries: board.topCountries,
    highestPoints: getHighestPointsSummary(),
    byDevice: statsState.byDevice,
    entries: board.entries.slice(0, limit).map((e, idx) => ({
      rank: idx + 1,
      name: e.name,
      anonymous: e.anonymous,
      bankName: e.bankName,
      country: e.country,
      countryFlag: e.countryFlag,
      totalUsd: e.totalUsd,
      totalKhr: e.totalKhr,
      points: e.points,
      donationsCount: e.donationsCount,
      lastPaidAt: e.lastPaidAt,
      currentScore: e.currentScore,
      bestScore: e.bestScore,
      maxCombo: Number(e.maxCombo) || 0,
      totalScore: e.totalScore,
      gamesPlayed: e.gamesPlayed,
      lastScoreAt: e.lastScoreAt
    }))
  });
});

app.get("/api/bot-status", async (_req, res) => {
  if (cachedBotStatus && Date.now() - cachedBotStatusAt < 5000) {
    return res.json(cachedBotStatus);
  }
  if (!DISCORD_USER_ID) {
    return res.status(500).json({ online: false, error: "DISCORD_USER_ID not set" });
  }

  try {
    const [lanyardResp, botExtra] = await Promise.all([
      fetch(`${LANYARD_API_URL}/v1/users/${encodeURIComponent(DISCORD_USER_ID)}`),
      fetchOptionalBotTelemetry()
    ]);

    if (!lanyardResp.ok) {
      if (botExtra) return res.json(botExtra);
      return res.status(502).json({ online: false, error: "Lanyard HTTP error" });
    }

    const json = await lanyardResp.json().catch(() => null);
    const d = json?.data;
    if (!json?.success || !d) {
      if (botExtra) return res.json(botExtra);
      return res.status(502).json({ online: false, error: "User not tracked by Lanyard" });
    }

    const status = d.discord_status || "offline";
    const user = d.discord_user || {};
    const avatarUrl = user.avatar
      ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${user.avatar.startsWith("a_") ? "gif" : "png"}?size=128`
      : null;

    const rawActivities = Array.isArray(d.activities) ? d.activities : [];
    const customActivity = rawActivities.find((a) => a.type === 4) || null;
    const customStatus = customActivity?.state || "";
    const formattedActivities = formatLanyardActivities(d);
    const primary = formattedActivities[0] || null;

    const activityText = primary
      ? (primary.kind === "spotify"
          ? `Listening to ${primary.title}${primary.state ? ` ${primary.state}` : ""}`
          : `${primary.prefix} ${primary.name}${primary.details ? ` · ${primary.details}` : ""}`)
      : (customStatus || (status !== "offline" ? "Chilling" : "Offline"));

    const data = {
      source: "lanyard",
      online: status !== "offline",
      status,
      customStatus: customStatus ? {
        text: customStatus,
        emoji: customActivity?.emoji?.name || "",
        emojiId: customActivity?.emoji?.id || null,
        emojiAnimated: Boolean(customActivity?.emoji?.animated)
      } : null,
      activityText,
      listeningTo: d.listening_to_spotify && d.spotify ? `${d.spotify.song} — ${d.spotify.artist}` : "",
      spotify: d.listening_to_spotify && d.spotify ? d.spotify : null,
      activities: formattedActivities,
      owner: {
        id: user.id || DISCORD_USER_ID,
        username: user.username || "reachdawg",
        globalName: user.global_name || user.username || "ReachDawg",
        avatarUrl
      },
      pingMs: typeof botExtra?.pingMs === "number" ? botExtra.pingMs : null,
      startedAt: botExtra?.startedAt || null,
      vc: botExtra?.vc || null
    };

    cachedBotStatus = data;
    cachedBotStatusAt = Date.now();
    return res.json(data);
  } catch {
    return res.status(502).json({ online: false, error: "Lanyard unreachable" });
  }
});

async function handleDonateKhqr(req, res) {
  try {
    cleanupDonations();
    const rawAmount = Number(req.body?.amount);
    const currency = req.body?.currency === "KHR" ? "KHR" : "USD";
    const amount = currency === "KHR" ? Math.round(rawAmount) : rawAmount;
    const donor = normalizeDonorName(req.body?.donorName, Boolean(req.body?.anonymous));

    if (!BAKONG_ACCOUNT_ID) {
      return res.status(500).json({ error: "BAKONG_ACCOUNT_ID is not set in Railway variables." });
    }
    if (currency === "KHR") {
      if (!Number.isFinite(amount) || amount < 100 || amount > 400000000) {
        return res.status(400).json({ error: "Minimum amount is 100 ៛." });
      }
    } else if (!Number.isFinite(amount) || amount < 0.01 || amount > 100000) {
      return res.status(400).json({ error: "Minimum amount is $0.01." });
    }

    const ip = getClientIp(req);
    const country = await resolveCountry(req, ip);
    const countryFlag = countryFlagEmoji(country);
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
    const info = buildIndividualKhqrInfo(BAKONG_ACCOUNT_ID, BAKONG_MERCHANT_NAME, currency, amount, expiresAt);

    const khqr = generateKhqrPayload(info);
    const qrString = khqr?.data?.qr || khqr?.qr;
    if (!qrString) {
      return res.status(500).json({ error: khqr?.status?.message || khqr?.responseMessage || "Failed to generate KHQR." });
    }

    const md5 = String(khqr?.data?.md5 || khqr?.md5 || crypto.createHash("md5").update(qrString).digest("hex")).toLowerCase();
    const qrDataUrl = await QRCode.toDataURL(qrString, { margin: 2, width: 320 });

    const record = {
      md5, amount, currency, merchantName: BAKONG_MERCHANT_NAME, qrDataUrl,
      donorName: donor.name, donorKey: donor.key, anonymous: donor.anonymous,
      country, countryFlag,
      status: "pending", createdAt: now, expiresAt, paidAt: null,
      lastCheckedAt: 0, discordSent: false, noteSent: false, recorded: false, entryKey: ""
    };
    donations.set(md5, record);
    persistDonations();
    donateCooldownByIp.set(ip, { lastAt: now, md5, amount, currency, expiresAt });

    const formattedAmt = currency === "KHR"
      ? `${amount.toLocaleString("en-US")} ៛`
      : `$${Number(amount).toFixed(2)} USD`;

    enqueueWebhook(DISCORD_LOG_WEBHOOK_URL, {
      username: "Railway Telemetry",
      embeds: [{
        title: "🧾 KHQR Created (Pending)",
        color: 0xf59e0b,
        fields: [
          { name: "💵 Amount", value: formattedAmt, inline: true },
          { name: "👤 Donor", value: `\`${donor.anonymous ? "Anonymous" : donor.name}\``, inline: true },
          { name: "🌍 Country", value: `\`${formatCountryWithFlag(country)}\``, inline: true },
          { name: "🔑 MD5 (Full)", value: `\`${md5}\``, inline: false }
        ],
        timestamp: new Date(now).toISOString(),
        footer: { text: "reachdawg.devs.surf • Pending KHQR" }
      }]
    });

    return res.json({
      md5, amount, currency, merchantName: BAKONG_MERCHANT_NAME, expiresAt, qrDataUrl,
      donorName: donor.name, anonymous: donor.anonymous, country, countryFlag
    });
  } catch (err) {
    sendRailwayLog("error", "KHQR Generation Failed", { message: err?.message || err });
    return res.status(500).json({ error: err?.message || "KHQR generation error." });
  }
}

app.post("/api/donate", handleDonateKhqr);
app.post("/api/donate/khqr", handleDonateKhqr);

app.get("/api/donate/status/", (_req, res) => {
  return res.status(400).json({ error: "Missing md5 parameter." });
});

app.get("/api/donate/status/:md5", async (req, res) => {
  const md5 = String(req.params.md5 || "").trim().toLowerCase();
  if (!MD5_RE.test(md5)) return res.status(400).json({ error: "Invalid md5 parameter." });

  const donation = donations.get(md5);
  if (!donation) return res.status(404).json({ error: "Donation not found." });

  const checkedAt = Date.now();
  if (donation.status === "paid") {
    if (!donation.paidAt) donation.paidAt = checkedAt;
    sendPaidAlert(donation, null);
    return res.json(toPublicDonation(donation, { checkedAt }));
  }
  if (checkedAt >= donation.expiresAt) {
    donation.status = "expired";
    persistDonations();
    return res.json(toPublicDonation(donation, { checkedAt }));
  }

  if (!BAKONG_API_TOKEN) {
    return res.json({ status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, debug: "missing_token", checkedAt });
  }
  if (donation.lastCheckedAt && checkedAt - donation.lastCheckedAt < CHECK_CACHE_MS) {
    return res.json({ status: donation.status, amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, cached: true, checkedAt });
  }
  if (!canCallBakong()) {
    sendBakongQuotaReport("quota_guard", { md5 });
    return res.json({ status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, quotaExceeded: true, checkedAt });
  }
  if (inflightChecks.has(md5)) {
    return res.json(await inflightChecks.get(md5));
  }

  const checkPromise = (async () => {
    const reqStartedAt = Date.now();
    donation.lastCheckedAt = reqStartedAt;
    dailyCheckCount += 1;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let resp, rawText, data;
    try {
      resp = await fetch(BAKONG_CHECK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${BAKONG_API_TOKEN}`
        },
        body: JSON.stringify({ md5 }),
        signal: controller.signal
      });
      rawText = await resp.text().catch(() => "");
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        data = {};
      }
    } finally {
      clearTimeout(timer);
    }

    const msg = String(data?.responseMessage || "").toLowerCase();
    if (resp.status === 429 || msg.includes("daily request limit") || msg.includes("limit exceeded")) {
      dailyCheckCount = BAKONG_DAILY_LIMIT;
      blockBakongUntilNextUtcMidnight();
      sendBakongQuotaReport("daily_limit_hit", { md5, httpStatus: resp.status });
      return { status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, quotaExceeded: true, checkedAt: Date.now() };
    }

    const isPaid = resp.ok && (data?.responseCode === 0 || data?.responseCode === "0") && Boolean(data?.data);
    if (isPaid) {
      donation.status = "paid";
      if (!donation.paidAt) donation.paidAt = Date.now();
      persistDonations();
      sendPaidAlert(donation, data.data);
      return toPublicDonation(donation, { checkedAt: Date.now() });
    }

    if (!resp.ok) {
      const compactBody = rawText.replace(/\s+/g, " ").trim().slice(0, 220);
      console.warn(
        `[BAKONG CHECK NON-OK] url=${BAKONG_CHECK_URL} md5=${md5} status=${resp.status} body=${compactBody}`
      );
      if (resp.status === 503) {
        // Back off extra time on 503 so we don't hammer a failing edge
        donation.lastCheckedAt = reqStartedAt + BAKONG_503_BACKOFF_MS;
      }
      const shouldSendWebhook = resp.status !== 503 || (Date.now() - last503WebhookAt >= BAKONG_503_LOG_COOLDOWN_MS);
      if (shouldSendWebhook) {
        if (resp.status === 503) last503WebhookAt = Date.now();
        sendRailwayLog("warn", "Bakong Check Non-OK", {
          md5,
          status: resp.status,
          msg: data?.responseMessage || compactBody.slice(0, 110) || ""
        });
      }
      if (resp.status === 503) {
        return {
          status: "pending",
          bakongOk: false,
          serviceUnavailable: true,
          amount: donation.amount,
          currency: donation.currency,
          merchantName: donation.merchantName,
          bakongCode: data?.responseCode ?? null,
          bakongHttpStatus: resp.status,
          checkedAt: Date.now()
        };
      }
    }

    return {
      status: "pending",
      amount: donation.amount,
      currency: donation.currency,
      merchantName: donation.merchantName,
      bakongCode: data?.responseCode ?? null,
      bakongHttpStatus: resp.status,
      checkedAt: Date.now()
    };
  })()
    .catch((err) => {
      console.error(`[BAKONG CHECK ERROR] url=${BAKONG_CHECK_URL} md5=${md5}`, err?.message || err);
      sendRailwayLog("error", "Bakong Check Error", { md5, err: err?.message || err });
      return { status: "pending", amount: donation.amount, currency: donation.currency, merchantName: donation.merchantName, debug: "fetch_error", checkedAt: Date.now() };
    })
    .finally(() => inflightChecks.delete(md5));

  inflightChecks.set(md5, checkPromise);
  return res.json(await checkPromise);
});

function timingSafeEqualsString(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

app.post("/api/donate/confirm", (req, res) => {
  const providedSecret = req.get("x-admin-secret") || "";
  if (!ADMIN_CONFIRM_SECRET || !timingSafeEqualsString(providedSecret, ADMIN_CONFIRM_SECRET)) {
    return res.status(401).json({ error: "Unauthorized." });
  }
  const md5 = String(req.body?.md5 || "").trim().toLowerCase();
  if (!MD5_RE.test(md5)) return res.status(400).json({ error: "Invalid md5 parameter." });

  const donation = donations.get(md5);
  if (!donation) return res.status(404).json({ error: "Donation not found." });

  donation.status = "paid";
  if (!donation.paidAt) donation.paidAt = Date.now();
  persistDonations();
  sendPaidAlert(donation, {
    senderName: req.body?.senderName || "Manual Admin Confirm",
    bankName: req.body?.bankName || "Bakong",
    hash: req.body?.txId || `MANUAL-${md5.slice(0, 8)}`
  });
  return res.json({ ok: true, donation: toPublicDonation(donation) });
});

app.post("/api/donate/note", (req, res) => {
  const md5 = String(req.body?.md5 || "").trim().toLowerCase();
  const note = String(req.body?.note || "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!MD5_RE.test(md5) || !note) return res.status(400).json({ error: "Valid md5 and note are required." });

  const donation = donations.get(md5);
  if (!donation || donation.status !== "paid") return res.status(403).json({ error: "Payment not confirmed yet." });
  if (donation.noteSent) return res.json({ ok: true, duplicate: true });

  donation.noteSent = true;
  persistDonations();
  attachNoteToLeaderboard(md5, note);
  const formattedAmt = donation.currency === "KHR"
    ? `${Number(donation.amount).toLocaleString("en-US")} ៛`
    : `$${Number(donation.amount).toFixed(2)} USD`;

  enqueueWebhook(DISCORD_PAID_WEBHOOK_URL, {
    username: "ReachDawg Tip Jar",
    embeds: [{
      title: "💌 Supporter Note",
      description: `“${note}”`,
      color: 0x38bdf8,
      fields: [
        { name: "👤 From", value: `\`${donation.anonymous ? "Anonymous" : (donation.donorName || "supporter")}\``, inline: true },
        { name: "💵 Amount", value: formattedAmt, inline: true },
        { name: "🔑 MD5 (Full)", value: `\`${md5}\``, inline: false }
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

function flushAllState() {
  persistStats();
  persistVisitors();
  persistLeaderboard();
  persistDailyViews();
  persistGeoCache();
  persistDonations();
}

process.on("SIGTERM", () => {
  flushAllState();
  process.exit(0);
});
process.on("SIGINT", () => {
  flushAllState();
  process.exit(0);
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
  console.log(`ReachDawg server running on port ${PORT} (data dir: ${DATA_DIR})`);
  sendRailwayLog("info", "Service Started", { port: PORT, merchant: BAKONG_MERCHANT_NAME, tokenLoaded: Boolean(BAKONG_API_TOKEN), dataDir: DATA_DIR });
});
