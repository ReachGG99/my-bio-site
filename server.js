import express from "express";
import crypto from "crypto";
import QRCode from "qrcode";
import { BakongKHQR, khqrData, IndividualInfo } from "bakong-khqr";

const app = express();
app.use(express.json({ limit: "64kb" }));
app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const BAKONG_ACCOUNT_ID = (process.env.BAKONG_ACCOUNT_ID || "").trim();
const BAKONG_MERCHANT_NAME = (process.env.BAKONG_MERCHANT_NAME || "ReachDawg").trim();
const BAKONG_API_TOKEN = (process.env.BAKONG_API_TOKEN || process.env.BAKONG_AIP || "").trim();
const BAKONG_API_URL = (process.env.BAKONG_API_URL || "https://api-bakong.nbc.gov.kh").replace(/\/+$/, "");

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

function cleanupDonations() {
  const now = Date.now();
  for (const [key, rec] of donations.entries()) {
    if (now > rec.expiresAt + 30 * 60 * 1000) {
      donations.delete(key);
    }
  }
  while (donations.size > MAX_DONATIONS) {
    const oldestKey = donations.keys().next().value;
    if (!oldestKey) break;
    donations.delete(oldestKey);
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
  const colorMap = {
    info: 0x38bdf8,
    warn: 0xf59e0b,
    error: 0xef4444
  };
  const iconMap = {
    info: "🛰️",
    warn: "⚠️",
    error: "🛑"
  };

  const formatted = Object.entries(details)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `• **${k}:** \`${String(v).slice(0, 120)}\``)
    .join("\n");

  enqueueWebhook(DISCORD_LOG_WEBHOOK_URL, {
    username: "Railway Telemetry",
    embeds: [
      {
        title: `${iconMap[level] || "🪵"} ${title}`,
        description: formatted || "No extra details.",
        color: colorMap[level] || 0x64748b,
        timestamp: new Date().toISOString(),
        footer: { text: "reachdawg.devs.surf • Railway" }
      }
    ]
  });
}

function extractPaymentMeta(txData, donation) {
  const d = txData && typeof txData === "object" ? txData : {};
  const fromId = typeof d.fromAccountId === "string" ? d.fromAccountId.trim() : "";
  const handle = fromId.includes("@") ? fromId.split("@")[0] : "";
  const code = fromId.includes("@") ? fromId.split("@")[1].toLowerCase() : "";

  const senderName =
    d.senderName ||
    d.fromName ||
    d.payerName ||
    d.accountHolder ||
    handle ||
    "Bakong Supporter";

  const bankName =
    d.bankName ||
    d.sourceBank ||
    d.institution ||
    BANK_CODES[code] ||
    (code ? code.toUpperCase() : "Bakong / Partner Bank");

  const txId =
    d.hash ||
    d.txHash ||
    d.transactionId ||
    d.referenceId ||
    d.externalRef ||
    donation.md5.slice(0, 12);

  const amountVal = d.amount ?? donation.amount;
  const currencyVal = d.currency || donation.currency;

  return { senderName, bankName, fromId, txId, amountVal, currencyVal };
}

function sendPaidAlert(donation, txData) {
  if (donation.discordSent) return;
  donation.discordSent = true;

  const { senderName, bankName, fromId, txId, amountVal, currencyVal } = extractPaymentMeta(txData, donation);
  const formattedAmount =
    currencyVal === "KHR"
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

  if (fromId) {
    fields.splice(2, 0, { name: "🪪 Account", value: `\`${fromId}\``, inline: false });
  }

  enqueueWebhook(DISCORD_PAID_WEBHOOK_URL, {
    username: "ReachDawg Tip Jar",
    embeds: [
      {
        author: { name: "KHQR Payment Confirmed" },
        title: `💸 +${formattedAmount} received`,
        description: `✨ New tip landed on **reachdawg.devs.surf**`,
        color: 0x10b981,
        fields,
        timestamp: new Date(donation.paidAt || Date.now()).toISOString(),
        footer: { text: `${donation.merchantName} • Bakong KHQR` }
      }
    ]
  });
}

function generateKhqrPayload(info) {
  if (typeof BakongKHQR?.generateIndividual === "function") {
    return BakongKHQR.generateIndividual(info);
  }

  try {
    const client = new BakongKHQR();
    if (typeof client?.generateIndividual === "function") {
      return client.generateIndividual(info);
    }
    if (typeof client?.generate === "function") {
      return client.generate(info);
    }
  } catch {
    // Fall through
  }

  return null;
}

