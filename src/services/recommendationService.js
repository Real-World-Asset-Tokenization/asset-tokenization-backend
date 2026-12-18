import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Asset } from "../models/Asset.js";
import { TokenizationRecord } from "../models/TokenizationRecord.js";
import { PropertyValuation } from "../models/PropertyValuation.js";
import { SignedOrder } from "../models/SignedOrder.js";
import { InvestorPreference } from "../models/InvestorPreference.js";
import { syncAllWithChain } from "./chainSyncService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MODEL_ROOT = path.resolve(
  __dirname,
  "../../../AI-Supported-Investor-Decision-Support-System"
);

const PREDICT_SCRIPT = path.join(MODEL_ROOT, "ml", "serve", "predict_match.py");
const SCORE_DEMO_SCRIPT = path.join(MODEL_ROOT, "ml", "serve", "score_demo.py");
const WORKER_SCRIPT = path.join(MODEL_ROOT, "ml", "serve", "worker.py");

const LOCATIONS = new Set(["colombo", "other_urban", "suburban_rural"]);
const TYPES = new Set(["residential", "commercial", "land"]);
const GOALS = new Set(["income", "growth", "preserve", "mix"]);
const DROP_REACTIONS = new Set(["sell_all", "sell_some", "hold", "buy_more"]);

const FORT_COORDS = { lat: 6.9344, lon: 79.8428 };
const BANNED_EXPLANATION = /\b(guaranteed|guarantee|risk-free|best investment|safe investment|safe)\b/i;

function resolvePython() {
  if (process.env.PYTHON_PATH && fs.existsSync(process.env.PYTHON_PATH)) {
    return process.env.PYTHON_PATH;
  }
  const local = path.join(
    process.env.LOCALAPPDATA || "",
    "Programs",
    "Python",
    "Python312",
    "python.exe"
  );
  if (fs.existsSync(local)) {
    return local;
  }
  return "python";
}

function runPythonJson(scriptPath, payload) {
  if (!fs.existsSync(scriptPath)) {
    const error = new Error("The land-match script was not found.");
    error.status = 500;
    throw error;
  }

  const python = resolvePython();

  return new Promise((resolve, reject) => {
    const child = spawn(python, [scriptPath], {
      cwd: MODEL_ROOT,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      const error = new Error("The land-match model took too long.");
      error.status = 504;
      reject(error);
    }, 120000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      err.status = 500;
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const error = new Error(
          stderr.trim().split("\n").slice(-3).join(" ") || "The land-match model failed."
        );
        error.status = 500;
        reject(error);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        const error = new Error("The land-match model returned an unreadable result.");
        error.status = 500;
        reject(error);
      }
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

function cleanPref(value, allowed) {
  if (value == null || value === "") {
    return "";
  }
  const tokens = String(value)
    .split("|")
    .map((token) => token.trim())
    .filter((token) => allowed.has(token));
  return [...new Set(tokens)].join("|");
}

export function readProfile(body) {
  const budget = Number(body?.budgetLkr);
  if (!Number.isFinite(budget) || budget <= 0 || budget > 500_000_000) {
    const error = new Error("Enter a budget in rupees between 1 and 500,000,000.");
    error.status = 400;
    throw error;
  }
  const horizonMonths = Number(body?.horizonMonths);
  const riskAcceptancePct = Number(body?.riskAcceptancePct);
  const liquidityMonths = Number(body?.liquidityMonths);
  const experienceYears = Number(body?.experienceYears);

  return {
    budgetLkr: budget,
    locPref: cleanPref(body?.locPref, LOCATIONS),
    typePref: cleanPref(body?.typePref, TYPES),
    goal: GOALS.has(body?.goal) ? body.goal : "mix",
    horizonMonths: Number.isFinite(horizonMonths) && horizonMonths > 0 ? Math.min(600, Math.round(horizonMonths)) : 24,
    riskAcceptancePct:
      Number.isFinite(riskAcceptancePct) && riskAcceptancePct >= 0
        ? Math.min(100, Math.round(riskAcceptancePct))
        : 20,
    liquidityMonths:
      Number.isFinite(liquidityMonths) && liquidityMonths > 0
        ? Math.min(600, Math.round(liquidityMonths))
        : 36,
    experienceYears:
      Number.isFinite(experienceYears) && experienceYears >= 0
        ? Math.min(80, Math.round(experienceYears))
        : 0,
    dropReaction: DROP_REACTIONS.has(body?.dropReaction) ? body.dropReaction : "hold",
  };
}

let workerChild = null;
let workerReadyPromise = null;
let workerBuffer = "";
let nextReqId = 1;
const pendingWorkerReqs = new Map();

function resetWorker(reason) {
  for (const [, entry] of pendingWorkerReqs) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason || "Model worker stopped."));
  }
  pendingWorkerReqs.clear();
  workerChild = null;
  workerReadyPromise = null;
  workerBuffer = "";
}

