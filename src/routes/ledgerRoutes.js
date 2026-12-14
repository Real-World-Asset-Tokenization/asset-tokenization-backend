import express from "express";
import { ethers } from "ethers";
import { getAssetLedger, getWalletHistory, verifyTransaction } from "../services/ownershipLedgerService.js";

// Read-only. Everything returned is public chain data, so no sign-in is needed: investors can check records themselves.
const router = express.Router();

const validAssetId = (value) => /^[1-9]\d{0,9}$/.test(String(value));
const fail = (res, err) => res.status(500).json({ success: false, message: err.shortMessage || err.message });

/** GET /api/ledger/tx/:txHash  Verify one transaction against the chain and the ownership ledger. */
router.get("/tx/:txHash", async (req, res) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(req.params.txHash)) {
    return res.status(400).json({ success: false, message: "A transaction hash is 0x followed by 64 hex characters." });
  }
  try {
    res.json({ success: true, data: await verifyTransaction(req.params.txHash) });
  } catch (err) {
    fail(res, err);
  }
});

/** GET /api/ledger/:assetId  Holders, every transfer, and the integrity checks for one asset. */
router.get("/:assetId", async (req, res) => {
  if (!validAssetId(req.params.assetId)) return res.status(400).json({ success: false, message: "Invalid asset id." });
  try {
    res.json({ success: true, data: await getAssetLedger(req.params.assetId) });
  } catch (err) {
    fail(res, err);
  }
});

/** GET /api/ledger/:assetId/wallet/:address  One wallet's verified balance and transfers. */
router.get("/:assetId/wallet/:address", async (req, res) => {
  if (!validAssetId(req.params.assetId)) return res.status(400).json({ success: false, message: "Invalid asset id." });
  if (!ethers.isAddress(req.params.address)) return res.status(400).json({ success: false, message: "Invalid wallet address." });
  try {
    res.json({ success: true, data: await getWalletHistory(req.params.assetId, req.params.address) });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