app.post("/api/donate", async (req, res) => {
  try {
    cleanupDonations();
    const amount = Number(req.body?.amount);
    const currency = req.body?.currency === "KHR" ? "KHR" : "USD";

    if (!BAKONG_ACCOUNT_ID) {
      sendRailwayLog("error", "Missing BAKONG_ACCOUNT_ID", { route: "/api/donate" });
      return res.status(500).json({ error: "BAKONG_ACCOUNT_ID is not set in Railway variables." });
    }
    if (!Number.isFinite(amount) || amount < 0.01 || amount > 100000) {
      return res.status(400).json({ error: "Minimum amount is $0.01." });
    }

    const ttlMs = 15 * 60 * 1000;
    const expiresAt = Date.now() + ttlMs;

    const currencyCode =
      currency === "KHR"
        ? khqrData?.currency?.khr || "KHR"
        : khqrData?.currency?.usd || "USD";

    const info = new IndividualInfo(
      BAKONG_ACCOUNT_ID,
      BAKONG_MERCHANT_NAME,
      "Phnom Penh",
      {
        currency: currencyCode,
        amount,
        expirationTimestamp: expiresAt
      }
    );

    const khqr = generateKhqrPayload(info);
    if (!khqr) {
      sendRailwayLog("error", "KHQR Library Mismatch", { route: "/api/donate" });
      return res.status(500).json({
        error: "Incompatible bakong-khqr export in this build. Check package.json version."
      });
    }

    const qrString = khqr?.data?.qr || khqr?.qr;
    if (!qrString) {
      return res.status(500).json({ error: khqr?.status?.message || "Failed to generate KHQR." });
    }

    const md5 = khqr?.data?.md5 || khqr?.md5 || crypto.createHash("md5").update(qrString).digest("hex");
    const qrDataUrl = await QRCode.toDataURL(qrString, { margin: 2, width: 320 });

    const record = {
      md5,
      amount,
      currency,
      merchantName: BAKONG_MERCHANT_NAME,
      status: "pending",
      createdAt: Date.now(),
      expiresAt,
      paidAt: null,
      discordSent: false,
      noteSent: false
    };
    donations.set(md5, record);

    return res.json({
      md5,
      amount,
      currency,
      merchantName: BAKONG_MERCHANT_NAME,
      expiresAt,
      qrDataUrl
    });
  } catch (err) {
    sendRailwayLog("error", "KHQR Generation Failed", { message: err?.message || err });
    return res.status(500).json({ error: err?.message || "KHQR generation error." });
  }
});

app.get("/api/donate/status/:md5", async (req, res) => {
  const { md5 } = req.params;
  const donation = donations.get(md5);

  if (!donation) {
    return res.status(404).json({ error: "Donation not found." });
  }
  if (donation.status === "paid") {
    return res.json(donation);
  }
  if (Date.now() >= donation.expiresAt) {
    donation.status = "expired";
    return res.json(donation);
  }
  if (!BAKONG_API_TOKEN) {
    if (!donation.missingTokenLogged) {
      donation.missingTokenLogged = true;
      console.warn("[bakong-check] BAKONG_API_TOKEN is missing");
      sendRailwayLog("warn", "Bakong Token Missing", { md5: md5.slice(0, 8) });
    }
    return res.json({
      status: "pending",
      amount: donation.amount,
      currency: donation.currency,
      merchantName: donation.merchantName,
      debug: "missing_token"
    });
  }

  try {
    const resp = await fetch(`${BAKONG_API_URL}/v1/check_transaction_by_md5`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${BAKONG_API_TOKEN}`
      },
      body: JSON.stringify({ md5 })
    });

    const data = await resp.json().catch(() => ({}));
    console.log("[bakong-check]", {
      md5: md5.slice(0, 8),
      httpStatus: resp.status,
      responseCode: data?.responseCode,
      responseMessage: data?.responseMessage,
      hasData: Boolean(data?.data)
    });

    if (!resp.ok && !donation.httpErrorLogged) {
      donation.httpErrorLogged = true;
      sendRailwayLog("warn", "Bakong API Non-200", {
        md5: md5.slice(0, 8),
        httpStatus: resp.status,
        code: data?.responseCode,
        message: data?.responseMessage
      });
    }

    const isPaid =
      resp.ok &&
      (data?.responseCode === 0 || data?.responseCode === "0") &&
      Boolean(data?.data);

    if (isPaid) {
      donation.status = "paid";
      donation.paidAt = Date.now();
      sendPaidAlert(donation, data.data);
      return res.json(donation);
    }

    return res.json({
      status: "pending",
      amount: donation.amount,
      currency: donation.currency,
      merchantName: donation.merchantName,
      bakongCode: data?.responseCode ?? null
    });
  } catch (err) {
    console.error("[bakong-check] fetch failed:", err?.message || err);
    if (!donation.fetchErrorLogged) {
      donation.fetchErrorLogged = true;
      sendRailwayLog("error", "Bakong Fetch Error", {
        md5: md5.slice(0, 8),
        error: err?.message || err
      });
    }
    return res.json({
      status: "pending",
      amount: donation.amount,
      currency: donation.currency,
      merchantName: donation.merchantName,
      debug: "fetch_error"
    });
  }
});

app.post("/api/donate/note", (req, res) => {
  const md5 = String(req.body?.md5 || "").trim();
  const note = String(req.body?.note || "").replace(/\s+/g, " ").trim().slice(0, 140);

  if (!md5 || !note) {
    return res.status(400).json({ error: "Note is required." });
  }

  const donation = donations.get(md5);
  if (!donation || donation.status !== "paid") {
    return res.status(403).json({ error: "Payment not confirmed yet." });
  }
  if (donation.noteSent) {
    return res.json({ ok: true, duplicate: true });
  }

  donation.noteSent = true;
  enqueueWebhook(DISCORD_PAID_WEBHOOK_URL, {
    username: "ReachDawg Tip Jar",
    embeds: [
      {
        title: "💌 Supporter Note",
        description: `“${note}”`,
        color: 0x38bdf8,
        fields: [
          { name: "💵 Amount", value: `$${Number(donation.amount).toFixed(2)} ${donation.currency}`, inline: true },
          { name: "🔑 Ref", value: `\`${md5.slice(0, 12)}\``, inline: true }
        ],
        timestamp: new Date().toISOString()
      }
    ]
  });

  return res.json({ ok: true });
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
  sendRailwayLog("info", "Service Started", {
    port: PORT,
    merchant: BAKONG_MERCHANT_NAME,
    tokenLoaded: Boolean(BAKONG_API_TOKEN)
  });
});