function ensureWorker() {
  if (workerReadyPromise && workerChild && !workerChild.killed) {
    return workerReadyPromise;
  }
  if (!fs.existsSync(WORKER_SCRIPT)) {
    return Promise.reject(new Error("Worker script missing"));
  }

  const python = resolvePython();
  const child = spawn(python, [WORKER_SCRIPT], {
    cwd: MODEL_ROOT,
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  workerChild = child;
  workerBuffer = "";

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString().trim();
    if (text) console.warn("[ml-worker]", text);
  });

  workerReadyPromise = new Promise((resolve, reject) => {
    let settled = false;
    const bootTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch {}
        resetWorker("Model worker boot timed out");
        reject(new Error("Model worker boot timed out"));
      }
    }, 60000);

    child.stdout.on("data", (chunk) => {
      workerBuffer += chunk.toString();
      let idx;
      while ((idx = workerBuffer.indexOf("\n")) !== -1) {
        const line = workerBuffer.slice(0, idx).trim();
        workerBuffer = workerBuffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.ready && !settled) {
          settled = true;
          clearTimeout(bootTimer);
          resolve();
          continue;
        }
        if (msg.id != null && pendingWorkerReqs.has(msg.id)) {
          const entry = pendingWorkerReqs.get(msg.id);
          pendingWorkerReqs.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg.data);
          else {
            const err = new Error(msg.error || "The land-match model failed.");
            err.status = 500;
            entry.reject(err);
          }
        }
      }
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(bootTimer);
        reject(err);
      }
      resetWorker(err.message);
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(bootTimer);
        reject(new Error(`Model worker exited with code ${code}`));
      }
      resetWorker(`Model worker exited with code ${code}`);
    });
  });

  return workerReadyPromise;
}

async function runModelTask(task, fallbackScript, payload) {
  try {
    await ensureWorker();
    const id = nextReqId++;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWorkerReqs.delete(id);
        const error = new Error("The land-match model took too long.");
        error.status = 504;
        reject(error);
      }, 60000);
      pendingWorkerReqs.set(id, { resolve, reject, timer });
      workerChild.stdin.write(JSON.stringify({ id, task, payload }) + "\n");
    });
  } catch {
    return runPythonJson(fallbackScript, payload);
  }
}

export function warmRecommendationWorker() {
  ensureWorker().catch((err) => {
    console.warn("[ml-worker] Warm-up skipped:", err.message);
  });
}

export async function scoreProfile(profile) {
  return runModelTask("score_market", PREDICT_SCRIPT, {
    budgetLkr: profile.budgetLkr,
    locPref: profile.locPref,
    typePref: profile.typePref,
  });
}

export async function getInvestorPreference(userId) {
  const pref = await InvestorPreference.findOne({ userId }).lean();
  if (!pref) return null;
  return {
    budgetLkr: pref.budgetLkr,
    locPref: pref.locPref || "",
    typePref: pref.typePref || "",
    goal: pref.goal || "mix",
    horizonMonths: pref.horizonMonths ?? 24,
    riskAcceptancePct: pref.riskAcceptancePct ?? 20,
    liquidityMonths: pref.liquidityMonths ?? 36,
    experienceYears: pref.experienceYears ?? 0,
    dropReaction: pref.dropReaction || "hold",
    updatedAt: pref.updatedAt,
  };
}

