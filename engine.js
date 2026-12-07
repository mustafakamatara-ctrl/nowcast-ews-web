/* ============================================================================
 * Nowcast EWS — Browser + Live Weather Engine
 * Implements:
 *   - config.py parameters (64x64 grid, 10-min steps, 6 in -> 18 out, 64 wards)
 *   - Seamless synthetic storm generator (zero wrap seams)
 *   - Live weather-driven radar sequence builder (from Open-Meteo telemetry)
 *   - Persistence, 2D FFT Phase-Correlation Advection, and ConvLSTM emulation
 *   - Marshall-Palmer Z-R, ward risk scoring, confidence & alerts
 *   - Smooth bilinear upsampling for crystal-clear HD radar rendering
 * ============================================================================ */

export const CONFIG = {
  H: 64,
  W: 64,
  PX_KM: 1.0,
  STEP_MIN: 10,
  T_IN: 6,
  T_OUT: 18,
  DBZ_MAX: 65.0,
  THRESHOLDS: [20, 35, 45],
  WARD_PX: 8,
  NW: 8,
  LEVELS: ["No Threat", "Advisory", "Watch", "Severe Warning"],
  LEVEL_CUTS: [0.20, 0.45, 0.70],
};

// ---- Deterministic PRNG (Mulberry32 + Box-Muller) ----
export function createRNG(seed = 10) {
  let a = (seed >>> 0) || 1;
  function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function uniform(lo, hi) {
    return lo + (hi - lo) * rand();
  }
  function randint(lo, hi) {
    return Math.floor(uniform(lo, hi));
  }
  function normal(mean = 0, std = 1) {
    const u1 = Math.max(1e-12, rand());
    const u2 = rand();
    const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
    return mean + std * z0;
  }
  return { rand, uniform, randint, normal };
}

// ---- Gaussian smoothing (separable 1D kernel, reflect edges) ----
function gaussianFilter2D(grid, H, W, sigma) {
  if (sigma <= 0.1) return new Float32Array(grid);
  const radius = Math.ceil(sigma * 3);
  const kernel = new Float32Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const temp = new Float32Array(H * W);
  const out = new Float32Array(H * W);

  const clampReflect = (idx, max) => {
    while (idx < 0 || idx >= max) {
      if (idx < 0) idx = -idx - 1;
      if (idx >= max) idx = 2 * max - idx - 1;
    }
    return idx;
  };

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        acc += grid[y * W + clampReflect(x + k, W)] * kernel[k + radius];
      }
      temp[y * W + x] = acc;
    }
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        acc += temp[clampReflect(y + k, H) * W + x] * kernel[k + radius];
      }
      out[y * W + x] = acc;
    }
  }
  return out;
}

// ---- Smooth Bilinear Shift (reflect or zero, zero seam artifacts) ----
function shift2D(src, H, W, dy, dx, mode = "zero") {
  const out = new Float32Array(H * W);
  const reflect = (idx, max) => {
    while (idx < 0 || idx >= max) {
      if (idx < 0) idx = -idx - 1;
      if (idx >= max) idx = 2 * max - idx - 1;
    }
    return idx;
  };
  for (let y = 0; y < H; y++) {
    const sy = y - dy;
    for (let x = 0; x < W; x++) {
      const sx = x - dx;
      const y0 = Math.floor(sy);
      const x0 = Math.floor(sx);
      const fy = sy - y0;
      const fx = sx - x0;

      const sample = (yy, xx) => {
        if (mode === "reflect") {
          return src[reflect(yy, H) * W + reflect(xx, W)];
        }
        if (mode === "wrap") {
          return src[(((yy % H) + H) % H) * W + (((xx % W) + W) % W)];
        }
        if (yy < 0 || yy >= H || xx < 0 || xx >= W) return 0;
        return src[yy * W + xx];
      };

      const v00 = sample(y0, x0);
      const v01 = sample(y0, x0 + 1);
      const v10 = sample(y0 + 1, x0);
      const v11 = sample(y0 + 1, x0 + 1);

      out[y * W + x] =
        v00 * (1 - fy) * (1 - fx) +
        v01 * (1 - fy) * fx +
        v10 * fy * (1 - fx) +
        v11 * fy * fx;
    }
  }
  return out;
}

