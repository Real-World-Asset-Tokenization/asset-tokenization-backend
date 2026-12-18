import {
  explainTokenizedAsset,
  getInvestorPreference,
  readProfile,
  saveInvestorPreference,
  scoreProfile,
  scoreRealTokenizedAssets,
} from "../services/recommendationService.js";

export async function matchListings(req, res, next) {
  try {
    const profile = readProfile(req.body);
    const data = await scoreProfile(profile);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function getMyPreference(req, res, next) {
  try {
    const data = await getInvestorPreference(req.user.userId);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function saveMyPreference(req, res, next) {
  try {
    const data = await saveInvestorPreference(req.user.userId, req.body);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function matchRealAssets(req, res, next) {
  try {
    const override = req.method === "POST" ? req.body : req.query;
    const data = await scoreRealTokenizedAssets(req.user.userId, override);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function explainAssetMatch(req, res, next) {
  try {
    const data = await explainTokenizedAsset(req.user.userId, req.params.assetId);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
