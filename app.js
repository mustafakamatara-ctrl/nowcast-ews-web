import {
  CONFIG,
  MODELS,
  makeDataset,
  makeLiveSequence,
  estimateMotion,
  makeContext,
  makeLocationContext,
  computeRiskMap,
  formatAlert,
  evaluateModels,
  evaluateLiveWarnings,
  upsampleBilinear,
} from "./engine.js?v=3";

// ---- Application State ----
const state = {
  sourceMode: "live", // 'live' | 'synthetic'
  stressTest: false,
  city: "Vijayapur",
  lat: 16.8302,
  lon: 75.71,
  liveWeather: null,
  seed: 10,
  modelId: "advection",
  horizonFrames: 6,
  leadIdx: 5,
  selectedWard: null,
  playing: true,
  playAcc: 0,
  sweepAngle: 0,
  particles: Array.from({ length: 36 }, () => ({
    x: Math.random() * 320,
    y: Math.random() * 320,
    life: Math.random(),
  })),
  ambientParticles: Array.from({ length: 65 }, () => ({
    x: Math.random(),
    y: Math.random(),
    s: 0.5 + Math.random() * 1.8,
    v: 0.2 + Math.random() * 0.8,
  })),
  storm: null,
  fc: null,
  motion: [0, 0],
  ctx: makeContext(42),
  riskData: null,
  evalData: null,
  // RainViewer & HD Regional Radar state
  rvMeta: null,
  rvFrameIdx: 0,
  rvPlaying: true,
  rvPlayAcc: 0,
  rvBasemap: "satellite", // 'satellite' | 'basemap'
  rvZoom: 7,
  rvBaseCanvas: null,
  rvRadarCanvases: {},
  rvLoadingId: 0,
  regionalWeather: null,
  rvParticles: Array.from({ length: 90 }, () => ({
    x: Math.random() * 768,
    y: Math.random() * 768,
    len: 10 + Math.random() * 14,
  })),
  // Global Interactive Map & Live Location Satellite View
  globalBaseCanvas: null,
  globalRadarCanvas: null,
  globalHotspots: [],
  showGlobalRadar: true,
  locSatCanvasBuffer: null,
  locSatLoadingId: 0,
  areaLoadId: 0,
  locParticles: Array.from({ length: 45 }, () => ({
    x: Math.random() * 640,
    y: Math.random() * 400,
    v: 0.6 + Math.random() * 0.8,
  })),
};

// ---- Crisp Doppler Reflectivity Colormap (0..65 dBZ) ----
function dopplerColor(dbz) {
  if (dbz < 4) return [5, 10, 22]; // Clean radar dark floor
  const t = Math.max(0, Math.min(1, (dbz - 4) / 58));
  // Smooth meteorological radar gradient: deep teal -> cyan -> green -> yellow -> orange -> red -> magenta
  const stops = [
    [0.00, [10, 35, 66]],
    [0.16, [14, 116, 144]],
    [0.30, [34, 197, 94]],
    [0.48, [234, 179, 8]],
    [0.66, [249, 115, 22]],
    [0.82, [239, 68, 68]],
    [1.00, [217, 70, 239]],
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (t >= t0 && t <= t1) {
      const f = (t - t0) / (t1 - t0);
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * f),
        Math.round(c0[1] + (c1[1] - c0[1]) * f),
        Math.round(c0[2] + (c1[2] - c0[2]) * f),
      ];
    }
  }
  return [217, 70, 239];
}

function riskColor(r) {
  r = Math.max(0, Math.min(1, r));
  if (r < 0.2) {
    const k = r / 0.2;
    return [Math.round(16 + 22 * k), Math.round(70 + 75 * k), Math.round(45 + 25 * k)];
  }
  if (r < 0.45) {
    const k = (r - 0.2) / 0.25;
    return [Math.round(215 + 25 * k), Math.round(175 - 35 * k), 22];
  }
  if (r < 0.7) {
    const k = (r - 0.45) / 0.25;
    return [245, Math.round(125 - 65 * k), 24];
  }
  const k = (r - 0.7) / 0.3;
  return [Math.round(239 - 25 * k), Math.round(48 - 28 * k), Math.round(52 - 18 * k)];
}

function buildColorbar() {
  const el = document.getElementById("dbzColorbar");
  const stops = [];
  for (let i = 0; i <= 20; i++) {
    const dbz = (i / 20) * CONFIG.DBZ_MAX;
    const [r, g, b] = dopplerColor(dbz);
    stops.push(`rgb(${r},${g},${b}) ${(i / 20) * 100}%`);
  }
  el.style.background = `linear-gradient(90deg, ${stops.join(", ")})`;
}

// ---- HD 320x320 Smooth Radar Rendering + Animated Overlays ----
const HD_SIZE = 320;
const hdBuffers = {
  obs: null,
  fc: null,
  truth: null,
};

function renderHDFieldToImageData(ctx, frame64) {
  const hd = upsampleBilinear(frame64, CONFIG.W, HD_SIZE);
  const img = ctx.createImageData(HD_SIZE, HD_SIZE);
  let maxVal = 0;
  for (let i = 0; i < frame64.length; i++) {
    if (frame64[i] > maxVal) maxVal = frame64[i];
  }
  for (let i = 0; i < hd.length; i++) {
    const [r, g, b] = dopplerColor(hd[i]);
    const p = i * 4;
    img.data[p] = r;
    img.data[p + 1] = g;
    img.data[p + 2] = b;
    img.data[p + 3] = 255;
  }
  return { img, maxVal };
}

function drawRadarScope(canvas, baseImgData, wardRow, wardCol, sweepAngle, motion, particles) {
  const ctx = canvas.getContext("2d");
  if (!baseImgData) return;
  ctx.putImageData(baseImgData, 0, 0);

  const cx = HD_SIZE / 2;
  const cy = HD_SIZE / 2;

  // Concentric range rings (16 km & 32 km)
  ctx.save();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.18)";
  ctx.lineWidth = 1;
  [80, 155].forEach((rad) => {
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.stroke();
  });

  // Subtle 8x8 ward grid lines
  const step = HD_SIZE / CONFIG.NW;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
  for (let i = 1; i < CONFIG.NW; i++) {
    ctx.beginPath();
    ctx.moveTo(i * step, 0);
    ctx.lineTo(i * step, HD_SIZE);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i * step);
    ctx.lineTo(HD_SIZE, i * step);
    ctx.stroke();
  }

  // Animated wind/storm motion particles
  const vx = motion[0] * 1.4;
  const vy = motion[1] * 1.4;
  ctx.strokeStyle = "rgba(186, 230, 253, 0.48)";
  ctx.lineWidth = 1.2;
  for (const p of particles) {
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x - vx * 3.5, p.y - vy * 3.5);
    ctx.stroke();
  }

  // Rotating Doppler sweep beam
  const grad = ctx.createRadialGradient(cx, cy, 8, cx, cy, 165);
  grad.addColorStop(0, "rgba(56, 189, 248, 0.03)");
  grad.addColorStop(1, "rgba(56, 189, 248, 0.20)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.arc(cx, cy, 165, sweepAngle - 0.42, sweepAngle);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = "rgba(125, 211, 252, 0.55)";
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(sweepAngle) * 165, cy + Math.sin(sweepAngle) * 165);
  ctx.stroke();

  // Compass bearings
  ctx.fillStyle = "rgba(226, 232, 240, 0.65)";
  ctx.font = "600 10px JetBrains Mono, monospace";
  ctx.fillText("N", cx - 3, 12);
  ctx.fillText("S", cx - 3, HD_SIZE - 5);
  ctx.fillText("W", 5, cy + 4);
  ctx.fillText("E", HD_SIZE - 13, cy + 4);

  // Selected ward box
  if (wardRow != null && wardCol != null) {
    const x = wardCol * step;
    const y = wardRow * step;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2.2;
    ctx.strokeRect(x + 1, y + 1, step - 2, step - 2);
    const wNum = wardRow * CONFIG.NW + wardCol + 1;
    ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
    ctx.fillRect(x + 2, y + 2, 24, 13);
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 9px JetBrains Mono, monospace";
    ctx.fillText(`W${wNum}`, x + 4, y + 12);
  }
  ctx.restore();
}

function drawRiskGridHD(canvas, riskMatrix, wardRow, wardCol) {
  const ctx = canvas.getContext("2d");
  const step = HD_SIZE / CONFIG.NW;
  ctx.clearRect(0, 0, HD_SIZE, HD_SIZE);

  for (let r = 0; r < CONFIG.NW; r++) {
    for (let c = 0; c < CONFIG.NW; c++) {
      const risk = riskMatrix[r][c];
      const [cr, cg, cb] = riskColor(risk);
      const x = c * step;
      const y = r * step;

      ctx.fillStyle = `rgb(${cr},${cg},${cb})`;
      ctx.fillRect(x + 1, y + 1, step - 2, step - 2);

      const wNum = r * CONFIG.NW + c + 1;
      ctx.fillStyle = "rgba(255,255,255,0.86)";
      ctx.font = "700 9px JetBrains Mono, monospace";
      ctx.fillText(`${wNum}`, x + 4, y + 12);

      ctx.fillStyle = "rgba(255,255,255,0.72)";
      ctx.font = "600 9px JetBrains Mono, monospace";
      ctx.fillText(`${Math.round(risk * 100)}%`, x + 4, y + step - 6);
    }
  }

  if (wardRow != null && wardCol != null) {
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2.6;
    ctx.strokeRect(wardCol * step + 1.5, wardRow * step + 1.5, step - 3, step - 3);
  }
}

