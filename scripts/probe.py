#!/usr/bin/env python3
"""Зберігає справжні відповіді сервісу погоди для автоматичної перевірки сторінки (DIR/probe.json.gz)."""
import gzip, json, os, sys, time
from verify import get, load_models

PLACES = {"lviv": (49.8397, 24.0297), "slavske": (48.8483, 23.4489)}
DAILY = "temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max,weather_code"
HOURLY = "temperature_2m,apparent_temperature,precipitation,snowfall,snow_depth,weather_code,wind_speed_10m,wind_gusts_10m,visibility"
out = {}
for p, (la, lo) in PLACES.items():
    base = f"latitude={la}&longitude={lo}"
    urls = {m: f"https://api.open-meteo.com/v1/forecast?{base}&daily={DAILY}&hourly={HOURLY}&models={m}&timezone=auto&forecast_days=7&wind_speed_unit=ms" for m, _ in load_models()}
    for e in ("ecmwf_ifs025", "ecmwf_ifs025_ensemble"):
        urls["ens:" + e] = f"https://ensemble-api.open-meteo.com/v1/ensemble?{base}&hourly=temperature_2m,precipitation,snowfall&models={e}&timezone=auto&forecast_days=7"
    out[p] = {}
    for k, u in urls.items():
        try:
            out[p][k] = json.loads(get(u))
        except Exception as e:
            out[p][k] = {"error": str(e)}
        time.sleep(1)
with gzip.open(os.path.join(sys.argv[1], "probe.json.gz"), "wt") as f:
    json.dump(out, f, separators=(",", ":"))