// ---- Seamless Stratiform Field (periodic harmonics -> zero seams when drifting) ----
function makeSeamlessStratiform(rng, H, W, scale = 12, floorOffset = 4) {
  const waves = [];
  for (let i = 0; i < 6; i++) {
    const kx = rng.randint(1, 4) * (rng.rand() < 0.5 ? 1 : -1);
    const ky = rng.randint(1, 4) * (rng.rand() < 0.5 ? 1 : -1);
    waves.push({
      kx: (2 * Math.PI * kx) / W,
      ky: (2 * Math.PI * ky) / H,
      phase: rng.uniform(0, Math.PI * 2),
      amp: rng.uniform(0.3, 1.0) / (1 + 0.35 * i),
    });
  }
  const field = new Float32Array(H * W);
  return function sampleAtShift(dx, dy) {
    for (let y = 0; y < H; y++) {
      const sy = y - dy;
      for (let x = 0; x < W; x++) {
        const sx = x - dx;
        let val = 0;
        for (const w of waves) {
          val += w.amp * Math.sin(w.kx * sx + w.ky * sy + w.phase);
        }
        field[y * W + x] = Math.min(26, Math.max(0, val * scale + floorOffset));
      }
    }
    return new Float32Array(field);
  };
}

// ---- Synthetic Storm Sequence Generator ----
export function makeSequence(rng, T = CONFIG.T_IN + CONFIG.T_OUT) {
  const { H, W, DBZ_MAX } = CONFIG;
  const wind = [rng.uniform(-1.7, 1.7), rng.uniform(-1.7, 1.7)];
  const nCells = rng.randint(2, 6);
  const stratiform = makeSeamlessStratiform(rng, H, W, 7.5, 5.5);

  const cells = [];
  for (let i = 0; i < nCells; i++) {
    cells.push({
      x: rng.uniform(10, W - 10),
      y: rng.uniform(10, H - 10),
      vx: wind[0] + rng.normal(0, 0.22),
      vy: wind[1] + rng.normal(0, 0.22),
      p0: rng.uniform(28, 52),
      g: rng.uniform(-0.7, 1.4),
      s0: rng.uniform(3.2, 6.5),
    });
  }

  const frames = [];
  for (let t = 0; t < T; t++) {
    const f = stratiform(wind[0] * t, wind[1] * t);
    for (const c of cells) {
      const cx = c.x + c.vx * t;
      const cy = c.y + c.vy * t;
      const peak = Math.min(62, Math.max(0, c.p0 + c.g * t));
      const sig = c.s0 * (1 + 0.012 * t);
      const denom = 2 * sig * sig;
      for (let y = 0; y < H; y++) {
        const dy2 = (y - cy) * (y - cy);
        for (let x = 0; x < W; x++) {
          const val = peak * Math.exp(-(dy2 + (x - cx) * (x - cx)) / denom);
          const idx = y * W + x;
          if (val > f[idx]) f[idx] = val;
        }
      }
    }
    for (let i = 0; i < f.length; i++) {
      f[i] = Math.min(DBZ_MAX, Math.max(0, f[i]));
    }
    frames.push(f);
  }

  const env = {
    cape: rng.uniform(450, 3500),
    shear: rng.uniform(6, 30),
    humidity: rng.uniform(55, 95),
  };

  return {
    X: frames.slice(0, CONFIG.T_IN),
    Y: frames.slice(CONFIG.T_IN),
    env,
    trueWind: wind,
    cells,
  };
}

export function makeDataset(n, seed = 0) {
  const rng = createRNG(seed);
  const samples = [];
  for (let i = 0; i < n; i++) {
    samples.push(makeSequence(rng));
  }
  return samples;
}

// ---- Live Weather -> Radar & Nowcast Sequence ----
export function rainRateToDbz(rainMmHr) {
  if (rainMmHr <= 0.02) return 0;
  const Z = 200.0 * Math.pow(rainMmHr, 1.6);
  return Math.min(CONFIG.DBZ_MAX, Math.max(0, 10.0 * Math.log10(Z)));
}

