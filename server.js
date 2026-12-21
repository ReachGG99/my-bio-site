import express from "express";
import QRCode from "qrcode";
import crypto from "crypto";

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static("public"));

// Generate a KHQR payload / QR image on the backend so BAKONG_TOKEN stays private.
app.post("/api/donate", async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    const currency = req.body?.currency === "KHR" ? "KHR" : "USD";

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Invalid amount" });
    }

    const token = process.env.BAKONG_TOKEN;
    const accountId = process.env.BAKONG_ACCOUNT_ID || "your_account@bakong";
    const merchantName = process.env.BAKONG_MERCHANT_NAME || "ReachDawg";

    // Replace this payload builder with your Bakong Open API / khqr SDK call if needed.
    const khqrPayload = JSON.stringify({
      accountId,
      merchantName,
      currency,
      amount,
      nonce: crypto.randomBytes(6).toString("hex")
    });

    const md5 = crypto.createHash("md5").update(khqrPayload).digest("hex");
    const qrDataUrl = await QRCode.toDataURL(khqrPayload, {
      margin: 1,
      width: 260,
      color: { dark: "#0b0f17", light: "#ffffff" }
    });

    // Optional: verify `token` is set before calling live Bakong check endpoints.
    res.json({
      currency,
      amount,
      md5,
      hasToken: Boolean(token),
      qrDataUrl
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to generate KHQR" });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