export async function saveInvestorPreference(userId, body) {
  const cleaned = readProfile(body);
  const updated = await InvestorPreference.findOneAndUpdate(
    { userId },
    { $set: { userId, ...cleaned } },
    { upsert: true, new: true, runValidators: true }
  ).lean();

  return {
    budgetLkr: updated.budgetLkr,
    locPref: updated.locPref || "",
    typePref: updated.typePref || "",
    goal: updated.goal || "mix",
    horizonMonths: updated.horizonMonths,
    riskAcceptancePct: updated.riskAcceptancePct,
    liquidityMonths: updated.liquidityMonths,
    experienceYears: updated.experienceYears,
    dropReaction: updated.dropReaction,
    updatedAt: updated.updatedAt,
  };
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function inferLocationMetrics(asset) {
  const lat = Number(asset?.coordinates?.latitude);
  const lon = Number(asset?.coordinates?.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
    const km = Number(haversineKm(FORT_COORDS.lat, FORT_COORDS.lon, lat, lon).toFixed(2));
    const band = km <= 8.5 ? "colombo" : km <= 20 ? "other_urban" : "suburban_rural";
    return { distanceFromFort: km, locationBand: band, locationEstimated: false };
  }

  const text = String(asset?.location || "").toLowerCase();
  // Text fallback when coordinates were not saved on the property
  if (/\bcolombo\b|\bkollupitiya\b|\bbambalapitiya\b|\bborella\b|\bcinnamon\b|\bfort\b|\bnarahenpita\b|\bwellawatte\b/.test(text)) {
    return { distanceFromFort: 5.0, locationBand: "colombo", locationEstimated: true };
  }
  if (/\bdehiwala\b|\bmount lavinia\b|\bnugegoda\b|\bmaharagama\b|\bkotte\b|\bbattaramulla\b|\bmalabe\b|\bpiliyandala\b|\bmoratuwa\b|\bkelaniya\b|\bkadawatha\b|\bwattala\b|\bja-ela\b/.test(text)) {
    return { distanceFromFort: 13.5, locationBand: "other_urban", locationEstimated: true };
  }
  return { distanceFromFort: 35.0, locationBand: "suburban_rural", locationEstimated: true };
}

function inferLandType(asset) {
  const prop = String(asset?.propertyType || "").trim();
  const kind = String(asset?.assetType || "").trim();
  const combined = `${prop} ${kind}`.toLowerCase();
  if (combined.includes("commercial") && combined.includes("residential")) return "Residential, Commercial";
  if (combined.includes("commercial") || combined.includes("office") || combined.includes("retail") || combined.includes("warehouse") || combined.includes("arcade")) {
    return "Commercial";
  }
  if (combined.includes("agricultur") || combined.includes("tea") || combined.includes("estate")) {
    return "Agricultural";
  }
  if (combined.includes("residential") || combined.includes("villa") || combined.includes("house") || combined.includes("apartment") || combined.includes("penthouse")) {
    return "Residential";
  }
  return prop || "Land";
}

function priceOk(profile, prop) {
  return Number(prop.pricePerPerch) <= Number(profile.budgetLkr);
}

function locationOk(profile, prop) {
  const pref = String(profile.locPref || "").trim();
  if (!pref) return true;
  return pref.split("|").includes(prop.locationBand);
}

function typeOk(profile, prop) {
  const pref = String(profile.typePref || "").trim();
  if (!pref) return true;
  const tokens = pref.split("|");
  if (tokens.includes("land")) return true;
  const text = String(prop.landType || "").toLowerCase();
  if (tokens.includes("residential") && text.includes("residential")) return true;
  if (tokens.includes("commercial") && text.includes("commercial")) return true;
  return false;
}

function buildReasons(profile, prop) {
  const notes = [];
  const tokenPrice = Math.round(Number(prop.sharePriceLKR || 0));
  const budget = Math.round(Number(profile.budgetLkr || 0));

  if (priceOk(profile, prop)) {
    notes.push(
      `Entry price per token is LKR ${tokenPrice.toLocaleString("en-LK")}, within your stated budget of LKR ${budget.toLocaleString("en-LK")}.`
    );
  } else {
    notes.push(
      `Entry price per token is LKR ${tokenPrice.toLocaleString("en-LK")}, above your stated budget of LKR ${budget.toLocaleString("en-LK")}.`
    );
  }

  const bandLabel = prop.locationBand.replace("_", " ");
  const distNote = prop.locationEstimated
    ? `estimated as ${bandLabel} from its address`
    : `${prop.distanceFromFort} km from Colombo Fort (${bandLabel})`;

  if (!String(profile.locPref || "").trim()) {
    notes.push(`Located in ${prop.location} (${distNote}). No location filter was set.`);
  } else if (locationOk(profile, prop)) {
    notes.push(`Located in ${prop.location} (${distNote}), matching your location preference.`);
  } else {
    notes.push(`Located in ${prop.location} (${distNote}), outside your selected location preference.`);
  }

  if (typeOk(profile, prop)) {
    notes.push(`Property type (${prop.landType}) fits your preference.`);
  } else {
    notes.push(`Property type (${prop.landType}) differs from your selected property type.`);
  }

  return notes;
}

function behavioralConsistencyNote(profile) {
  if (profile.riskAcceptancePct >= 40 && profile.dropReaction === "sell_all") {
    return "Consistency note: your profile accepts large price swings (>= 40%) but selects 'sell all' on a 20% drop. Review your risk comfort before committing funds.";
  }
  if (profile.riskAcceptancePct <= 10 && profile.dropReaction === "buy_more") {
    return "Consistency note: your profile indicates low risk acceptance (<= 10%) while choosing 'buy more' on a 20% drop.";
  }
  return null;
}

function computeRiskClass(asset, prop) {
  const docRisk = Number(asset?.riskScore);
  // Higher document risk score in pipeline means higher trust (0-100); if absent, check liquidity
  if (Number.isFinite(docRisk) && docRisk < 75) return "High";
  if (prop.activeOrderCount === 0) return "Medium";
  return "Low";
}

async function loadEligibleTokenizedProperties() {
  const tStart = Date.now();
  // Reconcile DB state with chain when Hardhat RPC is reachable quickly; cap wait so slow/external RPCs never stall AI Match.
  await Promise.race([
    syncAllWithChain().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 800)),
  ]);
  const tSync = Date.now();

  const nowSec = Math.floor(Date.now() / 1000);
  const [tokenizedAssets, records, publishedVals, activeOrders] = await Promise.all([
    Asset.find({ status: "Tokenized" }),
    TokenizationRecord.find({ tokenizationStatus: "TOKENIZED" }),
    PropertyValuation.find({ status: "PUBLISHED" }).sort({ assetId: 1, valuationVersion: -1 }).lean().catch(() => []),
    SignedOrder.find({
      status: "Active",
      $or: [{ expiry: 0 }, { expiry: { $gt: nowSec } }],
    }).lean().catch(() => []),
  ]);

  const seenAssetIds = new Set(tokenizedAssets.map((a) => Number(a.assetId)));
  const missingRecordIds = records
    .map((r) => Number(r.assetId))
    .filter((id) => !seenAssetIds.has(id));
  const extraAssets = missingRecordIds.length
    ? await Promise.all(missingRecordIds.map((id) => Asset.findOne({ assetId: id }).catch(() => null)))
    : [];
  const eligible = [...tokenizedAssets, ...extraAssets.filter(Boolean)];
  const tDb = Date.now();
  console.log(
    `[recommendations] chainSync=${tSync - tStart}ms db=${tDb - tSync}ms eligible=${eligible.length}`
  );

  const recordByAssetId = new Map(records.map((r) => [Number(r.assetId), r]));
  const latestValByAssetId = new Map();
  for (const val of publishedVals) {
    const id = Number(val.assetId);
    if (!latestValByAssetId.has(id)) latestValByAssetId.set(id, val);
  }
  const orderCountByTokenId = new Map();
  for (const ord of activeOrders) {
    const id = Number(ord.assetId);
    orderCountByTokenId.set(id, (orderCountByTokenId.get(id) || 0) + 1);
  }

  return eligible.map((asset) => {
    const assetId = Number(asset.assetId);
    const record = recordByAssetId.get(assetId);
    const tokenId = Number(asset.blockchainAssetId ?? record?.tokenId ?? assetId);
    const latestVal = latestValByAssetId.get(tokenId) || latestValByAssetId.get(assetId);

    const totalShares = Number(record?.approvedTokenSupply ?? asset.totalShares ?? 1);
    const valuationLKR = latestVal?.approvedValue
      ? Number(latestVal.approvedValue)
      : Number(record?.approvedValuation ?? asset.valuationLKR ?? asset.valuation ?? 0);
    const sharePriceLKR =
      totalShares > 0 && valuationLKR > 0
        ? Math.round(valuationLKR / totalShares)
        : Number(asset.sharePriceLKR || 0);

    const loc = inferLocationMetrics(asset);
    const landType = inferLandType(asset);
    const activeOrderCount = orderCountByTokenId.get(tokenId) || 0;

    return {
      propertyId: String(assetId),
      assetId,
      tokenId,
      name: asset.name || asset.assetName,
      symbol: asset.symbol,
      location: asset.location || "Sri Lanka",
      propertyType: asset.propertyType || "Real Estate",
      landType,
      imageUrl: asset.imageUrl || asset.images?.[0]?.url || "",
      valuationLKR,
      totalShares,
      sharePriceLKR,
      // score_demo.py compares pricePerPerch against budgetLkr; for tokenized assets we pass token entry price
      pricePerPerch: sharePriceLKR,
      landSizePerches: Number(asset.landSizePerches || 10),
      distanceFromFort: loc.distanceFromFort,
      locationBand: loc.locationBand,
      locationEstimated: loc.locationEstimated,
      valuationDate: latestVal?.valuationEffectiveDate || record?.valuationDate || null,
      valuationVersion: latestVal?.valuationVersion || null,
      activeOrderCount,
      verificationStatus: asset.verificationStatus || "approved",
      status: asset.status || "Tokenized",
      riskClass: computeRiskClass(asset, { activeOrderCount }),
      missing: [
        ...(asset.landSizePerches ? [] : ["Land size (perches)"]),
        ...(latestVal?.valuationEffectiveDate || record?.valuationDate ? [] : ["Explicit valuation date"]),
        "Rental yield & lock-in schedule (not stored on-chain)",
      ],
    };
  });
}

