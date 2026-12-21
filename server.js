import "dotenv/config";
import crypto from "crypto";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set("trust proxy", 1); // Needed on Railway so x-forwarded-for reflects real client IP
app.use(express.json({ limit: "64kb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = Number(process.env.PORT || 3000);

// Bakong / app config
const BAKONG_BASE_URL = (process.env.BAKONG_BASE_URL || "https://api-bakong.nbc.gov.kh").replace(/\/+$/, "");
const BAKONG_TOKEN = process.env.BAKONG_TOKEN || "";
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || "";
const MERCHANT_NAME = process.env.MERCHANT_NAME || "ReachDawg";
const QR_TTL_MS = 15 * 60 * 1000;

// Anti-spam / quota-saving config
const COOLDOWN_MS = Number(process.env.KHQR_COOLDOWN_MS || 30_000);
const REUSE_WINDOW_MS = Number(process.env.KHQR_REUSE_WINDOW_MS || 2 * 60 * 1000);
const STATUS_CACHE_MS = Number(process.env.KHQR_STATUS_CACHE_MS || 12_000);

// In-memory stores (swap for Redis/DB if you scale to multiple Railway replicas)
const donateCooldown = new Map(); // ip -> { lastAt, lastQr, expiresAt }
const donationsByMd5 = new Map(); // md5 -> { amount, currency, merchantName, createdAt, expiresAt, paid, paidAt, noteSent }
const statusCache = new Map(); // md5 -> { checkedAt, payload }

function getClientIp(req) {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.length > 0) {
    return xf.split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function normalizeAmount(raw, currency) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  if (currency === "KHR") {
    const rounded = Math.round(num);
    return rounded >= 100 ? rounded : null;
  }
  const rounded = Math.round(num * 100) / 100;
  return rounded >= 0.01 ? rounded : null;
}

/**
 * Replace this with your actual KHQR string + QR data URL builder
 * (e.g. `bakong-khqr` + `qrcode`).
 */
async function createKhqr({ amount, currency }) {
  const expiresAt = Date.now() + QR_TTL_MS;
  const md5 = crypto.createHash("md5").update(`${MERCHANT_NAME}:${amount}:${currency}:${Date.now()}:${crypto.randomUUID()}`).digest("hex");

  // Placeholder QR image if you haven't hooked up `qrcode` yet
  const qrDataUrl =
    process.env.FALLBACK_QR_DATA_URL ||
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

  return {
    md5,
    amount,
    currency,
    merchantName: MERCHANT_NAME,
    expiresAt,
    qrDataUrl
  };
}

/**
 * Checks Bakong transaction status by MD5.
 */
async function checkBakongPaid(md5) {
  const record = donationsByMd5.get(md5);
  if (record?.paid) {
    return {
      md5,
      status: "paid",
      paid: true,
      amount: record.amount,
      currency: record.currency,
      merchantName: record.merchantName,
      paidAt: record.paidAt
    };
  }

  if (!BAKONG_TOKEN) {
    return { md5, status: "pending", paid: false };
  }

  const res = await fetch(`${BAKONG_BASE_URL}/v1/check_transaction_by_md5`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${BAKONG_TOKEN}`
    },
    body: JSON.stringify({ md5 })
  });

  if (res.status === 429) {
    return { md5, status: "pending", paid: false, quotaExceeded: true };
  }

  if (!res.ok) {
    return { md5, status: "pending", paid: false };
  }

  const data = await res.json().catch(() => ({}));
  const isPaid = data?.responseCode === 0 && Boolean(data?.data);

  if (isPaid && record) {
    record.paid = true;
    record.paidAt = Date.now();
  }

  return {
    md5,
    status: isPaid ? "paid" : "pending",
    paid: isPaid,
    amount: record?.amount,
    currency: record?.currency || "USD",
    merchantName: record?.merchantName || MERCHANT_NAME,
    paidAt: record?.paidAt || Date.now()
  };
}

async function sendDiscordNote({ md5, note, donation }) {
  if (!DISCORD_WEBHOOK_URL) return false;

  const amtText = donation
    ? `$${Number(donation.amount).toFixed(2)} ${donation.currency || "USD"}`
    : "Unknown amount";

  const res = await fetch(DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      embeds: [
        {
          title: "New Som Luy Note",
          color: 0x0891b2,
          fields: [
            { name: "Amount", value: amtText, inline: true },
            { name: "Reference", value: `\`${md5.slice(0, 12)}\``, inline: true },
            { name: "Note", value: note }
          ],
          timestamp: new Date().toISOString()
        }
      ]
    })
  });

  return res.ok;
}