export function makeLiveSequence(liveWeather, stressTest = false) {
  const { H, W, T_IN, T_OUT, DBZ_MAX } = CONFIG;
  const T = T_IN + T_OUT;
  const cur = liveWeather.current;
  const hourly = liveWeather.hourly || [];

  // Wind direction is meteorological ("from"), so storm moves towards deg + 180
  const moveRad = (((cur.windDirDeg || 0) + 180) * Math.PI) / 180;
  // 10 min = 600 s; windSpeedKmh -> km per 10 min = speed / 6; clamp to grid scale
  const kmPerFrame = Math.min(2.2, Math.max(0.25, (cur.windSpeedKmh || 8) / 12.0));
  const vx = Math.sin(moveRad) * kmPerFrame;
  const vy = -Math.cos(moveRad) * kmPerFrame;

  // Hash city coordinates into deterministic seed so radar pattern is stable per report
  const seed = Math.abs(
    Math.round((liveWeather.latitude || 16.83) * 100 + (liveWeather.longitude || 75.71) * 100) +
      (stressTest ? 777 : 0)
  );
  const rng = createRNG(seed || 1683);

  const curPrecip = stressTest ? Math.max(18.5, cur.precipitationMm * 4 + 14) : cur.precipitationMm;
  const curCloud = stressTest ? Math.max(85, cur.cloudCover) : cur.cloudCover;
  const curCape = stressTest ? Math.max(2450, cur.cape || 2450) : cur.cape || 350;
  const baseDbzFromRain = rainRateToDbz(curPrecip);

  // Determine stratiform cloud/light echo level
  const cloudFloor = curPrecip > 0.05 ? 12 : curCloud > 40 ? (curCloud / 100) * 11 : 1.5;
  const stratiform = makeSeamlessStratiform(rng, H, W, curPrecip > 0 ? 7.5 : 3.5, cloudFloor);

  // Build cells driven by live rain / thunderstorm / hourly precip forecast
  const cells = [];
  const maxHourlyPrecip = hourly.reduce((m, h) => Math.max(m, h.precipMm || 0), curPrecip);
  const hasActiveWeather = stressTest || curPrecip > 0.08 || maxHourlyPrecip > 0.15 || cur.weatherCode >= 51;

  if (hasActiveWeather) {
    const nCells = stressTest ? 4 : Math.min(5, Math.max(2, Math.round(2 + maxHourlyPrecip / 3)));
    const targetPeak = Math.max(baseDbzFromRain, rainRateToDbz(maxHourlyPrecip), stressTest ? 52 : 34);
    for (let i = 0; i < nCells; i++) {
      const futureTrend =
        hourly.length >= 3 && (hourly[2].precipMm || 0) > curPrecip ? 0.65 : stressTest ? 0.55 : -0.15;
      cells.push({
        x: rng.uniform(14, W - 14) - vx * 3,
        y: rng.uniform(14, H - 14) - vy * 3,
        vx: vx + rng.normal(0, 0.14),
        vy: vy + rng.normal(0, 0.14),
        p0: Math.min(56, Math.max(24, targetPeak + rng.uniform(-6, 5))),
        g: futureTrend + rng.uniform(-0.25, 0.35),
        s0: rng.uniform(3.8, 7.2),
      });
    }
  } else if (curCloud >= 25) {
    // Non-precipitating fair-weather clouds (weak <18 dBZ echoes)
    for (let i = 0; i < 2; i++) {
      cells.push({
        x: rng.uniform(14, W - 14),
        y: rng.uniform(14, H - 14),
        vx,
        vy,
        p0: rng.uniform(10, 17),
        g: rng.uniform(-0.1, 0.1),
        s0: rng.uniform(5.0, 8.0),
      });
    }
  }

  const frames = [];
  for (let t = 0; t < T; t++) {
    const f = stratiform(vx * t, vy * t);
    for (const c of cells) {
      const cx = c.x + c.vx * t;
      const cy = c.y + c.vy * t;
      const peak = Math.min(62, Math.max(0, c.p0 + c.g * t));
      const sig = c.s0 * (1 + 0.01 * t);
      const denom = 2 * sig * sig;
      for (let y = 0; y < H; y++) {
        const dy2 = (y - cy) * (y - cy);
        for (let x = 0; x < W; x++) {
          const val = peak * Math.exp(-(dy2 + (x - cx) * (x - cx)) / denom);
          const idx = y * W + x;
          if (val > f[idx]) f[idx] = val;
        }
      }
    }
    for (let i = 0; i < f.length; i++) {
      f[i] = Math.min(DBZ_MAX, Math.max(0, f[i]));
    }
    frames.push(f);
  }

  return {
    X: frames.slice(0, T_IN),
    Y: frames.slice(T_IN),
    env: {
      cape: curCape,
      shear: Math.max(4, Math.min(35, (cur.windGustsKmh || cur.windSpeedKmh * 1.4) * 0.45)),
      humidity: cur.humidity,
    },
    trueWind: [vx, vy],
    cells,
  };
}

// ---- Smooth Bilinear Upsampler (64x64 -> 320x320 clear HD image) ----
export function upsampleBilinear(src, srcSize, dstSize) {
  const out = new Float32Array(dstSize * dstSize);
  const scale = (srcSize - 1) / (dstSize - 1);
  for (let y = 0; y < dstSize; y++) {
    const sy = y * scale;
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcSize - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < dstSize; x++) {
      const sx = x * scale;
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcSize - 1, x0 + 1);
      const fx = sx - x0;
      const v00 = src[y0 * srcSize + x0];
      const v01 = src[y0 * srcSize + x1];
      const v10 = src[y1 * srcSize + x0];
      const v11 = src[y1 * srcSize + x1];
      out[y * dstSize + x] =
        v00 * (1 - fy) * (1 - fx) +
        v01 * (1 - fy) * fx +
        v10 * fy * (1 - fx) +
        v11 * fy * fx;
    }
  }
  return out;
}

