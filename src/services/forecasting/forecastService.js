// Talks to the land price forecasting model (forecasting/worker.py).
//
// No HTTP server and no extra port: the model runs as a long-lived Python child process of
// this backend. Requests are one JSON line on its stdin, answers are one JSON line on stdout.
// The process starts on the first request, so the backend still boots when Python or the model
// files are missing; forecast endpoints then answer 503 and everything else keeps working.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const FORECAST_DIR = path.resolve(here, "../../../forecasting");

const START_TIMEOUT_MS = 60_000; // loading the model (about 9 MB) is the slow part
const REQUEST_TIMEOUT_MS = 15_000;
const RESTART_COOLDOWN_MS = 5_000; // do not respawn in a tight loop when Python keeps failing

/** The model refused the input (unknown area, period out of range...). Maps to HTTP 400. */
export class ForecastInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "ForecastInputError";
    this.status = 400;
  }
}

/** The model could not run (disabled, Python missing, crashed, timed out). Maps to HTTP 503. */
export class ForecastUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "ForecastUnavailableError";
    this.status = 503;
  }
}

export function resolvePythonBin() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const venv = process.platform === "win32"
    ? path.join(FORECAST_DIR, ".venv", "Scripts", "python.exe")
    : path.join(FORECAST_DIR, ".venv", "bin", "python");
  if (fs.existsSync(venv)) return venv;
  return process.platform === "win32" ? "python" : "python3";
}

let child = null;
let starting = null;
let lastFailureAt = 0;
let nextId = 1;
const pending = new Map();

function failAll(error) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pending.clear();
}

function startWorker() {
  if (process.env.FORECAST_ENABLED === "false") {
    return Promise.reject(new ForecastUnavailableError("Price forecasting is disabled on this server."));
  }
  if (child) return starting;
  if (Date.now() - lastFailureAt < RESTART_COOLDOWN_MS) {
    return Promise.reject(new ForecastUnavailableError("Forecast model is restarting. Try again in a few seconds."));
  }

  starting = new Promise((resolve, reject) => {
    const python = resolvePythonBin();
    const proc = spawn(python, ["worker.py"], {
      cwd: FORECAST_DIR,
      env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child = proc;
    let ready = false;

    const startTimer = setTimeout(() => {
      if (!ready) proc.kill();
    }, START_TIMEOUT_MS);

    const lines = readline.createInterface({ input: proc.stdout });
    lines.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return; // ignore anything that is not JSON
      }
      if (msg.ready) {
        ready = true;
        clearTimeout(startTimer);
        resolve();
        return;
      }
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.data);
      else entry.reject(new ForecastInputError(msg.error || "Invalid forecast request"));
    });

    let stderrTail = "";
    proc.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });

    const onGone = (reason) => {
      clearTimeout(startTimer);
      if (child === proc) {
        child = null;
        starting = null;
        lastFailureAt = Date.now();
      }
      const error = new ForecastUnavailableError(`Forecast model stopped (${reason}).`);
      if (!ready) {
        console.error(`[forecast] worker failed to start (${reason}). Python: ${python}\n${stderrTail}`);
        reject(error);
      } else {
        console.error(`[forecast] worker exited (${reason}).\n${stderrTail}`);
      }
      failAll(error);
    };
    proc.on("error", (err) => onGone(err.code === "ENOENT" ? `Python not found: ${python}` : err.message));
    proc.on("exit", (code, signal) => onGone(`exit ${code ?? signal}`));
  });
  starting.catch(() => {}); // the caller handles the rejection; avoid an unhandled one here
  return starting;
}

/** Send one request to the model and wait for its answer. */
export async function callModel(op, payload = {}) {
  await startWorker();
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new ForecastUnavailableError("Forecast model did not answer in time."));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, op, ...payload }) + "\n", (err) => {
      if (err && pending.delete(id)) {
        clearTimeout(timer);
        reject(new ForecastUnavailableError("Could not reach the forecast model."));
      }
    });
  });
}

let metaCache = null;
export async function getMeta() {
  if (!metaCache) metaCache = await callModel("meta");
  return metaCache;
}

export const predictOne = ({ area, perches, landType, year, half }) =>
  callModel("predict", { area, perches, land_type: landType, year, half });

export const predictSeries = ({ area, perches, landType }) =>
  callModel("series", { area, perches, land_type: landType });

export function stopModel() {
  if (child) child.kill();
}

process.on("exit", () => child?.kill());
