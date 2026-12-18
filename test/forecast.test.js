// Land price forecasting: Node <-> Python worker, area matching and the HTTP routes.
//
//   npm run test:forecast
//
// No MongoDB or blockchain needed: assets live in the in-memory fallback of the Asset model.
// Needs the forecasting Python environment (forecasting/.venv, see forecasting/requirements.txt).
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";

import forecastRoutes from "../src/routes/forecastRoutes.js";
import { Asset } from "../src/models/Asset.js";
import { stopModel, callModel } from "../src/services/forecasting/forecastService.js";
import { resolveArea, resolveLandType } from "../src/services/forecasting/areaResolver.js";

let server, base;
const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
const post = async (p, body) => {
  const r = await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/forecast", forecastRoutes);
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/forecast`;

  const common = { status: "Tokenized", propertyType: "Residential Real Estate", assetType: "real_estate" };
  await Asset.create({ ...common, assetId: 9001, name: "Narahenpita plot", location: "Narahenpita, Colombo 05", landSize: 10 });
  await Asset.create({ ...common, assetId: 9002, name: "Coords only", location: "Colombo", landSize: 8,
    coordinates: { latitude: 6.8696, longitude: 79.8883 } }); // near Nugegoda
  await Asset.create({ ...common, assetId: 9003, name: "Kandy plot", location: "Kandy", landSize: 20,
    coordinates: { latitude: 7.2906, longitude: 80.6337 } });
  await Asset.create({ ...common, assetId: 9004, name: "No size", location: "Nugegoda", landSize: null });
  await Asset.create({ ...common, assetId: 9005, name: "Pending", status: "Pending", location: "Nugegoda", landSize: 10 });
});

after(() => {
  stopModel();
  server?.close();
});

describe("area resolver", () => {
  const areas = ["nugegoda", "mount lavinia", "lavinia", "narahenpita"];
  it("matches a name inside free text, longest name first", () => {
    assert.deepEqual(resolveArea({ location: "12 Beach Rd, Mount Lavinia" }, areas), { area: "mount lavinia", matchedBy: "location" });
  });
  it("does not match part of a word", () => {
    assert.equal(resolveArea({ location: "Nugegodaville" }, areas), null);
  });
  it("falls back to coordinates inside Colombo District", () => {
    const r = resolveArea({ location: "Colombo", coordinates: { latitude: 6.8696, longitude: 79.8883 } }, ["nugegoda"]);
    assert.equal(r.area, "nugegoda");
    assert.equal(r.matchedBy, "coordinates");
  });
  it("returns null outside Colombo District", () => {
    assert.equal(resolveArea({ location: "Kandy", coordinates: { latitude: 7.29, longitude: 80.63 } }, areas), null);
  });
  it("maps property types", () => {
    assert.equal(resolveLandType("Commercial Building"), "commercial");
    assert.equal(resolveLandType("Residential Real Estate"), "residential");
    assert.equal(resolveLandType("Paddy land"), "agricultural");
    assert.equal(resolveLandType("Mystery"), null);
  });
});

describe("python worker", () => {
  it("answers and keeps answering", async () => {
    assert.equal(await callModel("ping"), "pong");
    assert.equal(await callModel("ping"), "pong");
  });
  it("restarts after the process is killed", async () => {
    stopModel();
    await new Promise((r) => setTimeout(r, 6000)); // restart cooldown
    assert.equal(await callModel("ping"), "pong");
  });
});

describe("GET /meta and POST /predict", () => {
  it("lists areas and periods", async () => {
    const { status, body } = await get("/meta");
    assert.equal(status, 200);
    assert.equal(body.data.areas.length, 154);
    assert.equal(body.data.periods.at(-1), "2030-H2");
  });
  it("matches the model for Narahenpita, 10 perch, residential, 2028-H2", async () => {
    const { status, body } = await post("/predict", { area: "Narahenpita", perches: 10, landType: "residential", year: 2028, half: 2 });
    assert.equal(status, 200);
    assert.equal(body.data.price_per_perch_mid, 13581937);
    assert.ok(body.data.price_per_perch_low < body.data.price_per_perch_mid);
    assert.ok(body.data.price_per_perch_mid < body.data.price_per_perch_high);
  });
  it("rejects bad input with 400", async () => {
    assert.equal((await post("/predict", { area: "atlantis", perches: 10, landType: "residential", year: 2028, half: 2 })).status, 400);
    assert.equal((await post("/predict", { area: "nugegoda", perches: -3, landType: "residential", year: 2028, half: 2 })).status, 400);
    assert.equal((await post("/predict", { area: "nugegoda", perches: 10, landType: "castle", year: 2028, half: 2 })).status, 400);
    assert.equal((await post("/predict", { area: "nugegoda", perches: 10, landType: "residential", year: 2040, half: 1 })).status, 400);
  });
});

describe("GET /assets/:assetId", () => {
  it("forecasts a Colombo asset matched by location", async () => {
    const { status, body } = await get("/assets/9001?year=2028&half=2");
    assert.equal(status, 200);
    assert.equal(body.data.canForecast, true);
    assert.equal(body.data.input.area, "narahenpita");
    assert.equal(body.data.input.matchedBy, "location");
    assert.equal(body.data.series.length, 12);
    assert.equal(body.data.selected.period, "2028-H2");
    assert.equal(body.data.selected.price_per_perch_mid, 13581937);
  });
  it("matches by coordinates when the text has no area name", async () => {
    const { body } = await get("/assets/9002");
    assert.equal(body.data.canForecast, true);
    assert.equal(body.data.input.matchedBy, "coordinates");
  });
  it("says canForecast=false outside Colombo District", async () => {
    const { status, body } = await get("/assets/9003");
    assert.equal(status, 200);
    assert.equal(body.data.canForecast, false);
    assert.equal(body.data.reason, "OUTSIDE_COLOMBO_DISTRICT");
  });
  it("says canForecast=false when land size is missing", async () => {
    const { body } = await get("/assets/9004");
    assert.equal(body.data.reason, "LAND_SIZE_MISSING");
  });
  it("hides assets that are not tokenized and unknown ids", async () => {
    assert.equal((await get("/assets/9005")).status, 404);
    assert.equal((await get("/assets/123456")).status, 404);
    assert.equal((await get("/assets/abc")).status, 400);
  });
  it("rejects a period outside the forecast range", async () => {
    assert.equal((await get("/assets/9001?year=2035&half=1")).status, 400);
  });
});