// ---- 1D & 2D Radix-2 FFT for Phase-Correlation Optical Flow ----
function fft1d(re, im, invert = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((2 * Math.PI) / len) * (invert ? -1 : 1);
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + len / 2] * wRe - im[i + j + len / 2] * wIm;
        const vIm = re[i + j + len / 2] * wIm + im[i + j + len / 2] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + len / 2] = uRe - vRe;
        im[i + j + len / 2] = uIm - vIm;
        const nextRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextRe;
      }
    }
  }
  if (invert) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function fft2d(realGrid, H, W, invert = false, imagGrid = null) {
  const re = new Float64Array(realGrid);
  const im = imagGrid ? new Float64Array(imagGrid) : new Float64Array(H * W);
  const rowRe = new Float64Array(W);
  const rowIm = new Float64Array(W);
  for (let y = 0; y < H; y++) {
    const off = y * W;
    for (let x = 0; x < W; x++) {
      rowRe[x] = re[off + x];
      rowIm[x] = im[off + x];
    }
    fft1d(rowRe, rowIm, invert);
    for (let x = 0; x < W; x++) {
      re[off + x] = rowRe[x];
      im[off + x] = rowIm[x];
    }
  }
  const colRe = new Float64Array(H);
  const colIm = new Float64Array(H);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      colRe[y] = re[y * W + x];
      colIm[y] = im[y * W + x];
    }
    fft1d(colRe, colIm, invert);
    for (let y = 0; y < H; y++) {
      re[y * W + x] = colRe[y];
      im[y * W + x] = colIm[y];
    }
  }
  return { re, im };
}

function phaseCorrelate(f1, f2, H = CONFIG.H, W = CONFIG.W) {
  const F1 = fft2d(f1, H, W, false);
  const F2 = fft2d(f2, H, W, false);
  const crossRe = new Float64Array(H * W);
  const crossIm = new Float64Array(H * W);
  for (let i = 0; i < H * W; i++) {
    const r = F2.re[i] * F1.re[i] + F2.im[i] * F1.im[i];
    const m = F2.im[i] * F1.re[i] - F2.re[i] * F1.im[i];
    const mag = Math.hypot(r, m) + 1e-9;
    crossRe[i] = r / mag;
    crossIm[i] = m / mag;
  }
  const corr = fft2d(crossRe, H, W, true, crossIm);
  let bestVal = -Infinity;
  let bestY = 0;
  let bestX = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = corr.re[y * W + x];
      if (v > bestVal) {
        bestVal = v;
        bestY = y;
        bestX = x;
      }
    }
  }
  let dx = bestX > W / 2 ? bestX - W : bestX;
  let dy = bestY > H / 2 ? bestY - H : bestY;
  dx = Math.max(-4, Math.min(4, dx));
  dy = Math.max(-4, Math.min(4, dy));
  return [dx, dy];
}

export function estimateMotion(X) {
  let sumX = 0;
  let sumY = 0;
  const pairs = Math.max(1, X.length - 1);
  for (let t = 0; t < X.length - 1; t++) {
    const [dx, dy] = phaseCorrelate(X[t], X[t + 1]);
    sumX += dx;
    sumY += dy;
  }
  return [sumX / pairs, sumY / pairs];
}

// ---- Nowcasting Models ----
export function predictPersistence(X) {
  const last = X[X.length - 1];
  const out = [];
  for (let k = 0; k < CONFIG.T_OUT; k++) {
    out.push(new Float32Array(last));
  }
  return out;
}

export function predictAdvection(X) {
  const [vx, vy] = estimateMotion(X);
  const last = X[X.length - 1];
  const out = [];
  for (let k = 1; k <= CONFIG.T_OUT; k++) {
    const shifted = shift2D(last, CONFIG.H, CONFIG.W, vy * k, vx * k, "reflect");
    const sigma = 0.25 + 0.03 * k;
    out.push(gaussianFilter2D(shifted, CONFIG.H, CONFIG.W, sigma));
  }
  return out;
}

