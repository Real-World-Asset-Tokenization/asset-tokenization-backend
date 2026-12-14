import express from "express";
import User from "../models/User.js";
import { Notification } from "../models/Notification.js";
import { protect } from "../middleware/auth.js";

const router = express.Router();
router.use(protect);

// Notifications are addressed to a wallet, so they belong to whoever the wallet is linked to.
async function walletOf(req) {
  const user = await User.findById(req.user.userId).select("walletAddress").lean();
  return user?.walletAddress ? user.walletAddress.toLowerCase() : null;
}

/** GET /api/notifications : the signed-in user's unread messages (newest first) and how many there are. */
router.get("/", async (req, res) => {
  try {
    const recipient = await walletOf(req);
    if (!recipient) return res.json({ success: true, unread: 0, data: [] });
    const data = await Notification.find({ recipient, readAt: null }).sort({ createdAt: -1 }).limit(50).lean();
    res.json({ success: true, unread: data.length, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** POST /api/notifications/read-all */
router.post("/read-all", async (req, res) => {
  try {
    const recipient = await walletOf(req);
    if (recipient) await Notification.updateMany({ recipient, readAt: null }, { readAt: new Date() });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** POST /api/notifications/:id/read */
router.post("/:id/read", async (req, res) => {
  try {
    const recipient = await walletOf(req);
    if (recipient) await Notification.updateOne({ _id: req.params.id, recipient, readAt: null }, { readAt: new Date() });
    res.json({ success: true });
  } catch (err) {
    res.status(err.name === "CastError" ? 400 : 500).json({ success: false, message: err.message });
  }
});

export default router;
