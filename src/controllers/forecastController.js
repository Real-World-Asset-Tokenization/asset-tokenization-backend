import { Asset } from "../models/Asset.js";
import { TokenizationRecord } from "../models/TokenizationRecord.js";
import {
  getMeta, predictOne, predictSeries, ForecastInputError,
} from "../services/forecasting/forecastService.js";
import { resolveArea, resolveLandType } from "../services/forecasting/areaResolver.js";

// Shown with every forecast so the UI never presents it as more certain than it is.
const NOTES = [
  "Estimate for the Colombo District, trained on augmented data calibrated to the CBSL Land Valuation Indicator.",
  "Based on asking prices, not transaction prices. Not a valuation or financial advice.",
  "The low / high range reflects uncertainty in the market trend only. The land price model itself has a typical error of about 23%.",
  "Periods from 2029 onward are indicative only.",
];

const periodOf = (year, half) => `${year}-H${half}`;

function isTokenizedAsset(asset) {
  return asset.status === "Tokenized";
}

async function isListed(asset) {
  if (isTokenizedAsset(asset)) return true;
  try {
    const record = await TokenizationRecord.findOne({ assetId: asset.assetId, tokenizationStatus: "TOKENIZED" });
    return Boolean(record);
  } catch {
    return false;
  }
}

function notForecastable(assetId, reason, extra = {}) {
  return { success: true, data: { assetId, canForecast: false, reason, ...extra } };
}

// GET /api/forecast/meta  ->  areas, land types, periods, accepted land size range
export async function getForecastMeta(req, res, next) {
  try {
    const meta = await getMeta();
    res.json({ success: true, data: { ...meta, notes: NOTES } });
  } catch (error) {
    next(error);
  }
}

// GET /api/forecast/assets/:assetId[?year=2028&half=2]
// Used by the "See price forecast" button. Answers 200 with canForecast=false (and a reason)
// when the land is outside the Colombo District or is missing data, so the UI can hide the button.
export async function getAssetForecast(req, res, next) {
  try {
    const assetId = Number(req.params.assetId);
    if (!Number.isInteger(assetId)) return res.status(400).json({ success: false, message: "Invalid asset id" });

    // Same visibility rule as the marketplace: only tokenized (listed) assets.
    const asset = await Asset.findOne({ assetId });
    if (!asset || !(await isListed(asset))) {
      return res.status(404).json({ success: false, message: "Asset not found" });
    }

    const perches = Number(asset.landSize);
    if (!Number.isFinite(perches) || perches <= 0) {
      return res.json(notForecastable(assetId, "LAND_SIZE_MISSING"));
    }
    const landType = resolveLandType(asset.propertyType, asset.assetType);
    if (!landType) return res.json(notForecastable(assetId, "LAND_TYPE_UNKNOWN"));

    const meta = await getMeta();
    const match = resolveArea({ location: asset.location, coordinates: asset.coordinates }, meta.areas);
    if (!match) return res.json(notForecastable(assetId, "OUTSIDE_COLOMBO_DISTRICT"));

    const result = await predictSeries({ area: match.area, perches, landType });

    let selected = null;
    if (req.query.year != null || req.query.half != null) {
      const wanted = periodOf(Number(req.query.year), Number(req.query.half));
      selected = result.series.find((p) => p.period === wanted);
      if (!selected) {
        return res.status(400).json({ success: false, message: `No forecast for ${wanted}. Use ${meta.periods[0]} to ${meta.periods.at(-1)}.` });
      }
    }

    const [minP, maxP] = meta.perches_range;
    res.json({
      success: true,
      data: {
        assetId,
        canForecast: true,
        input: { area: match.area, matchedBy: match.matchedBy, perches, landType },
        basePricePerPerch2025H1: result.base_price_2025H1,
        selected,
        series: result.series,
        warnings: perches < minP || perches > maxP
          ? [`Land size is outside the range the model was trained on (${minP}-${maxP} perches); treat the estimate with extra care.`]
          : [],
        notes: NOTES,
      },
    });
  } catch (error) {
    next(error);
  }
}

// POST /api/forecast/predict  { area, perches, landType, year, half }
export async function postPredict(req, res, next) {
  try {
    const { area, perches, landType, year, half } = req.body || {};
    const meta = await getMeta();
    const areaKey = String(area || "").trim().toLowerCase();
    if (!meta.areas.includes(areaKey)) throw new ForecastInputError("Unknown area. Use GET /api/forecast/meta for the list.");
    const size = Number(perches);
    if (!Number.isFinite(size) || size <= 0 || size > 5000) throw new ForecastInputError("perches must be a number between 0 and 5000.");
    const types = Array.isArray(landType) ? landType : [landType];
    if (!types.length || !types.every((t) => meta.land_types.includes(t))) {
      throw new ForecastInputError(`landType must be one of: ${meta.land_types.join(", ")}.`);
    }
    if (!Number.isInteger(Number(year)) || ![1, 2].includes(Number(half))) {
      throw new ForecastInputError("year must be a whole number and half must be 1 or 2.");
    }
    const data = await predictOne({ area: areaKey, perches: size, landType: types, year: Number(year), half: Number(half) });
    res.json({ success: true, data, notes: NOTES });
  } catch (error) {
    next(error);
  }
}

// Turns model errors into clean JSON; anything else goes to the global handler.
export function forecastErrorHandler(err, req, res, next) {
  if (err?.name === "ForecastInputError" || err?.name === "ForecastUnavailableError") {
    return res.status(err.status).json({
      success: false,
      code: err.name === "ForecastUnavailableError" ? "FORECAST_UNAVAILABLE" : "FORECAST_BAD_REQUEST",
      message: err.message,
    });
  }
  return next(err);
}
