#!/usr/bin/env python3
"""Порівнює минулі прогнози моделей із вимірами метеостанцій і рахує поправки.

Результат: DIR/verify.json (читає сторінка) та DIR/obs.json (накопичені виміри).
Лише стандартна бібліотека Python. Усі часи — UTC.
"""
import csv, gzip, io, json, os, re, sys, time, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone

UA = {"User-Agent": "pohoda-verify (https://github.com/Sava-mas/pohoda)"}
WINDOW = 45      # днів історії для поправок
KEEP = 150       # днів вимірів, що зберігаються
HALF_LIFE = 12   # днів: новіші похибки важать більше
SHRINK = 8       # малу кількість порівнянь тягне до нульової поправки
STATIONS = {
    "lviv":      {"name": "Львів",            "wmo": "33393", "lat": 49.8167, "lon": 23.95,   "elev": 319},
    "frankivsk": {"name": "Івано-Франківськ", "wmo": "33526", "lat": 48.9226, "lon": 24.7111, "elev": 275},
    "ternopil":  {"name": "Тернопіль",        "wmo": "33415", "lat": 49.5333, "lon": 25.6667, "elev": 327},
}
MODEL_LIKE = re.compile(r"mosmix|metno|forecast|era5|model", re.I)  # не виміри, а підставлені модельні дані


def load_models():
    src = open(os.path.join(os.path.dirname(__file__), "..", "js", "config.js"), encoding="utf8").read()
    return re.findall(r'\{id:"([\w]+)",\s*name:"[^"]*",\s*grp:"(\w+)"', src)


def get(url, tries=3, pause=6):
    err = None
    for k in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            err = f"HTTP {e.code} {e.read()[:160].decode('utf8', 'replace')}"
            if e.code in (400, 404):
                break
        except Exception as e:
            err = repr(e)[:160]
        time.sleep(pause * (k + 1))
    raise RuntimeError(err)


# ---------- виміри ----------
def parse_synop(line):
    """Рядок Ogimet «33393,2026,12,22,12,00,AAXX 22121 33393 11497 80602 10021 ...=» → (час, °C)."""
    p = line.strip().split(",", 6)
    if len(p) < 7 or not p[1].isdigit():
        return None
    tok = p[6].replace("=", " ").split()
    if p[0] not in tok or "NIL" in tok:
        return None
    for x in tok[tok.index(p[0]) + 3:]:
        if x == "333":
            break
        if re.fullmatch(r"1[01]\d{3}", x):
            t = int(x[2:]) / 10 * (-1 if x[1] == "1" else 1)
            return (f"{p[1]}-{p[2]}-{p[3]}T{p[4]}:00", t) if p[5] == "00" and -45 < t < 45 else None
    return None


def obs_ogimet(wmo, start, end):
    f = "%Y%m%d%H%M"
    raw = get(f"https://www.ogimet.com/cgi-bin/getsynop?block={wmo}&begin={start.strftime(f)}&end={end.strftime(f)}", pause=25)
    out = {}
    for line in raw.decode("utf8", "replace").splitlines():
        r = parse_synop(line)
        if r:
            out[r[0]] = r[1]
    return out


def obs_meteostat(wmo, start, end):
    out, srcs = {}, {}
    for y in range(start.year, end.year + 1):
        rows = csv.DictReader(io.StringIO(gzip.decompress(get(f"https://data.meteostat.net/hourly/{y}/{wmo}.csv.gz")).decode()))
        for r in rows:
            s = r.get("temp_source") or ""
            if not r.get("temp"):
                continue
            t = f"{int(r['year']):04d}-{int(r['month']):02d}-{int(r['day']):02d}T{int(r['hour']):02d}:00"
            if not (start.strftime("%Y-%m-%dT%H:00") <= t <= end.strftime("%Y-%m-%dT%H:00")):
                continue
            srcs[s] = srcs.get(s, 0) + 1
            if s and not MODEL_LIKE.search(s):
                out[t] = float(r["temp"])
    return out, srcs


# ---------- прогнози ----------
def forecasts(st, model):
    q = urllib.parse.urlencode({
        "latitude": st["lat"], "longitude": st["lon"], "elevation": st["elev"], "models": model, "timezone": "GMT",
        "hourly": "temperature_2m_previous_day1,temperature_2m_previous_day3", "past_days": WINDOW, "forecast_days": 1})
    h = json.loads(get("https://previous-runs-api.open-meteo.com/v1/forecast?" + q))["hourly"]
    return {d: {t: v for t, v in zip(h["time"], h.get(f"temperature_2m_previous_day{d[1]}") or []) if v is not None}
            for d in ("d1", "d3")}


# ---------- статистика ----------
def day(t):
    return datetime.fromisoformat(t[:10]).toordinal()


