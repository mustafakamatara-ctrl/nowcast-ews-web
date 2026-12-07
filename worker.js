const STATIC_ROUTES = {
  "/": { key: "static:/index.html", type: "text/html; charset=utf-8" },
  "/index.html": { key: "static:/index.html", type: "text/html; charset=utf-8" },
  "/styles.css": { key: "static:/styles.css", type: "text/css; charset=utf-8" },
  "/engine.js": { key: "static:/engine.js", type: "application/javascript; charset=utf-8" },
  "/app.js": { key: "static:/app.js", type: "application/javascript; charset=utf-8" },
};

const EMPTY_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0)
);

const WMO_MAP = {
  0: { label: "Clear Sky", kind: "clear" },
  1: { label: "Mainly Clear", kind: "clear" },
  2: { label: "Partly Cloudy", kind: "cloudy" },
  3: { label: "Overcast", kind: "cloudy" },
  45: { label: "Fog", kind: "fog" },
  48: { label: "Depositing Rime Fog", kind: "fog" },
  51: { label: "Light Drizzle", kind: "rain" },
  53: { label: "Moderate Drizzle", kind: "rain" },
  55: { label: "Dense Drizzle", kind: "rain" },
  61: { label: "Slight Rain", kind: "rain" },
  63: { label: "Moderate Rain", kind: "rain" },
  65: { label: "Heavy Rain", kind: "storm" },
  71: { label: "Slight Snow", kind: "cloudy" },
  73: { label: "Moderate Snow", kind: "cloudy" },
  75: { label: "Heavy Snow", kind: "storm" },
  80: { label: "Slight Rain Showers", kind: "rain" },
  81: { label: "Moderate Rain Showers", kind: "rain" },
  82: { label: "Violent Rain Showers", kind: "storm" },
  95: { label: "Thunderstorm", kind: "thunder" },
  96: { label: "Thunderstorm w/ Hail", kind: "thunder" },
  99: { label: "Severe Thunderstorm w/ Hail", kind: "thunder" },
};

function getWmoSummary(code) {
  return WMO_MAP[code] || { label: "Variable Conditions", kind: "cloudy" };
}

function jsonResponse(data, status = 200, cacheSec = 0) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": cacheSec > 0 ? `public, max-age=${cacheSec}` : "no-store",
  };
  return new Response(JSON.stringify(data), { status, headers });
}

