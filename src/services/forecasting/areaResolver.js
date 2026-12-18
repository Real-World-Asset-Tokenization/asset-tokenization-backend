// Maps a tokenized asset to one of the 154 Colombo District areas the forecasting model knows.
//   1. Area name found in the asset's free-text location ("12 Lake Rd, Nugegoda" -> nugegoda)
//   2. Otherwise the nearest known area to the asset's coordinates (only inside Colombo District)
// Anything else is "not forecastable"; we never guess an area.
import fs from "node:fs";
import path from "node:path";
import { FORECAST_DIR } from "./forecastService.js";

// Same box and idea as AI_Forecasting_Model/src/area_lookup.py
const COLOMBO_BOX = { latMin: 6.65, latMax: 7.05, lonMin: 79.8, lonMax: 80.25 };
const MAX_DISTANCE_KM = 4; // farther than this from every known area centre: do not guess

let centroids = null;
function loadCentroids() {
  if (centroids) return centroids;
  const text = fs.readFileSync(path.join(FORECAST_DIR, "data", "area_centroids.csv"), "utf8");
  const [header, ...rows] = text.trim().split(/\r?\n/);
  const cols = header.split(",");
  const idx = (name) => cols.indexOf(name);
  centroids = rows
    .map((row) => row.split(","))
    .filter((r) => r[idx("status")] === "ok")
    .map((r) => ({ area: r[idx("Address")].trim().toLowerCase(), lat: Number(r[idx("lat")]), lon: Number(r[idx("lon")]) }))
    .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lon));
  return centroids;
}

const normalize = (s) => ` ${String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

/** @returns {{area: string, matchedBy: "location"|"coordinates", distanceKm?: number} | null} */
export function resolveArea({ location, coordinates }, knownAreas) {
  // 1. name in the location text; longest names first so "mount lavinia" beats shorter matches
  const text = normalize(location);
  const byLength = [...knownAreas].sort((a, b) => b.length - a.length);
  const hit = byLength.find((area) => text.includes(normalize(area)));
  if (hit) return { area: hit, matchedBy: "location" };

  // 2. coordinates
  const lat = Number(coordinates?.latitude);
  const lon = Number(coordinates?.longitude);
  const hasCoords = coordinates?.latitude != null && coordinates?.longitude != null
    && Number.isFinite(lat) && Number.isFinite(lon);
  if (hasCoords && lat >= COLOMBO_BOX.latMin && lat <= COLOMBO_BOX.latMax
      && lon >= COLOMBO_BOX.lonMin && lon <= COLOMBO_BOX.lonMax) {
    const known = new Set(knownAreas);
    let best = null;
    for (const c of loadCentroids()) {
      if (!known.has(c.area)) continue;
      const d = haversineKm(lat, lon, c.lat, c.lon);
      if (!best || d < best.distanceKm) best = { area: c.area, distanceKm: d };
    }
    if (best && best.distanceKm <= MAX_DISTANCE_KM) {
      return { area: best.area, matchedBy: "coordinates", distanceKm: Math.round(best.distanceKm * 10) / 10 };
    }
  }
  return null;
}

/** Asset property type text -> the model's land type. Returns null when unclear. */
export function resolveLandType(propertyType, assetType) {
  const t = `${propertyType || ""} ${assetType || ""}`.toLowerCase();
  if (/commercial|shop|office|retail|industrial/.test(t)) return "commercial";
  if (/agri|farm|paddy|estate crop|plantation|tea|rubber|coconut/.test(t)) return "agricultural";
  if (/residential|house|home|villa|apartment|real.?estate|land|plot|bare/.test(t)) return "residential";
  return null;
}