export async function scoreRealTokenizedAssets(userId, overrideBody = null) {
  const saved = await getInvestorPreference(userId);
  const profile = overrideBody?.budgetLkr ? readProfile(overrideBody) : saved;

  if (!profile) {
    return {
      hasProfile: false,
      profile: null,
      modelVersion: "land-v1",
      tokenizedCount: 0,
      recommended: [],
      outside: [],
      consistencyNote: null,
    };
  }

  const properties = await loadEligibleTokenizedProperties();
  if (properties.length === 0) {
    return {
      hasProfile: true,
      profile,
      modelVersion: "land-v1",
      tokenizedCount: 0,
      recommended: [],
      outside: [],
      consistencyNote: behavioralConsistencyNote(profile),
    };
  }

  const tMl = Date.now();
  const scored = await runModelTask("score_assets", SCORE_DEMO_SCRIPT, { profile, properties });
  console.log(`[recommendations] ml=${Date.now() - tMl}ms count=${properties.length}`);
  const byId = new Map((scored.results || []).map((item) => [String(item.propertyId), item]));

  const enriched = properties.map((prop) => {
    const ml = byId.get(prop.propertyId) || { matchProbability: 0, ruleMatch: false };
    const recommended = Boolean(ml.ruleMatch);
    return {
      ...prop,
      matchProbability: ml.matchProbability,
      recommended,
      reasons: buildReasons(profile, prop),
    };
  });

  enriched.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return b.matchProbability - a.matchProbability;
  });

  return {
    hasProfile: true,
    profile,
    modelVersion: scored.modelVersion || "land-v1",
    tokenizedCount: enriched.length,
    recommended: enriched.filter((item) => item.recommended),
    outside: enriched.filter((item) => !item.recommended),
    consistencyNote: behavioralConsistencyNote(profile),
  };
}