def stats(pairs, today):
    """pairs: [(час, прогноз − вимір)]. Поправка окремо для 4 частин доби, стягнута до нуля при малій вибірці."""
    if len(pairs) < 24:
        return None
    w = [(0.5 ** ((today - day(t)) / HALF_LIFE), int(t[11:13]) // 6, e) for t, e in pairs]
    sw = sum(a for a, _, _ in w)
    allb = sum(a * e for a, _, e in w) / sw
    b = []
    for k in range(4):
        x = [(a, e) for a, kk, e in w if kk == k]
        s = sum(a for a, _ in x)
        b.append((sum(a * e for a, e in x) + SHRINK * 0.5 * allb) / (s + SHRINK * 0.5 + SHRINK * 0.5))
    mae = sum(a * abs(e) for a, _, e in w) / sw
    maec = sum(a * abs(e - b[k]) for a, k, e in w) / sw
    return {"n": len(pairs), "bias": allb, "mae": mae, "maec": maec, "b": b, "w": 1 / max(maec, 0.4) ** 2}


def walk_forward(fc, obs, lead, lag):
    """Чесна перевірка: для кожного дня поправки рахуються лише з даних, відомих на момент прогнозу."""
    days = sorted({t[:10] for t in obs})
    raw, cor, single = [], [], {}
    for d in days[-30:]:
        D = day(d)
        st = {m: stats([(t, f[t] - obs[t]) for t in f if t in obs and day(t) <= D - lag], D) for m, f in fc.items()}
        st = {m: s for m, s in st.items() if s}
        if len(st) < 3:
            continue
        for t in (x for x in obs if x[:10] == d):
            k = int(t[11:13]) // 6
            v = [(fc[m][t], s["b"][k], s["w"]) for m, s in st.items() if t in fc[m]]
            if len(v) < 3:
                continue
            raw.append(abs(sum(x[0] for x in v) / len(v) - obs[t]))
            cor.append(abs(sum((x[0] - x[1]) * x[2] for x in v) / sum(x[2] for x in v) - obs[t]))
    if len(raw) < 40:
        return None
    r, c = sum(raw) / len(raw), sum(cor) / len(cor)
    return {"n": len(raw), "raw": round(r, 2), "cor": round(c, 2), "use": c <= r * 0.98}


def rnd(s):
    return s and {k: ([round(x, 2) for x in v] if isinstance(v, list) else round(v, 2)) for k, v in s.items()}


def main(outdir):
    os.makedirs(outdir, exist_ok=True)
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    path = os.path.join(outdir, "obs.json")
    store = json.load(open(path)) if os.path.exists(path) else {}
    models = load_models()
    out = {"updated": now.strftime("%Y-%m-%dT%H:00Z"), "stations": {}, "log": {}}
    for sid, st in STATIONS.items():
        o = store.setdefault(sid, {})
        recent = [t for t in o if t >= (now - timedelta(days=WINDOW)).strftime("%Y-%m-%d")]
        start = now - timedelta(days=4 if len(recent) > 150 else WINDOW)
        log = out["log"][sid] = {}
        try:
            m, srcs = obs_meteostat(st["wmo"], start, now)
            o.update(m); log["meteostat"] = {"виміри": len(m), "джерела": srcs}
        except Exception as e:
            log["meteostat"] = str(e)
        try:
            g = obs_ogimet(st["wmo"], start, now)
            o.update(g); log["ogimet"] = len(g)
        except Exception as e:
            log["ogimet"] = str(e)
        time.sleep(25)
        cut = (now - timedelta(days=KEEP)).strftime("%Y-%m-%d")
        store[sid] = o = {t: round(v, 1) for t, v in sorted(o.items()) if t >= cut}
        cut = (now - timedelta(days=WINDOW)).strftime("%Y-%m-%d")
        obs = {t: v for t, v in o.items() if t >= cut}
        res, fcs = {}, {"d1": {}, "d3": {}}
        for mid, grp in models:
            try:
                f = forecasts(st, mid)
            except Exception as e:
                log[mid] = str(e); continue
            r = {}
            for d in ("d1", "d3"):
                r[d] = rnd(stats([(t, f[d][t] - obs[t]) for t in f[d] if t in obs], now.toordinal()))
                if grp != "extra" and r[d]:
                    fcs[d][mid] = f[d]
            log[mid] = {d: len(f[d]) for d in f}
            if r["d1"] or r["d3"]:
                res[mid] = r
            time.sleep(1)
        out["stations"][sid] = {"name": st["name"], "wmo": st["wmo"], "lat": st["lat"], "lon": st["lon"], "elev": st["elev"],
                                "nObs": len(obs), "lastObs": max(obs) if obs else None, "models": res,
                                "check": {"d1": walk_forward(fcs["d1"], obs, "d1", 1), "d3": walk_forward(fcs["d3"], obs, "d3", 3)}}
        print(sid, len(obs), out["stations"][sid]["check"])
    json.dump(store, open(path, "w"), separators=(",", ":"))
    json.dump(out, open(os.path.join(outdir, "verify.json"), "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "data")