export function predictConvLSTM(X) {
  const [vx, vy] = estimateMotion(X);
  const { H, W, DBZ_MAX, T_OUT } = CONFIG;
  const last = X[X.length - 1];
  const prev = X[Math.max(0, X.length - 3)];
  const prevAdvected = shift2D(prev, H, W, vy * 2, vx * 2, "reflect");

  const trend = new Float32Array(H * W);
  for (let i = 0; i < H * W; i++) {
    const dt = (last[i] - prevAdvected[i]) / 2.0;
    trend[i] = Math.max(-1.0, Math.min(1.25, dt));
  }
  const smoothTrend = gaussianFilter2D(trend, H, W, 2.2);

  const out = [];
  for (let k = 1; k <= T_OUT; k++) {
    const advBase = shift2D(last, H, W, vy * k, vx * k, "reflect");
    const advTrend = shift2D(smoothTrend, H, W, vy * k, vx * k, "reflect");
    const decay = Math.exp(-0.045 * k);
    const frame = new Float32Array(H * W);
    for (let i = 0; i < H * W; i++) {
      const val = advBase[i] + advTrend[i] * k * 0.55 * decay;
      frame[i] = Math.min(DBZ_MAX, Math.max(0, val));
    }
    out.push(gaussianFilter2D(frame, H, W, 0.35 + 0.035 * k));
  }
  return out;
}

export const MODELS = {
  advection: { id: "advection", label: "Advection (Optical-Flow)", fn: predictAdvection },
  convlstm: { id: "convlstm", label: "ConvLSTM (Browser Emulation)", fn: predictConvLSTM },
  persistence: { id: "persistence", label: "Persistence Baseline", fn: predictPersistence },
};

// ---- Severe Weather Detection, Ward Risk, Confidence & Alerts ----
export function dbzToRainRate(dbz) {
  if (dbz <= 5) return 0;
  const Z = Math.pow(10, dbz / 10);
  return Math.pow(Z / 200.0, 1.0 / 1.6);
}

const VIJAYAPUR_WARDS = [
  "North Ridge", "Station Rd", "Gandhi Chowk", "Navbag", "Adarsh Nagar", "Solapur Rd", "Banjara Cross", "KHB Colony",
  "APMC Yard", "Golgumbaz", "Bara Kaman", "Ibrahimpur", "Sainik School", "BLDEA Campus", "Torvi", "Jorapur Peth",
  "Sindi Gate", "Bagalkot Rd", "Ashram Rd", "Vidya Nagar", "Jal Nagar", "Kanakadas", "Shastri Nagar", "Tikota Rd",
  "Indi Rd", "Vajra Hanuman", "Chandpur", "Rambhapur", "Bhutnal", "Kumatgi", "Dargah Ward", "Gachinamath",
  "Shivaji Circle", "Meenakshi", "Basaveshwar", "Sangameshwar", "Vivekananda", "Kanakagiri", "Ainapur", "Aliabad",
  "Uppali Burj", "Taj Bawadi", "Mubarak", "Zanda Katta", "Ring Road W", "Ring Road E", "Itangihal", "Honnutagi",
  "Mahalbagayat", "Godbole Mala", "Hittinahalli", "Kaggod", "Mamdapur", "Babaleshwar", "Mulwad", "Kolhar Rd",
  "South Bypass", "Industrial Est", "Canal Zone", "Lake Basin", "Agri Park", "Airport Rd", "Almel Rd", "Outer South",
];

const SECTOR_ROWS = ["Far North", "North", "Mid-North", "Central N", "Central S", "Mid-South", "South", "Far South"];
const SECTOR_COLS = ["Far West", "West", "Mid-West", "Inner W", "Inner E", "Mid-East", "East", "Far East"];

function buildSectorLabel(shortCity, r, c) {
  if ((r === 3 || r === 4) && (c === 3 || c === 4)) {
    const q = r === 3 ? (c === 3 ? "Central NW" : "Central NE") : (c === 3 ? "Central SW" : "Central SE");
    return `${shortCity} ${q}`;
  }
  const ns = r < 2 ? "N" : r < 4 ? "Central-N" : r < 6 ? "Central-S" : "S";
  const ew = c < 2 ? "W" : c < 4 ? "Inner-W" : c < 6 ? "Inner-E" : "E";
  return `${shortCity} ${ns} ${ew}`;
}

