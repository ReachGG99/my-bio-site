import express from "express";
import QRCode from "qrcode";
import { BakongKHQR, khqrData, IndividualInfo } from "bakong-khqr";

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static("public"));

// In-memory donation tracker (replace with DB/Redis in production)
const donations = new Map();

app.post("/api/donate", async (req, res) => {
  try {
    const rawAmount = Number(req.body?.amount);
    const currencyCode = req.body?.currency === "KHR" ? "KHR" : "USD";
    const currency =
      currencyCode === "KHR" ? khqrData.currency.khr : khqrData.currency.usd;

    if (!Number.isFinite(rawAmount)) {
      return res.status(400).json({ error: "Enter a valid number" });
    }

    const minAmount = currencyCode === "KHR" ? 100 : 0.01;
    if (rawAmount < minAmount) {
      return res.status(400).json({
        error: `Minimum amount is ${currencyCode === "KHR" ? "100 KHR" : "$0.01"}`
      });
    }

    const amount =
      currencyCode === "KHR"
        ? Math.round(rawAmount)
        : Math.round(rawAmount * 100) / 100;

    const accountId = process.env.BAKONG_ACCOUNT_ID;
    const merchantName = process.env.BAKONG_MERCHANT_NAME || "ReachDawg";

    if (!accountId) {
      return res
        .status(400)
        .json({ error: "Missing BAKONG_ACCOUNT_ID in Railway Variables" });
    }

    const ttlMs = 15 * 60 * 1000;
    const expirationTimestamp = Date.now() + ttlMs;

    const individualInfo = new IndividualInfo(
      accountId,
      merchantName,
      "Phnom Penh",
      {
        currency,
        amount,
        expirationTimestamp
      }
    );

    const khqr = new BakongKHQR();
    const response = khqr.generateIndividual(individualInfo);

    if (response.status.code !== 0 || !response.data?.qr) {
      return res
        .status(400)
        .json({ error: response.status.message || "KHQR generation failed" });
    }

    const qrDataUrl = await QRCode.toDataURL(response.data.qr, {
      margin: 1,
      width: 260,
      color: { dark: "#0b0f17", light: "#ffffff" }
    });

    donations.set(response.data.md5, {
      amount,
      currency: currencyCode,
      merchantName,
      status: "pending",
      createdAt: Date.now(),
      expiresAt: expirationTimestamp,
      paidAt: null
    });

    res.json({
      currency: currencyCode,
      amount,
      merchantName,
      md5: response.data.md5,
      expiresAt: expirationTimestamp,
      qrDataUrl
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to generate KHQR" });
  }
});

// Poll payment status by md5
app.get("/api/donate/status/:md5", (req, res) => {
  const record = donations.get(req.params.md5);
  if (!record) {
    return res.status(404).json({ status: "unknown" });
  }
  res.json({
    status: record.status,
    amount: record.amount,
    currency: record.currency,
    merchantName: record.merchantName,
    expiresAt: record.expiresAt,
    paidAt: record.paidAt
  });
});

// Optional test/webhook endpoint to mark a donation completed
app.post("/api/donate/confirm", (req, res) => {
  const { md5 } = req.body || {};
  const record = donations.get(md5);
  if (!record) {
    return res.status(404).json({ error: "Donation not found" });
  }
  record.status = "paid";
  record.paidAt = record.paidAt || Date.now();
  res.json({
    ok: true,
    status: "paid",
    amount: record.amount,
    currency: record.currency,
    merchantName: record.merchantName,
    paidAt: record.paidAt
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});