// ---- Ambient Background Weather Canvas ----
function renderAmbientBackground() {
  const canvas = document.getElementById("ambientCanvas");
  if (canvas.width !== window.innerWidth || canvas.height !== window.innerHeight) {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  }
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const kind = state.stressTest
    ? "storm"
    : state.liveWeather?.current?.weatherKind || "clear";

  const isRain = kind === "rain" || kind === "storm" || kind === "thunder";
  ctx.save();
  for (const p of state.ambientParticles) {
    if (isRain) {
      p.y += 0.012 * p.v;
      p.x += 0.002 * p.v;
      if (p.y > 1) p.y = 0;
      if (p.x > 1) p.x = 0;
      ctx.strokeStyle = kind === "thunder" ? "rgba(125, 211, 252, 0.25)" : "rgba(56, 189, 248, 0.18)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(p.x * W, p.y * H);
      ctx.lineTo(p.x * W + 3, p.y * H + 12);
      ctx.stroke();
    } else {
      p.x += 0.00035 * p.v;
      if (p.x > 1) p.x = 0;
      ctx.fillStyle = "rgba(148, 163, 184, 0.22)";
      ctx.beginPath();
      ctx.arc(p.x * W, p.y * H, p.s, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

// ---- Animation Loop ----
let lastFrameTs = 0;
function animateLoop(ts) {
  const dt = lastFrameTs ? (ts - lastFrameTs) / 1000 : 0.016;
  lastFrameTs = ts;

  state.sweepAngle = (state.sweepAngle + dt * 1.45) % (Math.PI * 2);

  // Move wind tracer particles
  const vx = (state.motion[0] || 0.2) * 18 * dt;
  const vy = (state.motion[1] || 0.1) * 18 * dt;
  for (const p of state.particles) {
    p.x = (p.x + vx + HD_SIZE) % HD_SIZE;
    p.y = (p.y + vy + HD_SIZE) % HD_SIZE;
  }

  // Auto-advance nowcast loop every ~650ms when playing
  if (state.playing && state.fc) {
    state.playAcc += dt;
    if (state.playAcc >= 0.65) {
      state.playAcc = 0;
      state.leadIdx = (state.leadIdx + 1) % CONFIG.T_OUT;
      updateLeadBuffersAndUI();
    }
  }

  if (state.riskData && state.selectedWard != null) {
    const alert = getSelectedWardAlert();
    drawRadarScope(
      document.getElementById("canvasObs"),
      hdBuffers.obs,
      alert.row,
      alert.col,
      state.sweepAngle,
      state.motion,
      state.particles
    );
    drawRadarScope(
      document.getElementById("canvasFc"),
      hdBuffers.fc,
      alert.row,
      alert.col,
      state.sweepAngle + 0.6,
      state.motion,
      state.particles
    );
    drawRadarScope(
      document.getElementById("canvasTruth"),
      hdBuffers.truth,
      alert.row,
      alert.col,
      state.sweepAngle + 1.2,
      state.motion,
      state.particles
    );
  }

  drawGlobalMapFrame(ts);
  drawLocationSatelliteFrame(dt);

  if (document.getElementById("radarMapTab").classList.contains("active")) {
    const frames = state.rvMeta?.frames || [];
    if (state.rvPlaying && frames.length) {
      state.rvPlayAcc += dt;
      if (state.rvPlayAcc >= 0.75) {
        state.rvPlayAcc = 0;
        state.rvFrameIdx = (state.rvFrameIdx + 1) % frames.length;
        const slider = document.getElementById("rvSlider");
        if (slider) slider.value = state.rvFrameIdx;
      }
    }
    drawLiveRegionalFrame(dt);
  }

  renderAmbientBackground();
  requestAnimationFrame(animateLoop);
}

// ---- Backend API Calls ----
async function checkBackendHealth() {
  const pill = document.getElementById("backendPill");
  try {
    const res = await fetch("/api/health");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    pill.classList.remove("offline");
    pill.textContent = `Backend Online • Uptime ${data.uptimeSeconds}s`;
  } catch {
    pill.classList.add("offline");
    pill.textContent = "Backend Offline";
  }
}

async function loadCityAreas(lat, lon, city) {
  const aid = ++state.areaLoadId;
  // Immediately switch ward context to the chosen city (zero stale Vijayapur labels)
  state.ctx = makeLocationContext(city, lat, lon, []);
  if (state.storm && state.fc) {
    runNowcast(true);
  }
  try {
    const res = await fetch(
      `/api/areas?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&city=${encodeURIComponent(city)}`
    );
    if (!res.ok) return;
    const data = await res.json();
    if (aid !== state.areaLoadId) return;
    if (Array.isArray(data.areas) && data.areas.length) {
      state.ctx = makeLocationContext(city, lat, lon, data.areas);
      if (state.storm && state.fc) {
        const csiCurve =
          state.evalData?.curves?.[
            state.modelId === "convlstm"
              ? "ConvLSTM"
              : state.modelId === "persistence"
              ? "Persistence"
              : "Advection (optical-flow)"
          ] || null;
        state.riskData = computeRiskMap(
          state.fc,
          state.storm.env,
          state.ctx,
          state.motion,
          csiCurve,
          state.horizonFrames
        );
        renderWardAndAlertUI();
      }
    }
  } catch {
    // Keep sector-based worldwide ward names cleanly
  }
}

function selectLocation(lat, lon, city, fromChip = false) {
  state.sourceMode = "live";
  document.getElementById("dataSourceSelect").value = "live";
  document.getElementById("seedGroup").style.display = "none";
  state.city = city;
  state.lat = Number(lat);
  state.lon = Number(lon);
  document.getElementById("searchDropdown").classList.remove("open");
  if (!fromChip) {
    document.querySelectorAll(".city-chip").forEach((c) => {
      c.classList.toggle("active", c.dataset.city?.toLowerCase() === city.toLowerCase());
    });
  }
  const inputEl = document.getElementById("citySearchInput");
  if (inputEl) inputEl.value = city;
  loadCityAreas(state.lat, state.lon, state.city);
  fetchLiveWeather(state.lat, state.lon, state.city);
}

async function fetchLiveWeather(lat, lon, city) {
  if (state.ctx?.city !== city || Math.hypot((state.ctx?.lat || 0) - lat, (state.ctx?.lon || 0) - lon) > 0.05) {
    state.ctx = makeLocationContext(city, lat, lon, []);
  }
  const url = `/api/weather/live?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&city=${encodeURIComponent(city)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error("Weather API failed");
  const data = await res.json();
  state.liveWeather = data;
  renderLiveBanner();
  renderHourlyForecast();
  loadLocationSatelliteView(lat, lon, city);
  if (state.sourceMode === "live") {
    runNowcast(true);
  }
  loadRainViewerTiles();
}

// ---- Global Interactive Weather & Nowcasting Map (Web Mercator z=2) ----
const GLOBAL_W = 1024;
const GLOBAL_H = 512;
const GLOBAL_Y_START = 0.25;
const GLOBAL_Y_SPAN = 3.0; // covers +80 deg to -66 deg cleanly

function globalLatLonToXY(lat, lon) {
  const clampedLat = Math.max(-66, Math.min(80, lat));
  const xFrac = (lon + 180) / 360;
  const latRad = (clampedLat * Math.PI) / 180;
  const yWorld = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * 4;
  return [
    xFrac * GLOBAL_W,
    ((yWorld - GLOBAL_Y_START) / GLOBAL_Y_SPAN) * GLOBAL_H,
  ];
}

function globalXYToLatLon(mx, my) {
  const xFrac = Math.max(0, Math.min(1, mx / GLOBAL_W));
  const lon = xFrac * 360 - 180;
  const yWorld = GLOBAL_Y_START + (my / GLOBAL_H) * GLOBAL_Y_SPAN;
  const n = Math.PI - (2 * Math.PI * yWorld) / 4;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return [Math.max(-65, Math.min(79, lat)), lon];
}

async function loadGlobalMap() {
  const z = 2;
  const off = document.createElement("canvas");
  off.width = 1024;
  off.height = 1024;
  const octx = off.getContext("2d");
  octx.fillStyle = "#040812";
  octx.fillRect(0, 0, 1024, 1024);

  const jobs = [];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      jobs.push({
        x,
        y,
        satP: loadImage(`/api/radar/tile?source=satellite&z=${z}&x=${x}&y=${y}`),
        lblP: loadImage(`/api/radar/tile?source=labels&z=${z}&x=${x}&y=${y}`),
      });
    }
  }
  const tiles = await Promise.all(
    jobs.map(async (j) => ({ x: j.x, y: j.y, sat: await j.satP, lbl: await j.lblP }))
  );
  for (const t of tiles) {
    if (t.sat) octx.drawImage(t.sat, t.x * 256, t.y * 256, 256, 256);
    if (t.lbl) octx.drawImage(t.lbl, t.x * 256, t.y * 256, 256, 256);
  }

  const cropped = document.createElement("canvas");
  cropped.width = GLOBAL_W;
  cropped.height = GLOBAL_H;
  const cctx = cropped.getContext("2d");
  cctx.drawImage(off, 0, GLOBAL_Y_START * 256, 1024, GLOBAL_Y_SPAN * 256, 0, 0, GLOBAL_W, GLOBAL_H);
  cctx.fillStyle = "rgba(4, 9, 22, 0.25)";
  cctx.fillRect(0, 0, GLOBAL_W, GLOBAL_H);
  state.globalBaseCanvas = cropped;

  // Fetch global hotspots + RainViewer z=2 global overlay
  fetch("/api/weather/global-hotspots")
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (d?.hotspots) state.globalHotspots = d.hotspots;
    })
    .catch(() => {});

  try {
    const metaRes = await fetch("/api/radar/meta");
    const meta = await metaRes.json();
    const latest = meta?.frames?.[meta.frames.length - 1];
    if (latest) {
      const rOff = document.createElement("canvas");
      rOff.width = 1024;
      rOff.height = 1024;
      const rctx = rOff.getContext("2d");
      const rJobs = [];
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          rJobs.push({
            x,
            y,
            imgP: loadImage(
              `/api/radar/tile?source=rainviewer&path=${encodeURIComponent(latest.path)}&z=${z}&x=${x}&y=${y}`
            ),
          });
        }
      }
      const rTiles = await Promise.all(
        rJobs.map(async (j) => ({ x: j.x, y: j.y, img: await j.imgP }))
      );
      for (const t of rTiles) {
        if (t.img && t.img.width > 4) rctx.drawImage(t.img, t.x * 256, t.y * 256, 256, 256);
      }
      const rCrop = document.createElement("canvas");
      rCrop.width = GLOBAL_W;
      rCrop.height = GLOBAL_H;
      rCrop.getContext("2d").drawImage(
        rOff,
        0,
        GLOBAL_Y_START * 256,
        1024,
        GLOBAL_Y_SPAN * 256,
        0,
        0,
        GLOBAL_W,
        GLOBAL_H
      );
      state.globalRadarCanvas = rCrop;
    }
  } catch {
    // ignore
  }
}

function drawGlobalMapFrame(ts = 0) {
  const canvas = document.getElementById("globalMapCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, GLOBAL_W, GLOBAL_H);

  if (state.globalBaseCanvas) {
    ctx.drawImage(state.globalBaseCanvas, 0, 0);
  } else {
    ctx.fillStyle = "#060c1a";
    ctx.fillRect(0, 0, GLOBAL_W, GLOBAL_H);
  }

  if (state.showGlobalRadar && state.globalRadarCanvas) {
    ctx.save();
    ctx.globalAlpha = 0.85;
    ctx.drawImage(state.globalRadarCanvas, 0, 0);
    ctx.restore();
  }

  // Subtle lat/lon graticule
  ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
  ctx.lineWidth = 1;
  [-120, -60, 0, 60, 120].forEach((lon) => {
    const [gx] = globalLatLonToXY(0, lon);
    ctx.beginPath();
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, GLOBAL_H);
    ctx.stroke();
  });
  [-30, 0, 30, 60].forEach((lat) => {
    const [, gy] = globalLatLonToXY(lat, 0);
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(GLOBAL_W, gy);
    ctx.stroke();
  });

  const pulse = (Math.sin(ts * 0.005) + 1) / 2;

  // Plot live global weather hotspot beacons
  for (const h of state.globalHotspots) {
    const [hx, hy] = globalLatLonToXY(h.lat, h.lon);
    const isStorm = h.precipMm >= 2 || h.gustsKmh >= 45 || h.weatherCode >= 80;
    const isRain = h.precipMm >= 0.2 || h.weatherCode >= 51;
    const color = isStorm ? "#ef4444" : isRain ? "#f97316" : "#22c55e";

    if (isStorm || isRain) {
      ctx.strokeStyle = isStorm
        ? `rgba(239, 68, 68, ${0.75 - pulse * 0.55})`
        : `rgba(249, 115, 22, ${0.65 - pulse * 0.45})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(hx, hy, 7 + pulse * 11, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#050914";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.fillStyle = "rgba(241, 245, 249, 0.9)";
    ctx.font = "600 11px Inter, sans-serif";
    ctx.fillText(`${h.name} ${Math.round(h.tempC)}°`, hx + 8, hy + 4);
  }

  // Active selected target reticle
  const [sx, sy] = globalLatLonToXY(state.lat, state.lon);
  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.arc(sx, sy, 11 + pulse * 5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = "#38bdf8";
  ctx.beginPath();
  ctx.arc(sx, sy, 4, 0, Math.PI * 2);
  ctx.fill();
}

// ---- Live HD Location Satellite Image (z=10 ESRI World Imagery) ----
async function loadLocationSatelliteView(lat, lon, city) {
  const loadId = ++state.locSatLoadingId;
  document.getElementById("locSatTitle").textContent = `Live Location Satellite View — ${city}`;
  document.getElementById("locSatSub").textContent = `Loading HD satellite imagery (${lat.toFixed(2)}°, ${lon.toFixed(2)}°)...`;

  const z = 10;
  const n = Math.pow(2, z);
  const { xtile, ytile, fx, fy } = latLonToTile(lat, lon, z);

  const off = document.createElement("canvas");
  off.width = 640;
  off.height = 400;
  const ctx = off.getContext("2d");
  ctx.fillStyle = "#050a15";
  ctx.fillRect(0, 0, 640, 400);

  const tilePx = 256;
  const ox = 320 - (tilePx + fx * tilePx);
  const oy = 200 - (tilePx + fy * tilePx);

  const jobs = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const tx = ((xtile + dx) % n + n) % n;
      const ty = Math.max(0, Math.min(n - 1, ytile + dy));
      jobs.push({
        dx,
        dy,
        satP: loadImage(`/api/radar/tile?source=satellite&z=${z}&x=${tx}&y=${ty}`),
        lblP: loadImage(`/api/radar/tile?source=labels&z=${z}&x=${tx}&y=${ty}`),
      });
    }
  }

  const loaded = await Promise.all(
    jobs.map(async (j) => ({ dx: j.dx, dy: j.dy, sat: await j.satP, lbl: await j.lblP }))
  );
  if (loadId !== state.locSatLoadingId) return;

  for (const t of loaded) {
    const px = ox + (t.dx + 1) * tilePx;
    const py = oy + (t.dy + 1) * tilePx;
    if (t.sat) ctx.drawImage(t.sat, px, py, tilePx, tilePx);
    if (t.lbl) ctx.drawImage(t.lbl, px, py, tilePx, tilePx);
  }

  ctx.fillStyle = "rgba(4, 9, 20, 0.22)";
  ctx.fillRect(0, 0, 640, 400);
  state.locSatCanvasBuffer = off;

  document.getElementById("locSatSub").textContent = `ESRI HD World Imagery (z=10) • ${lat.toFixed(3)}°, ${lon.toFixed(3)}°`;
}

function drawLocationSatelliteFrame(dt = 0.016) {
  const canvas = document.getElementById("locationSatCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const W = 640;
  const H = 400;

  ctx.clearRect(0, 0, W, H);
  if (state.locSatCanvasBuffer) {
    ctx.drawImage(state.locSatCanvasBuffer, 0, 0);
  } else {
    ctx.fillStyle = "#050a15";
    ctx.fillRect(0, 0, W, H);
  }

  const cur = state.liveWeather?.current;
  const kind = state.stressTest ? "storm" : cur?.weatherKind || "clear";
  const windSpd = cur?.windSpeedKmh ?? 10;
  const windDir = cur?.windDirDeg ?? 90;
  const rad = ((windDir + 180) * Math.PI) / 180;
  const vx = Math.sin(rad) * Math.max(24, windSpd * 3);
  const vy = -Math.cos(rad) * Math.max(24, windSpd * 3);

  ctx.save();
  const isRain = kind === "rain" || kind === "storm" || kind === "thunder" || (cur?.precipitationMm || 0) > 0.2;
  for (const p of state.locParticles) {
    if (isRain) {
      p.x = (p.x + vx * dt * 1.4 + W) % W;
      p.y = (p.y + (Math.abs(vy) + 140) * dt * p.v + H) % H;
      ctx.strokeStyle = "rgba(125, 211, 252, 0.52)";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x + 3, p.y + 13);
      ctx.stroke();
    } else {
      p.x = (p.x + vx * dt + W) % W;
      p.y = (p.y + vy * dt + H) % H;
      ctx.fillStyle = "rgba(226, 232, 240, 0.42)";
      ctx.beginPath();
      ctx.arc(p.x, p.y, 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Nowcast 64x64 km boundary reticle around target city
  ctx.strokeStyle = "rgba(56, 189, 248, 0.85)";
  ctx.lineWidth = 1.6;
  ctx.setLineDash([6, 4]);
  ctx.strokeRect(W / 2 - 95, H / 2 - 95, 190, 190);
  ctx.setLineDash([]);

  ctx.fillStyle = "#38bdf8";
  ctx.beginPath();
  ctx.arc(W / 2, H / 2, 4.5, 0, Math.PI * 2);
  ctx.fill();

  // Live HUD overlay card
  const hudText = cur
    ? `${state.city} • ${cur.tempC.toFixed(1)}°C • ${cur.weatherLabel} • Rain ${cur.precipitationMm.toFixed(1)} mm`
    : `${state.city} • Syncing live report...`;
  ctx.font = "700 12px Inter, sans-serif";
  const tw = ctx.measureText(hudText).width;
  ctx.fillStyle = "rgba(5, 10, 21, 0.84)";
  ctx.fillRect(12, 12, tw + 20, 28);
  ctx.strokeStyle = isRain ? "rgba(249, 115, 22, 0.65)" : "rgba(56, 189, 248, 0.45)";
  ctx.lineWidth = 1;
  ctx.strokeRect(12, 12, tw + 20, 28);
  ctx.fillStyle = "#f8fafc";
  ctx.fillText(hudText, 22, 30);
  ctx.restore();
}

let _searchTimer = null;
async function searchCity(query, autoSelectFirst = false) {
  const clean = query.trim();
  if (!clean) return;
  const dd = document.getElementById("searchDropdown");
  dd.innerHTML = `<div class="search-item">Searching worldwide...</div>`;
  dd.classList.add("open");
  try {
    const res = await fetch(`/api/geocode?q=${encodeURIComponent(clean)}`);
    const data = await res.json();
    if (!data.results || !data.results.length) {
      dd.innerHTML = `<div class="search-item">No city or area found for "${clean}"</div>`;
      return;
    }

    if (autoSelectFirst) {
      const top = data.results[0];
      const displayName = top.admin1 && top.admin1 !== top.name && !top.name.includes(",")
        ? `${top.name}, ${top.admin1}`
        : top.name;
      selectLocation(top.lat, top.lon, displayName);
      return;
    }

    dd.innerHTML = data.results
      .map(
        (r) => `
        <div class="search-item" data-lat="${r.lat}" data-lon="${r.lon}" data-name="${r.name}" data-admin="${r.admin1 || ""}">
          <strong>${r.name}</strong> <span style="color:var(--text-muted);">${r.admin1 ? r.admin1 + ", " : ""}${r.country || ""}</span>
        </div>`
      )
      .join("");
    dd.querySelectorAll(".search-item").forEach((item) => {
      item.addEventListener("click", () => {
        const displayName = item.dataset.admin && item.dataset.admin !== item.dataset.name && !item.dataset.name.includes(",")
          ? `${item.dataset.name}, ${item.dataset.admin}`
          : item.dataset.name;
        selectLocation(Number(item.dataset.lat), Number(item.dataset.lon), displayName);
      });
    });
  } catch {
    dd.innerHTML = `<div class="search-item">Search error</div>`;
  }
}

async function fetchAlertLog() {
  try {
    const res = await fetch("/api/alerts/log");
    const items = await res.json();
    const tbody = document.getElementById("alertLogBody");
    if (!items.length) {
      tbody.innerHTML = `<tr><td colspan="4" style="color:var(--text-dim);text-align:center;">No alerts dispatched yet</td></tr>`;
      return;
    }
    tbody.innerHTML = items
      .slice(0, 12)
      .map(
        (it) => `
        <tr>
          <td style="font-family:var(--mono);font-size:0.72rem;">${(it.timestamp || "").slice(11, 19)}</td>
          <td>${it.city} • W${it.ward}</td>
          <td style="font-family:var(--mono);">${it.riskPct}%</td>
          <td><span class="badge ${badgeClass(it.level)}">${it.level}</span></td>
        </tr>`
      )
      .join("");
  } catch {
    // ignore
  }
}

async function dispatchAlertToBackend() {
  const alert = getSelectedWardAlert();
  const btn = document.getElementById("dispatchAlertBtn");
  btn.textContent = "Dispatching...";
  try {
    await fetch("/api/alerts/log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        city: state.sourceMode === "live" ? state.city : `Synthetic #${state.seed}`,
        ward: alert.ward,
        wardName: alert.name,
        level: alert.level,
        riskPct: Math.round(alert.risk * 100),
        confidencePct: Math.round(alert.confidence * 100),
        peakDbz: Number(alert.peakDbz.toFixed(1)),
        mode: `${state.sourceMode}/${state.modelId}${state.stressTest ? "/stress" : ""}`,
      }),
    });
    await fetchAlertLog();
    btn.textContent = "Dispatched & Saved ✓";
    setTimeout(() => {
      btn.textContent = "Dispatch Ward Alert to Backend Log";
    }, 1800);
  } catch {
    btn.textContent = "Dispatch Failed";
  }
}

// ---- Live Regional Satellite / RainViewer HD Radar Mosaic (768x768) ----
const RV_MAP_SIZE = 768;
const RV_TILE_PX = 384; // 3x3 tiles of 384px cover 1152x1152 centered at 384,384

function latLonToTile(lat, lon, z) {
  const n = Math.pow(2, z);
  const xFloat = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const yFloat = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return {
    xtile: Math.floor(xFloat),
    ytile: Math.floor(yFloat),
    fx: xFloat - Math.floor(xFloat),
    fy: yFloat - Math.floor(yFloat),
    xFloat,
    yFloat,
  };
}

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

async function buildBasemapBuffer(lat, lon, z, style) {
  const n = Math.pow(2, z);
  const { xtile, ytile, fx, fy } = latLonToTile(lat, lon, z);
  const off = document.createElement("canvas");
  off.width = RV_MAP_SIZE;
  off.height = RV_MAP_SIZE;
  const ctx = off.getContext("2d");
  ctx.fillStyle = "#060c1a";
  ctx.fillRect(0, 0, RV_MAP_SIZE, RV_MAP_SIZE);

  const centerOffsetX = RV_MAP_SIZE / 2 - (RV_TILE_PX + fx * RV_TILE_PX);
  const centerOffsetY = RV_MAP_SIZE / 2 - (RV_TILE_PX + fy * RV_TILE_PX);

  const jobs = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const tx = ((xtile + dx) % n + n) % n;
      const ty = Math.max(0, Math.min(n - 1, ytile + dy));
      if (style === "satellite") {
        jobs.push({
          dx,
          dy,
          baseP: loadImage(`/api/radar/tile?source=satellite&z=${z}&x=${tx}&y=${ty}`),
          lblP: loadImage(`/api/radar/tile?source=labels&z=${z}&x=${tx}&y=${ty}`),
        });
      } else {
        jobs.push({
          dx,
          dy,
          baseP: loadImage(`/api/radar/tile?source=basemap&z=${z}&x=${tx}&y=${ty}`),
          lblP: Promise.resolve(null),
        });
      }
    }
  }

  const loaded = await Promise.all(
    jobs.map(async (j) => ({ dx: j.dx, dy: j.dy, base: await j.baseP, lbl: await j.lblP }))
  );

  for (const t of loaded) {
    const px = centerOffsetX + (t.dx + 1) * RV_TILE_PX;
    const py = centerOffsetY + (t.dy + 1) * RV_TILE_PX;
    if (t.base) ctx.drawImage(t.base, px, py, RV_TILE_PX, RV_TILE_PX);
    if (t.lbl) ctx.drawImage(t.lbl, px, py, RV_TILE_PX, RV_TILE_PX);
  }

  // Slight dark atmospheric tint on satellite so radar, labels, and wind streamlines pop clearly
  if (style === "satellite") {
    ctx.fillStyle = "rgba(4, 10, 22, 0.32)";
    ctx.fillRect(0, 0, RV_MAP_SIZE, RV_MAP_SIZE);
  }
  return off;
}

async function buildRadarOverlayBuffer(lat, lon, z, rvPath) {
  const n = Math.pow(2, z);
  const { xtile, ytile, fx, fy } = latLonToTile(lat, lon, z);
  const off = document.createElement("canvas");
  off.width = RV_MAP_SIZE;
  off.height = RV_MAP_SIZE;
  const ctx = off.getContext("2d");

  const centerOffsetX = RV_MAP_SIZE / 2 - (RV_TILE_PX + fx * RV_TILE_PX);
  const centerOffsetY = RV_MAP_SIZE / 2 - (RV_TILE_PX + fy * RV_TILE_PX);

  const jobs = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const tx = ((xtile + dx) % n + n) % n;
      const ty = Math.max(0, Math.min(n - 1, ytile + dy));
      jobs.push({
        dx,
        dy,
        radP: loadImage(
          `/api/radar/tile?source=rainviewer&path=${encodeURIComponent(rvPath)}&z=${z}&x=${tx}&y=${ty}`
        ),
      });
    }
  }

  const loaded = await Promise.all(jobs.map(async (j) => ({ dx: j.dx, dy: j.dy, rad: await j.radP })));
  for (const t of loaded) {
    if (t.rad && t.rad.width > 4) {
      const px = centerOffsetX + (t.dx + 1) * RV_TILE_PX;
      const py = centerOffsetY + (t.dy + 1) * RV_TILE_PX;
      ctx.drawImage(t.rad, px, py, RV_TILE_PX, RV_TILE_PX);
    }
  }
  return off;
}

