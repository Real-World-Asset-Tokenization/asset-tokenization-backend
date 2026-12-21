import express from "express";
import {
  explainAssetMatch,
  getMyPreference,
  matchListings,
  matchRealAssets,
  saveMyPreference,
} from "../controllers/recommendationController.js";
import { protect } from "../middleware/auth.js";
import { requireDatabase } from "../middleware/requireDatabase.js";

const router = express.Router();

// 2021 Colombo land market benchmark (static dataset via predict_match.py)
router.post("/match", matchListings);

// Real investor preference profile & live tokenized property decision support
router.get("/profile", protect, requireDatabase, getMyPreference);
router.put("/profile", protect, requireDatabase, saveMyPreference);
router.get("/assets", protect, requireDatabase, matchRealAssets);
router.post("/assets", protect, requireDatabase, matchRealAssets);
router.get("/assets/:assetId/explain", protect, requireDatabase, explainAssetMatch);

export default router;