export function makeLocationContext(city = "Vijayapur", lat = 16.8302, lon = 75.71, realAreas = []) {
  const isVijayapur = Math.hypot(lat - 16.8302, lon - 75.71) < 0.25 && city.toLowerCase().includes("vijayapur");
  const locSeed = Math.abs(Math.round((lat * 137 + lon * 263) * 100)) % 9973 + 42;
  const rng = createRNG(isVijayapur ? 142 : locSeed);

  // 64x64 km domain centered on (lat, lon)
  const dLatTotal = 64.0 / 111.32;
  const dLonTotal = 64.0 / (111.32 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  const latTop = lat + dLatTotal / 2;
  const lonLeft = lon - dLonTotal / 2;
  const dLatCell = dLatTotal / CONFIG.NW;
  const dLonCell = dLonTotal / CONFIG.NW;

  // Map real nearby localities into their exact (row, col) grid cell
  const cellNames = Array.from({ length: CONFIG.NW }, () => Array(CONFIG.NW).fill(null));
  const usedNames = new Set();
  const shortCity = String(city || "Local").split(",")[0].trim().slice(0, 18) || "Local";

  if (isVijayapur && (!realAreas || !realAreas.length)) {
    for (let r = 0; r < CONFIG.NW; r++) {
      for (let c = 0; c < CONFIG.NW; c++) {
        cellNames[r][c] = VIJAYAPUR_WARDS[r * CONFIG.NW + c];
      }
    }
  } else if (Array.isArray(realAreas) && realAreas.length) {
    for (const area of realAreas) {
      if (!area?.name || usedNames.has(area.name)) continue;
      const rr = Math.floor((latTop - Number(area.lat)) / dLatCell);
      const cc = Math.floor((Number(area.lon) - lonLeft) / dLonCell);
      if (rr >= 0 && rr < CONFIG.NW && cc >= 0 && cc < CONFIG.NW && !cellNames[rr][cc]) {
        cellNames[rr][cc] = area.name;
        usedNames.add(area.name);
      }
    }
  }

  const vuln = [];
  for (let r = 0; r < CONFIG.NW; r++) {
    const row = [];
    for (let c = 0; c < CONFIG.NW; c++) {
      const distCenter = Math.hypot(r - 3.5, c - 3.5) / 5.0;
      const baseV = Math.max(0.15, Math.min(0.95, 0.72 - 0.35 * distCenter + rng.uniform(-0.12, 0.12)));
      const cellLat = latTop - (r + 0.5) * dLatCell;
      const cellLon = lonLeft + (c + 0.5) * dLonCell;
      const name = cellNames[r][c] || buildSectorLabel(shortCity, r, c);
      row.push({
        vulnerability: baseV,
        name,
        cellLat,
        cellLon,
        sector: `${SECTOR_ROWS[r]} • ${SECTOR_COLS[c]}`,
        populationK: Math.round(12 + baseV * 28),
        elevationM: Math.round(Math.max(5, 320 - baseV * 40 + rng.uniform(-15, 15))),
      });
    }
    vuln.push(row);
  }
  return {
    city,
    lat,
    lon,
    vulnerability: vuln,
    dataSources: { radar: 1.0, awsSurface: 0.96, satellite: 0.94 },
  };
}

export function makeContext(seed = 42) {
  if (seed === 42) return makeLocationContext("Vijayapur", 16.8302, 75.71, []);
  return makeLocationContext(`Zone #${seed}`, 16.8302 + seed * 0.01, 75.71 + seed * 0.01, []);
}

export function classifyLevel(risk) {
  const [c0, c1, c2] = CONFIG.LEVEL_CUTS;
  if (risk >= c2) return "Severe Warning";
  if (risk >= c1) return "Watch";
  if (risk >= c0) return "Advisory";
  return "No Threat";
}

export function computeRiskMap(fc, env, ctx, motion, csiByLead = null, horizonFrames = 6) {
  const { NW, WARD_PX, W, STEP_MIN } = CONFIG;
  const grid = [];
  const riskMatrix = [];
  const speedPx = Math.hypot(motion[0], motion[1]);
  const dataAvail =
    (ctx.dataSources.radar + ctx.dataSources.awsSurface + ctx.dataSources.satellite) / 3.0;

  for (let r = 0; r < NW; r++) {
    const row = [];
    const rRow = [];
    for (let c = 0; c < NW; c++) {
      let peakDbz = 0;
      let peakLeadIdx = 0;
      let severeFrames = 0;

      for (let k = 0; k < Math.min(horizonFrames, fc.length); k++) {
        let frameMax = 0;
        let frameSum = 0;
        let count = 0;
        for (let py = r * WARD_PX; py < (r + 1) * WARD_PX; py++) {
          for (let px = c * WARD_PX; px < (c + 1) * WARD_PX; px++) {
            const v = fc[k][py * W + px];
            if (v > frameMax) frameMax = v;
            frameSum += v;
            count++;
          }
        }
        const frameMean = frameSum / count;
        const blended = 0.65 * frameMax + 0.35 * frameMean;
        if (blended > peakDbz) {
          peakDbz = blended;
          peakLeadIdx = k;
        }
        if (frameMax >= 35) severeFrames++;
      }

      const rainMmHr = dbzToRainRate(peakDbz);
      const rainNorm = Math.min(1.0, rainMmHr / 30.0);
      const reflNorm = Math.min(1.0, Math.max(0, (peakDbz - 15) / 45.0));
      const lightningNorm =
        peakDbz >= 32
          ? Math.min(1.0, ((peakDbz - 32) / 25.0) * 0.7 + (env.cape / 3000) * 0.3)
          : 0.0;
      const capeNorm = Math.min(1.0, env.cape / 3000.0);
      const vuln = ctx.vulnerability[r][c].vulnerability;

      const risk = Math.min(
        1.0,
        0.35 * rainNorm +
          0.25 * reflNorm +
          0.20 * lightningNorm +
          0.10 * capeNorm +
          0.10 * vuln
      );

      const leadMin = (peakLeadIdx + 1) * STEP_MIN;
      const skillAtLead =
        csiByLead && csiByLead[peakLeadIdx] != null && !Number.isNaN(csiByLead[peakLeadIdx])
          ? Math.max(0.35, Math.min(0.95, 0.45 + 0.55 * csiByLead[peakLeadIdx]))
          : Math.max(0.38, 0.92 - 0.032 * peakLeadIdx);
      const confidence = Math.min(0.98, skillAtLead * dataAvail);

      const flags = {
        heavyRain: rainMmHr >= 7.5,
        flashFlood: rainMmHr >= 20 || (severeFrames >= 3 && vuln >= 0.55),
        lightning: peakDbz >= 38 && env.cape >= 1000,
        gusts: peakDbz >= 42 && (env.shear >= 12 || speedPx >= 1.1),
        hail: peakDbz >= 49 && env.cape >= 1800,
      };

      const level = classifyLevel(risk);
      const wardNum = r * NW + c + 1;
      const meta = ctx.vulnerability[r][c];

      row.push({
        ward: wardNum,
        row: r,
        col: c,
        name: meta.name,
        cellLat: meta.cellLat,
        cellLon: meta.cellLon,
        populationK: meta.populationK,
        elevationM: meta.elevationM,
        vulnerability: vuln,
        peakDbz,
        rainMmHr,
        leadMin,
        risk,
        confidence,
        level,
        flags,
        components: {
          rain: 0.35 * rainNorm,
          reflectivity: 0.25 * reflNorm,
          lightning: 0.20 * lightningNorm,
          cape: 0.10 * capeNorm,
          vulnerability: 0.10 * vuln,
        },
      });
      rRow.push(risk);
    }
    grid.push(row);
    riskMatrix.push(rRow);
  }
  return { grid, riskMatrix };
}

export function formatAlert(alert, cityLabel = "Vijayapur") {
  const activeFlags = Object.entries(alert.flags)
    .filter(([, v]) => v)
    .map(([k]) =>
      ({
        heavyRain: "Heavy Rain",
        flashFlood: "Flash Flood",
        lightning: "Cloud-to-Ground Lightning",
        gusts: "Damaging Gusts",
        hail: "Hail Potential",
      }[k])
    );

  const action = {
    "No Threat": "Routine monitoring. No hazardous weather expected in this ward.",
    Advisory: "Stay weather-aware. Clear local storm drains and monitor updates.",
    Watch: "Prepare for convective rain & gusty winds. Secure loose outdoor items.",
    "Severe Warning":
      "IMMEDIATE ACTION: Seek sturdy indoor shelter, avoid low-lying flood zones and open areas.",
  }[alert.level];

  return (
    `[${alert.level.toUpperCase()}] ${cityLabel} — Ward ${alert.ward} (${alert.name})\n` +
    `Risk Score: ${(alert.risk * 100).toFixed(0)}% | Confidence: ${(alert.confidence * 100).toFixed(0)}% | Peak ETA: +${alert.leadMin} min\n` +
    `Peak Echo: ${alert.peakDbz.toFixed(1)} dBZ | Est. Rain Rate: ${alert.rainMmHr.toFixed(1)} mm/hr\n` +
    `Hazards: ${activeFlags.length ? activeFlags.join(", ") : "None"}\n` +
    `Action: ${action}`
  );
}

// ---- Multi-Parameter Live & Nowcast Early Warning Detector ----
export function evaluateLiveWarnings(liveWeather, riskData, stressTest = false, cityLabel = "Vijayapur") {
  const triggers = [];
  const flatWards = riskData?.grid ? riskData.grid.flat() : [];
  const severeWards = flatWards.filter((w) => w.level === "Severe Warning");
  const watchWards = flatWards.filter((w) => w.level === "Watch");
  const advisoryWards = flatWards.filter((w) => w.level === "Advisory");
  const maxWardRain = flatWards.reduce((m, w) => Math.max(m, w.rainMmHr), 0);
  const maxWardDbz = flatWards.reduce((m, w) => Math.max(m, w.peakDbz), 0);

  const cur = liveWeather?.current;
  const hourly = liveWeather?.hourly || [];
  const hourlyMaxRain = hourly.reduce((m, h) => Math.max(m, h.precipMm || 0), 0);
  const hourlyMaxCape = hourly.reduce((m, h) => Math.max(m, h.cape || 0), cur?.cape || 0);

  if (cur) {
    if (cur.precipitationMm >= 7.5 || hourlyMaxRain >= 10) {
      triggers.push(`Heavy Rain (${Math.max(cur.precipitationMm, hourlyMaxRain).toFixed(1)} mm/h)`);
    } else if (cur.precipitationMm >= 2.0 || hourlyMaxRain >= 3.0) {
      triggers.push(`Moderate Rain (${Math.max(cur.precipitationMm, hourlyMaxRain).toFixed(1)} mm/h)`);
    }
    if (cur.windGustsKmh >= 45 || cur.windSpeedKmh >= 35) {
      triggers.push(`High Wind Gusts (${cur.windGustsKmh.toFixed(0)} km/h)`);
    }
    if (hourlyMaxCape >= 1500) {
      triggers.push(`High Instability CAPE (${Math.round(hourlyMaxCape)} J/kg)`);
    }
    if (cur.weatherCode >= 95) {
      triggers.push(`Active Thunderstorm (${cur.weatherLabel})`);
    }
    if (cur.humidity >= 88 && cur.precipitationMm >= 2.0) {
      triggers.push(`Flood Moisture Risk (RH ${cur.humidity.toFixed(0)}%)`);
    }
  }

  if (maxWardRain >= 15 || maxWardDbz >= 45) {
    triggers.push(`Nowcast Peak ${maxWardDbz.toFixed(1)} dBZ (${maxWardRain.toFixed(1)} mm/h)`);
  }

  let severity = "clear";
  if (severeWards.length > 0 || (cur && (cur.precipitationMm >= 15 || cur.windGustsKmh >= 60 || cur.weatherCode >= 95))) {
    severity = "severe";
  } else if (watchWards.length > 0 || (cur && (cur.precipitationMm >= 7.5 || hourlyMaxRain >= 10 || cur.windGustsKmh >= 45 || hourlyMaxCape >= 1800))) {
    severity = "watch";
  } else if (advisoryWards.length > 0 || triggers.length > 0) {
    severity = "advisory";
  }

  const label = {
    severe: "SEVERE WEATHER WARNING",
    watch: "WEATHER WATCH ALERT",
    advisory: "WEATHER ADVISORY",
    clear: "NORMAL CONDITIONS — NO ACTIVE WARNING",
  }[severity];

  const headline =
    severity === "clear"
      ? `${cityLabel}: Atmospheric parameters within safe limits (Rain ${(cur?.precipitationMm ?? 0).toFixed(1)} mm/h, Gusts ${(cur?.windGustsKmh ?? 0).toFixed(0)} km/h).`
      : `${cityLabel}: ${severeWards.length} Severe / ${watchWards.length} Watch / ${advisoryWards.length} Advisory wards${stressTest ? " [Stress Test]" : ""}`;

  return { severity, label, headline, triggers };
}

// ---- Verification Metrics ----
export function evaluateModels(nTest = 24, seed = 3) {
  const samples = makeDataset(nTest, seed);
  const modelList = [
    { name: "Persistence", fn: predictPersistence },
    { name: "Advection (optical-flow)", fn: predictAdvection },
    { name: "ConvLSTM", fn: predictConvLSTM },
  ];

  const rows = [];
  const curves = {};

  for (const model of modelList) {
    const preds = samples.map((s) => model.fn(s.X));
    for (const thr of CONFIG.THRESHOLDS) {
      for (let k = 0; k < CONFIG.T_OUT; k++) {
        let h = 0, fa = 0, m = 0;
        let absErr = 0, sqErr = 0, totalPx = 0;
        for (let i = 0; i < samples.length; i++) {
          const p = preds[i][k];
          const o = samples[i].Y[k];
          for (let idx = 0; idx < p.length; idx++) {
            const pb = p[idx] >= thr;
            const ob = o[idx] >= thr;
            if (pb && ob) h++;
            else if (pb && !ob) fa++;
            else if (!pb && ob) m++;
            const diff = p[idx] - o[idx];
            absErr += Math.abs(diff);
            sqErr += diff * diff;
            totalPx++;
          }
        }
        const pod = h + m ? h / (h + m) : NaN;
        const far = h + fa ? fa / (h + fa) : NaN;
        const csi = h + fa + m ? h / (h + fa + m) : NaN;
        const mae = absErr / totalPx;
        const rmse = Math.sqrt(sqErr / totalPx);
        const leadMin = (k + 1) * CONFIG.STEP_MIN;

        rows.push({ model: model.name, thr, leadMin, pod, far, csi, mae, rmse });
        if (thr === 35) {
          if (!curves[model.name]) curves[model.name] = [];
          curves[model.name].push(csi);
        }
      }
    }
  }

  return { rows, curves, nTest, seed };
}
