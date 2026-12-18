import express from "express";
import {
  getForecastMeta, getAssetForecast, postPredict, forecastErrorHandler,
} from "../controllers/forecastController.js";

// Land price forecasting (Colombo District). Read-only and public, like the marketplace listing.
const router = express.Router();

router.get("/meta", getForecastMeta);
router.get("/assets/:assetId", getAssetForecast);
router.post("/predict", postPredict);

router.use(forecastErrorHandler);

export default router;