async function loadRainViewerTiles() {
  const loadId = ++state.rvLoadingId;
  state.rvRadarCanvases = {};
  document.getElementById("rvTimeLabel").textContent = `Loading HD satellite & radar for ${state.city}...`;

  // Fetch basemap, regional 5x5 Open-Meteo grid, and RainViewer metadata in parallel
  const basePromise = buildBasemapBuffer(state.lat, state.lon, state.rvZoom, state.rvBasemap);
  const regionalPromise = fetch(
    `/api/radar/regional?lat=${encodeURIComponent(state.lat)}&lon=${encodeURIComponent(state.lon)}`
  )
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const metaPromise = fetch("/api/radar/meta")
    .then((r) => (r.ok ? r.json() : { frames: [] }))
    .catch(() => ({ frames: [] }));

  const [baseCanvas, regional, meta] = await Promise.all([basePromise, regionalPromise, metaPromise]);
  if (loadId !== state.rvLoadingId) return;

  state.rvBaseCanvas = baseCanvas;
  state.regionalWeather = regional;
  state.rvMeta = meta;

  const frames = meta?.frames || [];
  if (frames.length) {
    const slider = document.getElementById("rvSlider");
    slider.max = frames.length - 1;
    state.rvFrameIdx = frames.length - 1;
    slider.value = state.rvFrameIdx;

    // Immediately load the latest frame first so it appears fast
    state.rvRadarCanvases[state.rvFrameIdx] = await buildRadarOverlayBuffer(
      state.lat,
      state.lon,
      state.rvZoom,
      frames[state.rvFrameIdx].path
    );
    drawLiveRegionalFrame(0.016);

    // Preload remaining frames in background for zero-flicker smooth playback
    for (let i = frames.length - 2; i >= 0; i--) {
      if (loadId !== state.rvLoadingId) return;
      state.rvRadarCanvases[i] = await buildRadarOverlayBuffer(
        state.lat,
        state.lon,
        state.rvZoom,
        frames[i].path
      );
    }
  } else {
    drawLiveRegionalFrame(0.016);
  }
}

