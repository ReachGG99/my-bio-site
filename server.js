import express from "express";
import crypto from "crypto";
import QRCode from "qrcode";
import { BakongKHQR, khqrData, IndividualInfo } from "bakong-khqr";

const app = express();
app.use(express.json());
app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const BAKONG_ACCOUNT_ID = (process.env.BAKONG_ACCOUNT_ID || "").trim();
const BAKONG_MERCHANT_NAME = (process.env.BAKONG_MERCHANT_NAME || "ReachDawg").trim();
const BAKONG_API_TOKEN = (process.env.BAKONG_API_TOKEN || "").trim();
const BAKONG_API_URL = (process.env.BAKONG_API_URL || "https://api-bakong.nbc.gov.kh").replace(/\/+$/, "");

const donations = new Map();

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
    // Fall through to error below
  }

  return null;
}

app.post("/api/donate", async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    const currency = req.body?.currency === "KHR" ? "KHR" : "USD";

    if (!BAKONG_ACCOUNT_ID) {
      return res.status(500).json({ error: "BAKONG_ACCOUNT_ID is not set in Railway variables." });
    }
    if (!Number.isFinite(amount) || amount < 0.01) {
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
      paidAt: null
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
    console.warn("[bakong-check] BAKONG_API_TOKEN is missing");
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

    const isPaid =
      resp.ok &&
      (data?.responseCode === 0 || data?.responseCode === "0") &&
      Boolean(data?.data);

    if (isPaid) {
      donation.status = "paid";
      donation.paidAt = Date.now();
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
    return res.json({
      status: "pending",
      amount: donation.amount,
      currency: donation.currency,
      merchantName: donation.merchantName,
      debug: "fetch_error"
    });
  }
});

app.listen(PORT, () => {
  console.log(`ReachDawg server running on port ${PORT}`);
});