// Periodic cleanup of expired entries
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of donateCooldown.entries()) {
    if (now - entry.lastAt > Math.max(REUSE_WINDOW_MS, QR_TTL_MS)) {
      donateCooldown.delete(ip);
    }
  }
  for (const [md5, rec] of donationsByMd5.entries()) {
    if (now > rec.expiresAt + 60 * 60 * 1000) {
      donationsByMd5.delete(md5);
      statusCache.delete(md5);
    }
  }
}, 5 * 60 * 1000).unref();

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/donate", async (req, res) => {
  try {
    const currency = req.body?.currency === "KHR" ? "KHR" : "USD";
    const amount = normalizeAmount(req.body?.amount, currency);
    if (!amount) {
      return res.status(400).json({ error: "Minimum amount is $0.01" });
    }

    const ip = getClientIp(req);
    const now = Date.now();
    const entry = donateCooldown.get(ip);

    // Reuse active QR if same IP + same amount within reuse window
    if (
      entry &&
      entry.lastQr &&
      now < entry.expiresAt &&
      now - entry.lastAt < REUSE_WINDOW_MS &&
      Number(entry.lastQr.amount) === amount &&
      entry.lastQr.currency === currency
    ) {
      const retryAfterSec = Math.max(1, Math.ceil((COOLDOWN_MS - (now - entry.lastAt)) / 1000));
      return res.status(429).json({
        ...entry.lastQr,
        reused: true,
        retryAfterSec,
        error: `Reusing active KHQR. Wait ${retryAfterSec}s before generating a new one.`
      });
    }

    // Enforce per-IP cooldown
    if (entry && now - entry.lastAt < COOLDOWN_MS) {
      const retryAfterSec = Math.ceil((COOLDOWN_MS - (now - entry.lastAt)) / 1000);
      return res.status(429).json({
        error: `Cooldown active. Try again in ${retryAfterSec}s.`,
        retryAfterSec
      });
    }

    const created = await createKhqr({ amount, currency });

    donationsByMd5.set(created.md5, {
      amount: created.amount,
      currency: created.currency,
      merchantName: created.merchantName,
      createdAt: now,
      expiresAt: created.expiresAt,
      paid: false,
      paidAt: null,
      noteSent: false
    });

    donateCooldown.set(ip, {
      lastAt: now,
      lastQr: created,
      expiresAt: created.expiresAt
    });

    return res.json(created);
  } catch (err) {
    console.error("POST /api/donate failed:", err);
    return res.status(500).json({ error: "Failed to generate KHQR" });
  }
});

app.get("/api/donate/status/:md5", async (req, res) => {
  const md5 = String(req.params.md5 || "").trim().toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(md5)) {
    return res.status(400).json({ error: "Invalid reference" });
  }

  const now = Date.now();
  const cached = statusCache.get(md5);
  if (cached && now - cached.checkedAt < STATUS_CACHE_MS) {
    return res.json(cached.payload);
  }

  try {
    const info = await checkBakongPaid(md5);
    statusCache.set(md5, { checkedAt: now, payload: info });
    return res.json(info);
  } catch (err) {
    console.error("GET /api/donate/status failed:", err);
    return res.status(500).json({ error: "Status check failed" });
  }
});

app.post("/api/donate/note", async (req, res) => {
  const md5 = String(req.body?.md5 || "").trim().toLowerCase();
  const note = String(req.body?.note || "").replace(/\s+/g, " ").trim().slice(0, 140);

  if (!/^[a-f0-9]{32}$/.test(md5) || !note) {
    return res.status(400).json({ error: "Missing reference or note" });
  }

  const donation = donationsByMd5.get(md5);
  if (!donation) {
    return res.status(404).json({ error: "Donation not found" });
  }

  if (donation.noteSent) {
    return res.json({ ok: true, duplicate: true });
  }

  try {
    await sendDiscordNote({ md5, note, donation });
    donation.noteSent = true;
    return res.json({ ok: true });
  } catch (err) {
    console.error("POST /api/donate/note failed:", err);
    return res.status(500).json({ error: "Failed to send note" });
  }
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`Server listening on :${PORT}`);
});
