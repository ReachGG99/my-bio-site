import express from "express";
import QRCode from "qrcode";
import { BakongKHQR, khqrData, IndividualInfo } from "bakong-khqr";

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static("public"));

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

    const individualInfo = new IndividualInfo(
      accountId,
      merchantName,
      "Phnom Penh",
      {
        currency,
        amount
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

    res.json({
      currency: currencyCode,
      amount,
      md5: response.data.md5,
      qrDataUrl
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to generate KHQR" });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});
