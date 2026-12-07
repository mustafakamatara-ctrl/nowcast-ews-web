# Hyper-Local Severe Weather Nowcasting & Live Early Warning System

AI-Driven Hyper-Local Severe Weather Nowcasting and 64-Ward Early Warning Web Application with live Open-Meteo telemetry, RainViewer Doppler radar mosaics, ESRI HD satellite imagery, interactive global weather selection, and persistent alert logging.

- **Live Deployment (Cloudflare Workers):** https://nowcast-ews.sajid-nowcast.workers.dev/

## Key Features
- **Live Worldwide Telemetry & Multi-Parameter Warnings:** Streams live temperature, precipitation, humidity, wind speed/gusts, pressure, and CAPE from Open-Meteo with automated severity banners (Normal, Advisory, Watch, Severe Warning).
- **Worldwide City & Area Search:** Supports global geocoding (`/api/geocode` via Open-Meteo + Nominatim + `lat, lon` coordinates) and dynamic 64-ward (`64×64 km`) local area mapping (`/api/areas` via Overpass + city-centered geographic sectors).
- **Interactive Global Weather & Nowcasting Map:** Web Mercator global satellite map with RainViewer global overlay and pulsing hotspot beacons—click anywhere on Earth to load live weather and HD satellite views (`ESRI World Imagery`).
- **0–3 h HD Nowcasting & Verification:** Browser-based Persistence, 2D FFT Phase-Correlation Advection, and ConvLSTM emulation on `320×320` upsampled radar scopes, plus CSI / POD / FAR / MAE / RMSE verification metrics and CSV export.
- **Persistent Alert Log:** Dispatches ward bulletins to local JSON storage (`server.ps1`) or Cloudflare KV (`ALERTS_KV` in `worker.js`).

## Project Structure
- `index.html` — Dashboard UI shell
- `styles.css` — Dark meteorological UI styling
- `engine.js` — Nowcasting models, FFT optical flow, Z-R rain rate, dynamic 64-ward risk engine & verification suite
- `app.js` — Animated canvas radar scopes, global map, ESRI satellite HUD, RainViewer mosaic & API integration
- `server.ps1` — Zero-dependency Windows PowerShell local HTTP backend (`http://localhost:8765/`)
- `worker.js` — Cloudflare Worker backend + edge-cached KV static hosting & `/api/*` proxies

## Running Locally (Windows)
```powershell
powershell -ExecutionPolicy Bypass -File .\server.ps1 -Port 8765
```
Then open `http://localhost:8765/`.
