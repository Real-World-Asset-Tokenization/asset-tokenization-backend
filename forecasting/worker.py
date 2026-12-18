"""Long-lived worker used by the Node backend (no HTTP server, no port).

Protocol: one JSON object per line on stdin, one JSON object per line on stdout.
  request : {"id": 1, "op": "predict", "area": "narahenpita", "perches": 10,
             "land_type": "residential", "year": 2028, "half": 2}
  request : {"id": 2, "op": "meta"}
  response: {"id": 1, "ok": true, "data": {...}}  or  {"id": 1, "ok": false, "error": "..."}
Logs go to stderr only, so stdout stays clean JSON.
"""
import json
import sys

from predictor import Predictor, FORECAST_PERIODS, LAND_TYPES


def main():
    predictor = Predictor()
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            op = req.get("op")
            if op == "predict":
                data = predictor.predict_price(
                    req["area"], float(req["perches"]), req["land_type"],
                    int(req["year"]), int(req["half"]))
            elif op == "series":
                data = predictor.predict_series(
                    req["area"], float(req["perches"]), req["land_type"])
            elif op == "meta":
                data = {"areas": predictor.areas, "land_types": LAND_TYPES,
                        "periods": FORECAST_PERIODS, "lvi_info": predictor.b_info,
                        "perches_range": predictor.perches_range}
            elif op == "ping":
                data = "pong"
            else:
                raise ValueError(f"Unknown op: {op}")
            out = {"id": req_id, "ok": True, "data": data}
        except Exception as exc:  # report every problem to Node, never crash the worker
            out = {"id": req_id, "ok": False, "error": str(exc)}
        print(json.dumps(out), flush=True)


if __name__ == "__main__":
    main()

