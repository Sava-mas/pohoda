#!/usr/bin/env python3
"""Зберігає справжні відповіді сервісу погоди для перевірки сторінки (DIR/probe.json.gz)."""
import gzip, json, os, sys, time
from verify import get, load_models

PLACES = {"lviv": (49.8397, 24.0297), "slavske": (48.8483, 23.4489)}
DAILY = "temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max,weather_code"
HOURLY = "temperature_2m,apparent_temperature,precipitation,snowfall,snow_depth,weather_code,wind_speed_10m,wind_gusts_10m,visibility"
LEVELS = [925, 900, 850, 800, 700]
UPPER = ",".join(f"{v}_{p}hPa" for p in LEVELS for v in ("temperature", "relative_humidity", "wind_speed", "geopotential_height"))
UPPER_MODELS = ["ecmwf_ifs", "ecmwf_ifs025", "icon_seamless", "gfs_seamless", "ukmo_seamless", "meteofrance_seamless", "gem_seamless"]
out = {}
for p, (la, lo) in PLACES.items():
    base = f"latitude={la}&longitude={lo}"
    fc = f"https://api.open-meteo.com/v1/forecast?{base}&timezone=auto&forecast_days=7&wind_speed_unit=ms"
    urls = {m: f"{fc}&daily={DAILY}&hourly={HOURLY}&models={m}" for m, _ in load_models()}
    urls["ens:ecmwf_ifs025"] = f"https://ensemble-api.open-meteo.com/v1/ensemble?{base}&hourly=temperature_2m,precipitation,snowfall&models=ecmwf_ifs025&timezone=auto&forecast_days=7"
    if p != "lviv":
        for m in UPPER_MODELS:
            urls["up:" + m] = f"{fc}&hourly={UPPER}&models={m}"
    out[p] = {}
    for k, u in urls.items():
        try:
            out[p][k] = json.loads(get(u))
        except Exception as e:
            out[p][k] = {"error": str(e)}
        time.sleep(1)
with gzip.open(os.path.join(sys.argv[1], "probe.json.gz"), "wt") as f:
    json.dump(out, f, separators=(",", ":"))