function latLonToCanvasXY(ptLat, ptLon, centerLat, centerLon, z) {
  const c = latLonToTile(centerLat, centerLon, z);
  const p = latLonToTile(ptLat, ptLon, z);
  return [
    RV_MAP_SIZE / 2 + (p.xFloat - c.xFloat) * RV_TILE_PX,
    RV_MAP_SIZE / 2 + (p.yFloat - c.yFloat) * RV_TILE_PX,
  ];
}

function drawLiveRegionalFrame(dt = 0.016) {
  const canvas = document.getElementById("liveTileCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const W = RV_MAP_SIZE;
  const cx = W / 2;
  const cy = W / 2;

  ctx.clearRect(0, 0, W, W);
  if (state.rvBaseCanvas) {
    ctx.drawImage(state.rvBaseCanvas, 0, 0);
  } else {
    ctx.fillStyle = "#060c1a";
    ctx.fillRect(0, 0, W, W);
  }

  // Layer 2: Live 5x5 Open-Meteo regional cloud & precipitation overlay
  const pts = state.regionalWeather?.points || [];
  if (pts.length) {
    for (const pt of pts) {
      const [px, py] = latLonToCanvasXY(pt.lat, pt.lon, state.lat, state.lon, state.rvZoom);
      if (px < -140 || px > W + 140 || py < -140 || py > W + 140) continue;
      if (pt.precipMm > 0.05) {
        const rad = 110;
        const g = ctx.createRadialGradient(px, py, 8, px, py, rad);
        const intensity = Math.min(0.75, 0.25 + pt.precipMm / 12);
        g.addColorStop(0, `rgba(34, 197, 94, ${intensity})`);
        g.addColorStop(0.5, `rgba(56, 189, 248, ${intensity * 0.65})`);
        g.addColorStop(1, "rgba(56, 189, 248, 0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, Math.PI * 2);
        ctx.fill();
      } else if (pt.cloudCover > 15) {
        const rad = 120;
        const g = ctx.createRadialGradient(px, py, 10, px, py, rad);
        const alpha = Math.min(0.28, (pt.cloudCover / 100) * 0.26);
        g.addColorStop(0, `rgba(203, 213, 225, ${alpha})`);
        g.addColorStop(1, "rgba(203, 213, 225, 0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Layer 3: Preloaded RainViewer HD Radar Tile Overlay (with smooth cross-fade)
  const frames = state.rvMeta?.frames || [];
  const curRadar = state.rvRadarCanvases[state.rvFrameIdx];
  const nextIdx = frames.length ? (state.rvFrameIdx + 1) % frames.length : 0;
  const nextRadar = state.rvRadarCanvases[nextIdx];
  if (curRadar) {
    const blend = state.rvPlaying ? Math.min(1, state.rvPlayAcc / 0.75) : 0;
    ctx.save();
    ctx.globalAlpha = 0.88 * (1 - blend * 0.45);
    ctx.drawImage(curRadar, 0, 0);
    if (nextRadar && blend > 0.05) {
      ctx.globalAlpha = 0.88 * blend * 0.45;
      ctx.drawImage(nextRadar, 0, 0);
    }
    ctx.restore();
  }

  // Layer 4: Animated Regional Wind Streamlines from Live Open-Meteo Wind
  const curWindSpeed = state.liveWeather?.current?.windSpeedKmh || 10;
  const curWindDir = state.liveWeather?.current?.windDirDeg ?? 90;
  const moveRad = ((curWindDir + 180) * Math.PI) / 180;
  const baseVx = Math.sin(moveRad) * Math.max(22, curWindSpeed * 3.2);
  const baseVy = -Math.cos(moveRad) * Math.max(22, curWindSpeed * 3.2);

  ctx.save();
  ctx.lineCap = "round";
  for (const p of state.rvParticles) {
    // Interpolate wind from nearest regional grid point if available
    let vx = baseVx;
    let vy = baseVy;
    if (pts.length) {
      let bestD = Infinity;
      let bestPt = null;
      for (const pt of pts) {
        const [gx, gy] = latLonToCanvasXY(pt.lat, pt.lon, state.lat, state.lon, state.rvZoom);
        const d = (gx - p.x) * (gx - p.x) + (gy - p.y) * (gy - p.y);
        if (d < bestD) {
          bestD = d;
          bestPt = pt;
        }
      }
      if (bestPt) {
        const rad = (((bestPt.windDirDeg || 0) + 180) * Math.PI) / 180;
        const spd = Math.max(22, (bestPt.windSpeedKmh || 10) * 3.2);
        vx = Math.sin(rad) * spd;
        vy = -Math.cos(rad) * spd;
      }
    }

    p.x = (p.x + vx * dt + W) % W;
    p.y = (p.y + vy * dt + W) % W;

    const mag = Math.hypot(vx, vy) || 1;
    const tx = p.x - (vx / mag) * p.len;
    const ty = p.y - (vy / mag) * p.len;
    const grad = ctx.createLinearGradient(tx, ty, p.x, p.y);
    grad.addColorStop(0, "rgba(125, 211, 252, 0)");
    grad.addColorStop(1, "rgba(125, 211, 252, 0.72)");
    ctx.strokeStyle = grad;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(tx, ty);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  }

  // Layer 5: Rotating Regional Doppler Radar Sweep + Range Rings
  const sweep = state.sweepAngle;
  const sweepGrad = ctx.createRadialGradient(cx, cy, 12, cx, cy, 340);
  sweepGrad.addColorStop(0, "rgba(56, 189, 248, 0.02)");
  sweepGrad.addColorStop(1, "rgba(56, 189, 248, 0.16)");
  ctx.fillStyle = sweepGrad;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.arc(cx, cy, 340, sweep - 0.36, sweep);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = "rgba(56, 189, 248, 0.52)";
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(sweep) * 340, cy + Math.sin(sweep) * 340);
  ctx.stroke();

  // Concentric range rings
  ctx.strokeStyle = "rgba(148, 163, 184, 0.32)";
  ctx.setLineDash([5, 5]);
  [110, 220, 330].forEach((r, idx) => {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "rgba(226, 232, 240, 0.75)";
    ctx.font = "600 11px JetBrains Mono, monospace";
    const km = Math.round(((idx + 1) * 55) / (state.rvZoom - 4.5));
    ctx.fillText(`${km} km`, cx + 6, cy - r + 14);
  });
  ctx.setLineDash([]);

  // Center city marker
  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.arc(cx, cy, 14, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = "#38bdf8";
  ctx.beginPath();
  ctx.arc(cx, cy, 5, 0, Math.PI * 2);
  ctx.fill();

  // Crisp City Label Pill
  const cond = state.liveWeather?.current?.weatherLabel || "Live";
  const precip = state.liveWeather?.current?.precipitationMm ?? 0;
  const badgeText = `${state.city} • ${cond} (${precip.toFixed(1)} mm) • Wind ${curWindSpeed.toFixed(0)} km/h`;
  ctx.font = "700 13px Inter, sans-serif";
  const tw = ctx.measureText(badgeText).width;
  ctx.fillStyle = "rgba(5, 10, 21, 0.82)";
  ctx.fillRect(14, 14, tw + 22, 30);
  ctx.strokeStyle = "rgba(56, 189, 248, 0.45)";
  ctx.lineWidth = 1;
  ctx.strokeRect(14, 14, tw + 22, 30);
  ctx.fillStyle = "#f8fafc";
  ctx.fillText(badgeText, 25, 34);
  ctx.restore();

  if (frames.length) {
    const frame = frames[state.rvFrameIdx];
    const dtObj = new Date(frame.time * 1000);
    document.getElementById("rvTimeLabel").textContent =
      `RainViewer + Satellite (${dtObj.toLocaleTimeString()}) • ${state.city}`;
    document.getElementById("rvFrameCounter").textContent =
      `Frame ${state.rvFrameIdx + 1} / ${frames.length}`;
  } else {
    document.getElementById("rvTimeLabel").textContent =
      `HD Satellite + Live Wind Field • ${state.city}`;
    document.getElementById("rvFrameCounter").textContent = `Live Stream`;
  }
}

// ---- Live Banner & 12h Hourly Forecast ----
function renderLiveBanner() {
  if (!state.liveWeather) return;
  const w = state.liveWeather;
  const c = w.current;

  document.getElementById("liveCityVal").textContent = w.city;
  document.getElementById("liveTimeVal").textContent = `${c.time} (${w.cached ? "Cached" : "Live"})`;
  document.getElementById("liveCondVal").textContent = c.weatherLabel;
  document.getElementById("liveCloudVal").textContent = `Cloud: ${c.cloudCover.toFixed(0)}%`;
  document.getElementById("liveTempVal").textContent = `${c.tempC.toFixed(1)} °C`;
  document.getElementById("liveFeelsVal").textContent = `Feels ${c.feelsLikeC.toFixed(1)} °C`;
  document.getElementById("livePrecipVal").textContent = `${c.precipitationMm.toFixed(2)} mm`;
  document.getElementById("liveRhVal").textContent = `RH: ${c.humidity.toFixed(0)}%`;
  document.getElementById("liveWindVal").textContent = `${c.windSpeedKmh.toFixed(1)} km/h`;
  document.getElementById("liveGustVal").textContent = `Dir ${c.windDirDeg.toFixed(0)}° • Gust ${c.windGustsKmh.toFixed(0)}`;
  document.getElementById("livePressVal").textContent = `${c.pressureHpa.toFixed(1)} hPa`;
  document.getElementById("liveCoordsVal").textContent = `${w.latitude.toFixed(2)}°, ${w.longitude.toFixed(2)}°`;
  document.getElementById("liveCapeVal").textContent = `${c.cape.toFixed(0)} J/kg`;
  document.getElementById("liveSourceTag").textContent = w.source;
}

function renderHourlyForecast() {
  const hourly = state.liveWeather?.hourly || [];
  if (!hourly.length) return;

  document.getElementById("hourlySub").textContent = `${state.city} • Next 12 Hours (Open-Meteo)`;
  document.getElementById("hourlyTableBody").innerHTML = hourly
    .map(
      (h) => `
      <tr>
        <td style="font-family:var(--mono);">${h.time.slice(11, 16)}</td>
        <td style="font-family:var(--mono);">${(h.tempC ?? 0).toFixed(1)}°C</td>
        <td style="font-family:var(--mono);color:#7dd3fc;">${(h.precipMm ?? 0).toFixed(2)} mm</td>
        <td style="font-family:var(--mono);">${h.precipProb ?? 0}%</td>
        <td style="font-family:var(--mono);">${Math.round(h.cape ?? 0)}</td>
        <td style="font-family:var(--mono);">${Math.round(h.windKmh ?? 0)} km/h</td>
      </tr>`
    )
    .join("");

  // Draw 12h precipitation + CAPE chart
  const canvas = document.getElementById("hourlyChart");
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#050914";
  ctx.fillRect(0, 0, W, H);

  const pad = { l: 42, r: 42, t: 26, b: 32 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;

  const maxPrecip = Math.max(2, ...hourly.map((h) => h.precipMm || 0));
  const maxCape = Math.max(1000, ...hourly.map((h) => h.cape || 0));

  ctx.strokeStyle = "rgba(148,163,184,0.16)";
  ctx.font = "10px JetBrains Mono, monospace";
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (ph * i) / 4;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(W - pad.r, y);
    ctx.stroke();
    ctx.fillStyle = "#38bdf8";
    ctx.fillText((maxPrecip * (1 - i / 4)).toFixed(1), 6, y + 4);
    ctx.fillStyle = "#f97316";
    ctx.fillText(Math.round(maxCape * (1 - i / 4)), W - pad.r + 6, y + 4);
  }

  // Bars for precipitation
  const bw = (pw / hourly.length) * 0.56;
  hourly.forEach((h, i) => {
    const x = pad.l + (i + 0.22) * (pw / hourly.length);
    const bh = ((h.precipMm || 0) / maxPrecip) * ph;
    ctx.fillStyle = "rgba(56, 189, 248, 0.72)";
    ctx.fillRect(x, pad.t + ph - bh, bw, bh);
    ctx.fillStyle = "#94a3b8";
    ctx.fillText(h.time.slice(11, 13) + "h", x - 2, H - 10);
  });

  // Line for CAPE
  ctx.strokeStyle = "#f97316";
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  hourly.forEach((h, i) => {
    const x = pad.l + (i + 0.5) * (pw / hourly.length);
    const y = pad.t + ph - ((h.cape || 0) / maxCape) * ph;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = "#38bdf8";
  ctx.fillText("Precip (mm/h)", pad.l, 15);
  ctx.fillStyle = "#f97316";
  ctx.fillText("CAPE (J/kg)", pad.l + 115, 15);
}

// ---- Simulation & Nowcast Updating ----
function runNowcast(resetWardToHighest = false) {
  let sample;
  if (state.sourceMode === "live" && state.liveWeather) {
    sample = makeLiveSequence(state.liveWeather, state.stressTest);
  } else {
    [sample] = makeDataset(1, state.seed);
  }

  state.storm = sample;
  state.motion = estimateMotion(sample.X);
  if (Math.hypot(state.motion[0], state.motion[1]) < 0.05) {
    state.motion = sample.trueWind;
  }

  const model = MODELS[state.modelId];
  state.fc = model.fn(sample.X);

  const csiCurve =
    state.evalData?.curves?.[
      state.modelId === "convlstm"
        ? "ConvLSTM"
        : state.modelId === "persistence"
        ? "Persistence"
        : "Advection (optical-flow)"
    ] || null;

  state.riskData = computeRiskMap(
    state.fc,
    sample.env,
    state.ctx,
    state.motion,
    csiCurve,
    state.horizonFrames
  );

  if (resetWardToHighest || state.selectedWard == null) {
    let bestR = 0, bestC = 0, bestRisk = -1;
    for (let r = 0; r < CONFIG.NW; r++) {
      for (let c = 0; c < CONFIG.NW; c++) {
        if (state.riskData.riskMatrix[r][c] > bestRisk) {
          bestRisk = state.riskData.riskMatrix[r][c];
          bestR = r;
          bestC = c;
        }
      }
    }
    state.selectedWard = bestR * CONFIG.NW + bestC + 1;
  }

  updateLeadBuffersAndUI();
}

function getSelectedWardAlert() {
  const r = Math.floor((state.selectedWard - 1) / CONFIG.NW);
  const c = (state.selectedWard - 1) % CONFIG.NW;
  return state.riskData.grid[r][c];
}

function badgeClass(level) {
  return {
    "No Threat": "badge-none",
    Advisory: "badge-advisory",
    Watch: "badge-watch",
    "Severe Warning": "badge-severe",
  }[level] || "badge-none";
}

function updateLeadBuffersAndUI() {
  const obsRes = renderHDFieldToImageData(
    document.getElementById("canvasObs").getContext("2d"),
    state.storm.X[state.storm.X.length - 1]
  );
  const fcRes = renderHDFieldToImageData(
    document.getElementById("canvasFc").getContext("2d"),
    state.fc[state.leadIdx]
  );
  const truthRes = renderHDFieldToImageData(
    document.getElementById("canvasTruth").getContext("2d"),
    state.storm.Y[state.leadIdx]
  );

  hdBuffers.obs = obsRes.img;
  hdBuffers.fc = fcRes.img;
  hdBuffers.truth = truthRes.img;

  const leadMin = (state.leadIdx + 1) * CONFIG.STEP_MIN;
  document.getElementById("obsMaxDbz").textContent = `${obsRes.maxVal.toFixed(1)} dBZ`;
  document.getElementById("fcMaxDbz").textContent = `${fcRes.maxVal.toFixed(1)} dBZ`;
  document.getElementById("truthMaxDbz").textContent = `${truthRes.maxVal.toFixed(1)} dBZ`;
  document.getElementById("fcTitle").textContent = `Forecast (+${leadMin} min)`;
  document.getElementById("truthTitle").textContent =
    state.sourceMode === "live" ? `Projected (+${leadMin} min)` : `Ground Truth (+${leadMin} min)`;
  document.getElementById("leadReadout").textContent = `Lead Time: +${leadMin} min (Frame ${state.leadIdx + 1} / ${CONFIG.T_OUT})`;

  document.querySelectorAll(".lead-pill").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.idx) === state.leadIdx);
  });
  document.getElementById("leadSlider").value = state.leadIdx;

  renderWardAndAlertUI();
}

function renderWardAndAlertUI() {
  const alert = getSelectedWardAlert();
  const cityLabel = state.sourceMode === "live" ? state.city : `Synthetic #${state.seed}`;
  document.getElementById("radarMeta").textContent = `320×320 HD Smooth | ${cityLabel} • Ward #${alert.ward} (${alert.name})`;
  const wardSubMapEl = document.getElementById("wardMapSub");
  if (wardSubMapEl) {
    wardSubMapEl.textContent = `${cityLabel} • 64×64 km Domain (8×8 Wards)`;
  }

  drawRiskGridHD(document.getElementById("canvasRisk"), state.riskData.riskMatrix, alert.row, alert.col);

  const flatWards = state.riskData.grid.flat().sort((a, b) => b.risk - a.risk);
  const tbody = document.getElementById("wardTableBody");
  tbody.innerHTML = flatWards
    .map(
      (w) => `
      <tr class="clickable-row ${w.ward === alert.ward ? "selected-row" : ""}" data-ward="${w.ward}">
        <td style="font-family:var(--mono);font-weight:700;">#${w.ward}</td>
        <td>${w.name}</td>
        <td style="font-family:var(--mono);">${w.peakDbz.toFixed(1)}</td>
        <td style="font-family:var(--mono);">${w.rainMmHr.toFixed(1)}</td>
        <td style="font-family:var(--mono);font-weight:700;">${(w.risk * 100).toFixed(0)}%</td>
        <td><span class="badge ${badgeClass(w.level)}">${w.level}</span></td>
      </tr>`
    )
    .join("");

  tbody.querySelectorAll("tr").forEach((tr) => {
    tr.addEventListener("click", () => {
      state.selectedWard = Number(tr.dataset.ward);
      renderWardAndAlertUI();
    });
  });

  // Alert card
  const alertCard = document.getElementById("alertCard");
  alertCard.classList.toggle("alert-critical", alert.level === "Severe Warning" || alert.level === "Watch");

  document.getElementById("wardHeading").textContent = `Ward #${alert.ward} — ${alert.name}`;
  const coordNote = alert.cellLat != null ? ` (${alert.cellLat.toFixed(2)}°, ${alert.cellLon.toFixed(2)}°)` : "";
  document.getElementById("wardSub").textContent =
    `${cityLabel}${coordNote} • Row ${alert.row + 1}, Col ${alert.col + 1} • Pop ~${alert.populationK}k • Peak ETA +${alert.leadMin}m`;
  const badgeEl = document.getElementById("wardLevelBadge");
  badgeEl.textContent = alert.level;
  badgeEl.className = `badge ${badgeClass(alert.level)}`;

  document.getElementById("kpiRisk").textContent = `${(alert.risk * 100).toFixed(0)}%`;
  document.getElementById("kpiConfidence").textContent = `${(alert.confidence * 100).toFixed(0)}%`;
  document.getElementById("kpiDbz").textContent = `${alert.peakDbz.toFixed(1)} dBZ`;
  document.getElementById("kpiRain").textContent = `${alert.rainMmHr.toFixed(1)} mm/h`;

  document.querySelectorAll("#hazardPills .hazard-pill").forEach((pill) => {
    pill.classList.toggle("active", Boolean(alert.flags[pill.dataset.flag]));
  });

  const compEntries = [
    ["Rain Rate (35%)", alert.components.rain],
    ["Reflectivity (25%)", alert.components.reflectivity],
    ["Lightning (20%)", alert.components.lightning],
    ["CAPE (10%)", alert.components.cape],
    ["Vulnerability (10%)", alert.components.vulnerability],
  ];
  document.getElementById("riskBreakdown").innerHTML = compEntries
    .map(
      ([label, val]) => `
      <div class="rb-row">
        <span style="color:var(--text-muted);">${label}</span>
        <div class="rb-track"><div class="rb-fill" style="width:${Math.min(100, (val / 0.35) * 100)}%"></div></div>
        <span style="font-family:var(--mono); text-align:right;">+${(val * 100).toFixed(1)}%</span>
      </div>`
    )
    .join("");

  document.getElementById("alertConsole").textContent = formatAlert(alert, cityLabel);

  document.getElementById("seedTag").textContent =
    state.sourceMode === "live"
      ? `Live: ${state.city}${state.stressTest ? " (Stress Test)" : ""}`
      : `Synthetic Seed #${state.seed}`;

  const counts = {};
  for (const lvl of CONFIG.LEVELS) counts[lvl] = 0;
  for (const w of flatWards) counts[w.level]++;

  document.getElementById("levelCounts").innerHTML = CONFIG.LEVELS.map((lvl) => {
    const color =
      lvl === "Severe Warning"
        ? "var(--red)"
        : lvl === "Watch"
        ? "var(--orange)"
        : lvl === "Advisory"
        ? "var(--yellow)"
        : "var(--green)";
    return `
      <div class="lc-card">
        <div class="lc-num" style="color:${color};">${counts[lvl]}</div>
        <div class="lc-lbl">${lvl}</div>
      </div>`;
  }).join("");

  renderWarningBanner(cityLabel);
}

function renderWarningBanner(cityLabel) {
  const banner = document.getElementById("warningBanner");
  const badge = document.getElementById("warningSevBadge");
  const headline = document.getElementById("warningHeadline");
  const triggersEl = document.getElementById("warningTriggers");
  if (!banner) return;

  const w = evaluateLiveWarnings(state.liveWeather, state.riskData, state.stressTest, cityLabel);
  banner.className = `warning-banner sev-${w.severity}`;
  badge.textContent = w.label;
  badge.className = `badge ${
    w.severity === "severe"
      ? "badge-severe"
      : w.severity === "watch"
      ? "badge-watch"
      : w.severity === "advisory"
      ? "badge-advisory"
      : "badge-none"
  }`;
  headline.textContent = w.headline;
  triggersEl.innerHTML = w.triggers
    .map((t) => `<span class="trigger-chip">${t}</span>`)
    .join("");
}

// ---- Evaluation Suite Rendering ----
function renderEvaluation() {
  if (!state.evalData) return;
  const metric = document.getElementById("evalMetricSelect").value;
  const thr = Number(document.getElementById("evalThrSelect").value);
  const { rows } = state.evalData;

  const canvas = document.getElementById("evalChart");
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#050914";
  ctx.fillRect(0, 0, W, H);

  const pad = { l: 54, r: 20, t: 28, b: 44 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;

  const modelColors = {
    Persistence: "#94a3b8",
    "Advection (optical-flow)": "#38bdf8",
    ConvLSTM: "#22c55e",
  };

  const filtered = rows.filter((r) => r.thr === thr);
  let yMax = metric === "mae" || metric === "rmse" ? Math.max(...filtered.map((r) => r[metric] || 0), 1) : 1.0;
  if (metric === "mae" || metric === "rmse") yMax = Math.ceil(yMax / 2) * 2;

  ctx.strokeStyle = "rgba(148,163,184,0.16)";
  ctx.lineWidth = 1;
  ctx.font = "11px JetBrains Mono, monospace";
  ctx.fillStyle = "#94a3b8";
  for (let i = 0; i <= 5; i++) {
    const y = pad.t + (ph * i) / 5;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(W - pad.r, y);
    ctx.stroke();
    const val = yMax * (1 - i / 5);
    ctx.fillText(val.toFixed(metric === "mae" || metric === "rmse" ? 1 : 2), 10, y + 4);
  }

  [30, 60, 90, 120, 150, 180].forEach((lead) => {
    const x = pad.l + ((lead - 10) / 170) * pw;
    ctx.beginPath();
    ctx.moveTo(x, pad.t);
    ctx.lineTo(x, H - pad.b);
    ctx.stroke();
    ctx.fillText(`+${lead}m`, x - 16, H - pad.b + 18);
  });

  const modelNames = ["Persistence", "Advection (optical-flow)", "ConvLSTM"];
  modelNames.forEach((mName) => {
    const pts = filtered.filter((r) => r.model === mName);
    ctx.strokeStyle = modelColors[mName];
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const val = Number.isNaN(p[metric]) ? 0 : p[metric];
      const x = pad.l + ((p.leadMin - 10) / 170) * pw;
      const y = pad.t + ph - (val / yMax) * ph;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    pts.forEach((p) => {
      const val = Number.isNaN(p[metric]) ? 0 : p[metric];
      const x = pad.l + ((p.leadMin - 10) / 170) * pw;
      const y = pad.t + ph - (val / yMax) * ph;
      ctx.fillStyle = modelColors[mName];
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fill();
    });
  });

  let lx = pad.l;
  modelNames.forEach((mName) => {
    ctx.fillStyle = modelColors[mName];
    ctx.fillRect(lx, 10, 14, 4);
    ctx.fillStyle = "#e2e8f0";
    ctx.fillText(mName, lx + 20, 16);
    lx += ctx.measureText(mName).width + 44;
  });

  const leads = [30, 60, 120, 180];
  const summaryRows = rows.filter((r) => leads.includes(r.leadMin) && (r.thr === 35 || r.thr === 45));
  document.getElementById("evalTableBody").innerHTML = summaryRows
    .map(
      (r) => `
      <tr>
        <td style="font-weight:600;">${r.model}</td>
        <td style="font-family:var(--mono);">${r.thr} dBZ</td>
        <td style="font-family:var(--mono);">+${r.leadMin} min</td>
        <td style="font-family:var(--mono);">${Number.isNaN(r.pod) ? "-" : r.pod.toFixed(2)}</td>
        <td style="font-family:var(--mono);">${Number.isNaN(r.far) ? "-" : r.far.toFixed(2)}</td>
        <td style="font-family:var(--mono);font-weight:700;color:#7dd3fc;">${Number.isNaN(r.csi) ? "-" : r.csi.toFixed(2)}</td>
        <td style="font-family:var(--mono);">${r.mae.toFixed(2)}</td>
      </tr>`
    )
    .join("");
}

function downloadMetricsCsv() {
  if (!state.evalData) return;
  const header = "model,threshold_dBZ,lead_min,POD,FAR,CSI,MAE_dBZ,RMSE_dBZ\n";
  const body = state.evalData.rows
    .map((r) => [r.model, r.thr, r.leadMin, r.pod.toFixed(4), r.far.toFixed(4), r.csi.toFixed(4), r.mae.toFixed(4), r.rmse.toFixed(4)].join(","))
    .join("\n");
  const blob = new Blob([header + body], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "metrics.csv";
  a.click();
}

function attachCanvasWardClick(canvasId) {
  const canvas = document.getElementById(canvasId);
  canvas.addEventListener("click", (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * CONFIG.NW;
    const y = ((e.clientY - rect.top) / rect.height) * CONFIG.NW;
    const col = Math.min(CONFIG.NW - 1, Math.max(0, Math.floor(x)));
    const row = Math.min(CONFIG.NW - 1, Math.max(0, Math.floor(y)));
    state.selectedWard = row * CONFIG.NW + col + 1;
    renderWardAndAlertUI();
  });
}

// ---- Initialization ----
async function init() {
  buildColorbar();

  // Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.tab).classList.add("active");
    });
  });

  // Top controls
  document.getElementById("dataSourceSelect").addEventListener("change", (e) => {
    state.sourceMode = e.target.value;
    document.getElementById("seedGroup").style.display = state.sourceMode === "synthetic" ? "flex" : "none";
    runNowcast(true);
  });

  document.getElementById("modelSelect").addEventListener("change", (e) => {
    state.modelId = e.target.value;
    runNowcast(false);
  });

  document.getElementById("seedInput").addEventListener("change", (e) => {
    state.seed = Math.max(1, parseInt(e.target.value, 10) || 10);
    runNowcast(true);
  });

  document.getElementById("horizonSelect").addEventListener("change", (e) => {
    state.horizonFrames = Number(e.target.value);
    runNowcast(false);
  });

  document.getElementById("stressTestBtn").addEventListener("click", (e) => {
    state.stressTest = !state.stressTest;
    e.target.classList.toggle("active", state.stressTest);
    e.target.textContent = `Storm Stress Test: ${state.stressTest ? "ON" : "OFF"}`;
    runNowcast(true);
  });

  document.getElementById("refreshLiveBtn").addEventListener("click", () => {
    fetchLiveWeather(state.lat, state.lon, state.city);
  });

  // City presets & search
  document.querySelectorAll(".city-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.querySelectorAll(".city-chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      selectLocation(Number(chip.dataset.lat), Number(chip.dataset.lon), chip.dataset.city, true);
    });
  });

  document.getElementById("citySearchBtn").addEventListener("click", () => {
    clearTimeout(_searchTimer);
    searchCity(document.getElementById("citySearchInput").value, true);
  });

  document.getElementById("citySearchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      clearTimeout(_searchTimer);
      searchCity(e.target.value, true);
    }
  });

  document.getElementById("citySearchInput").addEventListener("input", (e) => {
    clearTimeout(_searchTimer);
    const val = e.target.value.trim();
    if (val.length < 2) {
      document.getElementById("searchDropdown").classList.remove("open");
      return;
    }
    _searchTimer = setTimeout(() => searchCity(val, false), 320);
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".city-search-wrap")) {
      document.getElementById("searchDropdown").classList.remove("open");
    }
  });

  // Timeline
  document.getElementById("leadSlider").addEventListener("input", (e) => {
    state.leadIdx = Number(e.target.value);
    updateLeadBuffersAndUI();
  });

  document.getElementById("prevStepBtn").addEventListener("click", () => {
    state.leadIdx = (state.leadIdx - 1 + CONFIG.T_OUT) % CONFIG.T_OUT;
    updateLeadBuffersAndUI();
  });

  document.getElementById("nextStepBtn").addEventListener("click", () => {
    state.leadIdx = (state.leadIdx + 1) % CONFIG.T_OUT;
    updateLeadBuffersAndUI();
  });

  document.getElementById("playBtn").addEventListener("click", (e) => {
    state.playing = !state.playing;
    e.target.textContent = state.playing ? "⏸ Pause Loop" : "▶ Play 3h Loop";
  });

  document.querySelectorAll(".lead-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.leadIdx = Number(btn.dataset.idx);
      updateLeadBuffersAndUI();
    });
  });

  // RainViewer & Regional Map controls
  document.getElementById("rvBasemapSelect").addEventListener("change", (e) => {
    state.rvBasemap = e.target.value;
    loadRainViewerTiles();
  });

  document.getElementById("rvZoomSelect").addEventListener("change", (e) => {
    state.rvZoom = Number(e.target.value);
    loadRainViewerTiles();
  });

  document.getElementById("rvSlider").addEventListener("input", (e) => {
    state.rvFrameIdx = Number(e.target.value);
    state.rvPlayAcc = 0;
    drawLiveRegionalFrame(0);
  });

  document.getElementById("rvRefreshBtn").addEventListener("click", loadRainViewerTiles);

  document.getElementById("rvPlayBtn").addEventListener("click", (e) => {
    state.rvPlaying = !state.rvPlaying;
    e.target.textContent = state.rvPlaying ? "⏸ Animate" : "▶ Animate";
  });

  // Dispatch Alert & Evaluation
  document.getElementById("dispatchAlertBtn").addEventListener("click", dispatchAlertToBackend);
  document.getElementById("evalMetricSelect").addEventListener("change", renderEvaluation);
  document.getElementById("evalThrSelect").addEventListener("change", renderEvaluation);
  document.getElementById("downloadCsvBtn").addEventListener("click", downloadMetricsCsv);

  // Global Map controls + click/hover selection
  document.getElementById("globalRadarToggleBtn").addEventListener("click", (e) => {
    state.showGlobalRadar = !state.showGlobalRadar;
    e.target.textContent = `RainViewer Global Layer: ${state.showGlobalRadar ? "ON" : "OFF"}`;
  });
  document.getElementById("refreshGlobalBtn").addEventListener("click", loadGlobalMap);

  const gCanvas = document.getElementById("globalMapCanvas");
  const gTooltip = document.getElementById("globalMapTooltip");

  gCanvas.addEventListener("mousemove", (e) => {
    const rect = gCanvas.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * GLOBAL_W;
    const my = ((e.clientY - rect.top) / rect.height) * GLOBAL_H;
    let nearest = null;
    let bestD = 256;
    for (const h of state.globalHotspots) {
      const [hx, hy] = globalLatLonToXY(h.lat, h.lon);
      const d = (hx - mx) * (hx - mx) + (hy - my) * (hy - my);
      if (d < bestD) {
        bestD = d;
        nearest = h;
      }
    }
    gTooltip.style.display = "block";
    gTooltip.style.left = `${Math.min(rect.width - 190, Math.max(8, e.clientX - rect.left + 12))}px`;
    gTooltip.style.top = `${Math.max(8, e.clientY - rect.top - 28)}px`;
    if (nearest) {
      gTooltip.textContent = `${nearest.name}: ${nearest.tempC.toFixed(1)}°C • ${nearest.precipMm.toFixed(1)}mm • ${nearest.weatherLabel}`;
    } else {
      const [lat, lon] = globalXYToLatLon(mx, my);
      gTooltip.textContent = `Select (${lat.toFixed(2)}°, ${lon.toFixed(2)}°) for Nowcast`;
    }
  });

  gCanvas.addEventListener("mouseleave", () => {
    gTooltip.style.display = "none";
  });

  gCanvas.addEventListener("click", async (e) => {
    const rect = gCanvas.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * GLOBAL_W;
    const my = ((e.clientY - rect.top) / rect.height) * GLOBAL_H;

    let nearest = null;
    let bestD = 324;
    for (const h of state.globalHotspots) {
      const [hx, hy] = globalLatLonToXY(h.lat, h.lon);
      const d = (hx - mx) * (hx - mx) + (hy - my) * (hy - my);
      if (d < bestD) {
        bestD = d;
        nearest = h;
      }
    }

    document.querySelectorAll(".city-chip").forEach((c) => c.classList.remove("active"));
    state.sourceMode = "live";
    document.getElementById("dataSourceSelect").value = "live";
    document.getElementById("seedGroup").style.display = "none";

    if (nearest) {
      selectLocation(nearest.lat, nearest.lon, nearest.name);
    } else {
      const [lat, lon] = globalXYToLatLon(mx, my);
      let resolvedName = `${lat.toFixed(2)}°, ${lon.toFixed(2)}°`;
      try {
        const rev = await fetch(`/api/reverse?lat=${lat}&lon=${lon}`).then((r) => r.json());
        if (rev?.name) resolvedName = rev.name;
      } catch {}
      selectLocation(lat, lon, resolvedName);
    }
  });

  ["canvasObs", "canvasFc", "canvasTruth", "canvasRisk"].forEach(attachCanvasWardClick);

  // Start initial evaluation, backend checks, global map, and live weather fetch
  state.evalData = evaluateModels(24, 3);
  renderEvaluation();
  runNowcast(true);

  checkBackendHealth();
  setInterval(checkBackendHealth, 10000);
  fetchAlertLog();
  loadGlobalMap();

  try {
    await fetchLiveWeather(state.lat, state.lon, state.city);
  } catch {
    // Fallback to synthetic if live API fails
    state.sourceMode = "synthetic";
    runNowcast(true);
  }

  requestAnimationFrame(animateLoop);
}

init();