function localExplanationPoints(profile, prop) {
  const lead = prop.recommended
    ? `${prop.name} matches your stated budget, location band, and property type.`
    : `${prop.name} falls outside one or more of your stated preferences.`;
  const pricing = `Each fractional token has an approved reference entry price of LKR ${Math.round(prop.sharePriceLKR).toLocaleString("en-LK")} (total valuation LKR ${Math.round(prop.valuationLKR).toLocaleString("en-LK")} across ${prop.totalShares.toLocaleString("en-LK")} shares).`;
  const caveat =
    "A token represents a fractional record on the platform's smart contracts and does not by itself transfer legal title. Rental yield and future forecast figures are not included in this score.";
  return [lead, ...buildReasons(profile, prop), pricing, caveat];
}

function bulletPoints(text) {
  const lines = String(text || "")
    .split(/\n+/)
    .map((line) => line.replace(/^[\s*\-•\d.)]+/, "").trim())
    .filter((line) => line.length > 12 && !BANNED_EXPLANATION.test(line));
  return lines.length >= 3 ? lines.slice(0, 5) : null;
}

async function geminiExplanation(profile, prop) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;

  // Send only property metrics and preference bands — never user identity or KYC details.
  const facts = {
    recommended: prop.recommended,
    propertyName: prop.name,
    location: prop.location,
    locationBand: prop.locationBand,
    propertyType: prop.landType,
    valuationLkr: prop.valuationLKR,
    totalShares: prop.totalShares,
    tokenEntryPriceLkr: prop.sharePriceLKR,
    activeMarketplaceOrders: prop.activeOrderCount,
    investorBudgetLkr: profile.budgetLkr,
    investorLocationPref: profile.locPref || "any",
    investorTypePref: profile.typePref || "any",
    investorGoal: profile.goal,
    investorHorizonMonths: profile.horizonMonths,
    checks: buildReasons(profile, prop),
  };

  const prompt = [
    "Write exactly 4 short bullet points explaining why this tokenized property fits or misses the investor's preferences.",
    "Start each point on its own line with '- '.",
    "Use simple words and only numbers from the JSON facts. Do not invent numbers.",
    "Point 1: state whether it matches budget, location, and property type.",
    "Point 2: state the token entry price (LKR) and total property valuation across total shares.",
    "Point 3: mention location and whether active marketplace sell orders exist right now.",
    "Point 4: state that a token is a fractional smart-contract record, not a direct legal deed transfer, and no rental yield forecast is included.",
    "Do not use words like guaranteed, risk-free, safe, or best investment. Do not add a title.",
    JSON.stringify(facts),
  ].join(" ");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": key,
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 350 },
        }),
      }
    );
    if (!response.ok) return null;
    const body = await response.json();
    const text = body?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "")
      .join("\n")
      .trim();
    return bulletPoints(text);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function explainTokenizedAsset(userId, assetId) {
  const scored = await scoreRealTokenizedAssets(userId);
  if (!scored.hasProfile) {
    const error = new Error("Save an investor preference profile first.");
    error.status = 400;
    throw error;
  }
  const all = [...scored.recommended, ...scored.outside];
  const prop = all.find((item) => String(item.assetId) === String(assetId));
  if (!prop) {
    const error = new Error("Tokenized property not found.");
    error.status = 404;
    throw error;
  }

  const aiPoints = await geminiExplanation(scored.profile, prop);
  return {
    assetId: prop.assetId,
    explanationSource: aiPoints ? "gemini" : "grounded-rules",
    points: aiPoints || localExplanationPoints(scored.profile, prop),
  };
}