async function fetchJsonWithTimeout(url, timeoutMs = 8000, headers = {}) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "NowcastEWS/1.0", ...headers },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(id);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const q = url.searchParams;

    try {
      // ---- Static Frontend Assets (KV + Versioned Edge Cache) ----
      const staticEntry = STATIC_ROUTES[path];
      if (staticEntry) {
        const cache = caches.default;
        const cacheUrl = new URL(request.url);
        cacheUrl.searchParams.set("_v", "3");
        const cacheReq = new Request(cacheUrl.toString(), { method: "GET" });
        const cached = await cache.match(cacheReq);
        if (cached) return cached;

        const bytes = await env.ALERTS_KV.get(staticEntry.key, "arrayBuffer");
        if (!bytes) return new Response("Asset missing", { status: 404 });

        const resp = new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": staticEntry.type,
            "Cache-Control": "no-cache, must-revalidate",
          },
        });
        ctx.waitUntil(cache.put(cacheReq, resp.clone()));
        return resp;
      }

      // ---- API: Health ----
      if (path === "/api/health") {
        return jsonResponse({
          status: "ok",
          service: "Nowcast EWS Cloudflare Worker",
          uptimeSeconds: 1,
          timestamp: new Date().toISOString(),
        });
      }

      // ---- API: Geocode City or Area Worldwide (Open-Meteo + Nominatim) ----
      if (path === "/api/geocode") {
        const name = (q.get("q") || "").trim();
        if (!name) return jsonResponse({ results: [] });

        const coordMatch = name.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
        if (coordMatch) {
          const cLat = Number(coordMatch[1]);
          const cLon = Number(coordMatch[2]);
          if (cLat >= -85 && cLat <= 85 && cLon >= -180 && cLon <= 180) {
            return jsonResponse({
              results: [{ name: `${cLat.toFixed(2)}, ${cLon.toFixed(2)}`, admin1: "Coordinates", country: "Earth", lat: cLat, lon: cLon }],
            }, 200, 300);
          }
        }

        const results = [];
        const seen = new Set();
        try {
          const uri = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=6&language=en&format=json`;
          const res = await fetchJsonWithTimeout(uri, 6000);
          for (const r of res.results || []) {
            const la = Number(r.latitude);
            const lo = Number(r.longitude);
            const key = `${la.toFixed(2)},${lo.toFixed(2)}`;
            if (!seen.has(key)) {
              seen.add(key);
              results.push({ name: r.name, admin1: r.admin1, country: r.country, lat: la, lon: lo });
            }
          }
        } catch {}

        if (results.length < 3 || /[\s,]/.test(name)) {
          try {
            const nomUri = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(name)}&format=jsonv2&addressdetails=1&accept-language=en&limit=6`;
            const nomList = await fetchJsonWithTimeout(nomUri, 5000);
            for (const n of nomList || []) {
              const la = Number(n.lat);
              const lo = Number(n.lon);
              const key = `${la.toFixed(2)},${lo.toFixed(2)}`;
              if (seen.has(key)) continue;
              seen.add(key);
              const a = n.address || {};
              const shortName = n.name || a.suburb || a.city || a.town || a.village || String(n.display_name || "").split(",")[0].trim();
              const admin1 = (a.city && a.city !== shortName ? a.city : a.state_district || a.state || "");
              const country = a.country || "";
              results.push({ name: shortName, admin1, country, lat: la, lon: lo });
            }
          } catch {}
        }
        return jsonResponse({ results }, 200, 300);
      }

      // ---- API: Real Local Areas / Neighborhoods around Any Coordinate ----
      if (path === "/api/areas") {
        const lat = Number(q.get("lat") || 16.8302);
        const lon = Number(q.get("lon") || 75.71);
        const city = (q.get("city") || "").toLowerCase();
        if (Math.hypot(lat - 16.8302, lon - 75.71) < 0.25 && city.includes("vijayapur")) {
          return jsonResponse({ mode: "vijayapur", areas: [] }, 200, 3600);
        }
        const latStr = lat.toFixed(4);
        const lonStr = lon.toFixed(4);
        const areas = [];
        try {
          const ovQ = `[out:json][timeout:3];node["place"~"suburb|neighbourhood|quarter|district|town|village|locality"](around:28000,${latStr},${lonStr});out 96;`;
          const ovUri = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(ovQ)}`;
          const ov = await fetchJsonWithTimeout(ovUri, 4000);
          const seenNames = new Set();
          for (const el of ov?.elements || []) {
            const nm = el.tags?.["name:en"] || el.tags?.name;
            if (!nm || seenNames.has(nm)) continue;
            seenNames.add(nm);
            areas.push({ name: String(nm), lat: Number(el.lat), lon: Number(el.lon) });
          }
        } catch {}
        return jsonResponse({ mode: "global", areas }, 200, 3600);
      }

      // ---- API: Reverse Geocode ----
      if (path === "/api/reverse") {
        const lat = Number(q.get("lat") || 16.8302);
        const lon = Number(q.get("lon") || 75.71);
        const latStr = lat.toFixed(4);
        const lonStr = lon.toFixed(4);
        let label = `${latStr}, ${lonStr}`;
        try {
          const nom = await fetchJsonWithTimeout(
            `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latStr}&lon=${lonStr}&zoom=10`,
            3000
          );
          if (nom?.address) {
            const a = nom.address;
            const place = a.city || a.town || a.village || a.state_district || a.state || a.country;
            if (place) {
              label = a.country && place !== a.country ? `${place}, ${a.country}` : place;
            }
          } else if (nom?.name) {
            label = nom.name;
          }
        } catch {}
        return jsonResponse({ name: label, lat, lon }, 200, 300);
      }

      // ---- API: Live Weather Report ----
      if (path === "/api/weather/live") {
        const lat = Number(q.get("lat") || 16.8302);
        const lon = Number(q.get("lon") || 75.71);
        const city = q.get("city") || "Vijayapur";
        const omUrl =
          `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
          `&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,rain,showers,weather_code,cloud_cover,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
          `&hourly=temperature_2m,precipitation_probability,precipitation,cape,wind_speed_10m,wind_direction_10m,weather_code&timezone=auto&forecast_days=2`;

        const om = await fetchJsonWithTimeout(omUrl, 9000);
        const cur = om.current;
        const wmo = getWmoSummary(Number(cur.weather_code));

        const hourlyOut = [];
        const times = om.hourly?.time || [];
        const curPrefix = String(cur.time).slice(0, 13);
        let startIdx = times.findIndex((t) => t >= curPrefix);
        if (startIdx < 0) startIdx = 0;
        const endIdx = Math.min(times.length - 1, startIdx + 11);
        for (let i = startIdx; i <= endIdx; i++) {
          hourlyOut.push({
            time: times[i],
            tempC: om.hourly.temperature_2m[i],
            precipMm: om.hourly.precipitation[i],
            precipProb: om.hourly.precipitation_probability[i],
            cape: om.hourly.cape[i],
            windKmh: om.hourly.wind_speed_10m[i],
            windDir: om.hourly.wind_direction_10m[i],
            weatherCode: om.hourly.weather_code[i],
          });
        }
        const curCape = hourlyOut.length && hourlyOut[0].cape != null ? Number(hourlyOut[0].cape) : 350;

        return jsonResponse(
          {
            source: "Open-Meteo Live API",
            cached: false,
            city,
            latitude: lat,
            longitude: lon,
            timezone: om.timezone,
            fetchedAt: new Date().toISOString(),
            current: {
              time: cur.time,
              tempC: Number(cur.temperature_2m),
              feelsLikeC: Number(cur.apparent_temperature),
              humidity: Number(cur.relative_humidity_2m),
              precipitationMm: Number(cur.precipitation),
              rainMm: Number(cur.rain),
              showersMm: Number(cur.showers),
              cloudCover: Number(cur.cloud_cover),
              pressureHpa: Number(cur.surface_pressure),
              windSpeedKmh: Number(cur.wind_speed_10m),
              windDirDeg: Number(cur.wind_direction_10m),
              windGustsKmh: Number(cur.wind_gusts_10m),
              weatherCode: Number(cur.weather_code),
              weatherLabel: wmo.label,
              weatherKind: wmo.kind,
              cape: curCape,
              isDay: Number(cur.is_day),
            },
            hourly: hourlyOut,
          },
          200,
          90
        );
      }

      // ---- API: Global Hotspots ----
      if (path === "/api/weather/global-hotspots") {
        const cities = [
          { name: "Vijayapur", lat: 16.8302, lon: 75.71 },
          { name: "Mumbai", lat: 19.076, lon: 72.8777 },
          { name: "Bengaluru", lat: 12.9716, lon: 77.5946 },
          { name: "London", lat: 51.5072, lon: -0.1276 },
          { name: "Miami", lat: 25.7617, lon: -80.1918 },
          { name: "New York", lat: 40.7128, lon: -74.006 },
          { name: "Seattle", lat: 47.6062, lon: -122.3321 },
          { name: "Tokyo", lat: 35.6762, lon: 139.6503 },
          { name: "Singapore", lat: 1.3521, lon: 103.8198 },
          { name: "Sydney", lat: -33.8688, lon: 151.2093 },
          { name: "Sao Paulo", lat: -23.5505, lon: -46.6333 },
          { name: "Cairo", lat: 30.0444, lon: 31.2357 },
        ];
        const lats = cities.map((c) => c.lat).join(",");
        const lons = cities.map((c) => c.lon).join(",");
        const omList = await fetchJsonWithTimeout(
          `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}&current=temperature_2m,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,cloud_cover&forecast_days=1`,
          9000
        );
        const hotspots = cities.map((c, i) => {
          const cur = omList[i].current;
          const wmo = getWmoSummary(Number(cur.weather_code));
          return {
            name: c.name,
            lat: c.lat,
            lon: c.lon,
            tempC: Number(cur.temperature_2m),
            precipMm: Number(cur.precipitation),
            windKmh: Number(cur.wind_speed_10m),
            gustsKmh: Number(cur.wind_gusts_10m),
            cloudCover: Number(cur.cloud_cover),
            weatherCode: Number(cur.weather_code),
            weatherLabel: wmo.label,
            weatherKind: wmo.kind,
          };
        });
        return jsonResponse({ hotspots, fetchedAt: new Date().toISOString() }, 200, 120);
      }

      // ---- API: RainViewer Radar Metadata ----
      if (path === "/api/radar/meta") {
        try {
          const rv = await fetchJsonWithTimeout("https://api.rainviewer.com/public/weather-maps.json", 7000);
          const frames = (rv.radar?.past || []).map((f) => ({
            time: Number(f.time),
            path: String(f.path),
          }));
          return jsonResponse({ host: rv.host, generated: rv.generated, frames }, 200, 120);
        } catch {
          return jsonResponse({ host: "", generated: 0, frames: [] }, 200, 30);
        }
      }

      // ---- API: Regional 5x5 Open-Meteo Grid ----
      if (path === "/api/radar/regional") {
        const lat = Number(q.get("lat") || 16.8302);
        const lon = Number(q.get("lon") || 75.71);
        const offsets = [-2.0, -1.0, 0.0, 1.0, 2.0];
        const lats = [];
        const lons = [];
        for (const dLat of offsets) {
          for (const dLon of offsets) {
            const la = Math.max(-85, Math.min(85, lat + dLat));
            let lo = lon + dLon;
            if (lo > 180) lo -= 360;
            if (lo < -180) lo += 360;
            lats.push(la.toFixed(3));
            lons.push(lo.toFixed(3));
          }
        }
        const omGrid = await fetchJsonWithTimeout(
          `https://api.open-meteo.com/v1/forecast?latitude=${lats.join(",")}&longitude=${lons.join(",")}&current=precipitation,cloud_cover,wind_speed_10m,wind_direction_10m&forecast_days=1`,
          9000
        );
        const points = omGrid.map((item) => ({
          lat: Number(item.latitude),
          lon: Number(item.longitude),
          precipMm: Number(item.current.precipitation),
          cloudCover: Number(item.current.cloud_cover),
          windSpeedKmh: Number(item.current.wind_speed_10m),
          windDirDeg: Number(item.current.wind_direction_10m),
        }));
        return jsonResponse({ centerLat: lat, centerLon: lon, points, fetchedAt: new Date().toISOString() }, 200, 180);
      }

      // ---- API: Tile Proxy ----
      if (path === "/api/radar/tile") {
        const src = q.get("source");
        const z = Number(q.get("z") || 0);
        const x = Number(q.get("x") || 0);
        const y = Number(q.get("y") || 0);
        const rvPath = q.get("path") || "";

        let tileUrl = "";
        let contentType = "image/png";
        if (src === "satellite") {
          tileUrl = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
          contentType = "image/jpeg";
        } else if (src === "labels") {
          tileUrl = `https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/${z}/${y}/${x}`;
        } else if (src === "basemap") {
          tileUrl = `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${z}/${y}/${x}`;
          contentType = "image/jpeg";
        } else if (src === "rainviewer" && /^\/v2\/radar\/[a-zA-Z0-9_-]+$/.test(rvPath)) {
          tileUrl = `https://tilecache.rainviewer.com${rvPath}/512/${z}/${x}/${y}/4/1_1.png`;
        } else {
          return new Response("Bad tile request", { status: 400 });
        }

        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 7000);
        try {
          const upstream = await fetch(tileUrl, {
            signal: ctrl.signal,
            headers: { "User-Agent": "NowcastEWS/1.0" },
            cf: { cacheEverything: true, cacheTtl: 300 },
          });
          if (!upstream.ok) {
            if (src === "rainviewer") {
              return new Response(EMPTY_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
            }
            return new Response("Upstream error", { status: 502 });
          }
          return new Response(upstream.body, {
            status: 200,
            headers: {
              "Content-Type": upstream.headers.get("Content-Type") || contentType,
              "Cache-Control": "public, max-age=300",
            },
          });
        } catch {
          if (src === "rainviewer") {
            return new Response(EMPTY_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
          }
          return new Response("Tile timeout", { status: 504 });
        } finally {
          clearTimeout(tid);
        }
      }

      // ---- API: Persistent Alert Dispatch Log (KV-backed) ----
      if (path === "/api/alerts/log") {
        if (request.method === "GET") {
          const raw = (await env.ALERTS_KV?.get("alerts_log")) || "[]";
          return new Response(raw, {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
          });
        }
        if (request.method === "POST") {
          const entry = await request.json();
          const raw = (await env.ALERTS_KV?.get("alerts_log")) || "[]";
          let list = [];
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) list = parsed;
          } catch {}

          const newItem = {
            id: crypto.randomUUID().slice(0, 8),
            timestamp: new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC",
            city: String(entry.city || "Unknown"),
            ward: Number(entry.ward || 1),
            wardName: String(entry.wardName || ""),
            level: String(entry.level || "No Threat"),
            riskPct: Number(entry.riskPct || 0),
            confidencePct: Number(entry.confidencePct || 0),
            peakDbz: Number(entry.peakDbz || 0),
            mode: String(entry.mode || "live"),
          };
          const updated = [newItem, ...list].slice(0, 25);
          await env.ALERTS_KV?.put("alerts_log", JSON.stringify(updated));
          return jsonResponse({ saved: true, item: newItem, total: updated.length }, 201);
        }
      }

      return new Response("Not Found", { status: 404 });
    } catch (err) {
      console.log(JSON.stringify({ level: "error", path, message: err?.message || String(err) }));
      return jsonResponse({ error: err?.message || "Internal Worker Error" }, 500);
    }
  },
};
