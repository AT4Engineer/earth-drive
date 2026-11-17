# Earth Drive

Free-roam driving and exploration on the real Earth at 1:1 scale.

**Milestone 1** starts you about 300 m above Dobyns-Bennett High School in Kingsport, Tennessee (~36.5484° N, 82.5618° W) and lets you fly around town.

The app runs with **no API keys**. If `VITE_GOOGLE_MAPS_API_KEY` is present, it automatically streams [Google Photorealistic 3D Tiles](https://developers.google.com/maps/documentation/tile/3d-tiles) instead. There is no Cesium ion dependency and no ion token.

## Prerequisites

- Node.js 20+
- Optional: a Google Maps Platform API key with the **Map Tiles API** enabled, for the photorealistic path

## Setup

```bash
npm install
npm run dev
```

Open the printed local URL (Vite defaults to http://localhost:5173/). You should see a “Free map mode (OSM)” badge and be able to fly immediately.

### Optional Google 3D Tiles

```bash
export GOOGLE_MAPS_API_KEY="your-key"
./scripts/write-env.sh
npm run dev
```

`scripts/write-env.sh` copies `$GOOGLE_MAPS_API_KEY` into a gitignored `.env.local` as `VITE_GOOGLE_MAPS_API_KEY`. The key is never hardcoded or committed. Restart the dev server after writing `.env.local`. If the key is missing or the tileset fails to load, the app stays in free map mode.

### Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Vite dev server (add `-- --host` to listen on all interfaces) |
| `npm run build` | Production build to `dist/` |
| `npm run preview` | Serve the production build |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run write-env` | Same as `./scripts/write-env.sh` |
| `npm run screenshots` | Headless Playwright captures to `screenshots/` |

## Controls

- **WASD** — move (forward / left / back / right)
- **Q / E** — down / up
- **Mouse drag** — look
- **Shift** — speed boost (5×)
- **Scroll** — change cruise speed
- **M** — toggle OSM streets and Esri World Imagery (free map mode only)

The HUD (top left) shows latitude, longitude, altitude in meters (height above the WGS84 ellipsoid), current speed, cruise speed, and the local Kingsport clock (`America/New_York`). Lighting follows the real current time of day.

Cesium’s credit display is left visible so required attribution can appear (`showCreditsOnScreen` is also set on the Google tileset).

## Free map mode (no keys)

Used automatically when no Google key is set:

| Layer | Source |
| --- | --- |
| Streets | OpenStreetMap raster tiles (`tile.openstreetmap.org`) with on-screen credit **© OpenStreetMap contributors** |
| Satellite | Esri World Imagery (`services.arcgisonline.com`, no key) with credit **Sources: Esri, Maxar, Earthstar Geographics, and the GIS User Community**. Toggle with **M**. |
| Terrain | [AWS Open Data Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) in Terrarium PNG encoding (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`), zoom 0–15. If those tiles cannot be fetched, the app falls back to a smooth ellipsoid and the badge notes that. |
| Buildings | Optional extrusion of OSM building footprints from the Overpass API for a small bbox around the start pose (one fetch per session). Skipped quietly if Overpass is down or rate-limits. |

`globe.show` is **true** in free map mode. `Ion.defaultAccessToken` is cleared and the Viewer is created with no ion imagery or terrain, so the client should not call `api.cesium.com`.

Please respect the [OSM tile usage policy](https://operations.osmfoundation.org/policies/tiles/) (light, browser-side use with visible credit). Do not bulk-download Esri tiles; they are requested only as you fly, with attribution shown.

### AWS Terrain Tiles attribution

On-screen credit is shortened to “Terrain: AWS Terrain Tiles (USGS and other open-data contributors)”. The dataset is a composite; the project asks that the following sources be acknowledged: ArcticDEM (NSF / DigitalGlobe); Geoscience Australia; open data of Austria (DGM); Open Government Licence — Canada; Copernicus EU-DEM; NOAA ETOPO1; INEGI (Mexico); Land Information New Zealand; Kartverket (Norway); UK Environment Agency; and United States 3DEP / GMTED2010 / SRTM courtesy of the U.S. Geological Survey. See the [AWS Open Data registry page](https://registry.opendata.aws/terrain-tiles/).

## Google 3D Tiles quota

When the Google path is active, Photorealistic 3D Tiles are billed by the Map Tiles API. **A root tileset request (`root.json`) starts a session** and is what counts against quota. Subsequent tile requests in that session are covered by it; a session lasts at least about three hours. Google offers a **free monthly usage tier** — check current [Map Tiles API pricing](https://developers.google.com/maps/documentation/tile/usage-and-billing) and restrict the key by HTTP referrer for any deployed origin.

## Stack

- TypeScript, Vite, CesiumJS (`cesium` on npm)
- Cesium static assets (Workers, Assets, Widgets, ThirdParty) are copied with `vite-plugin-static-copy`, following the [official Cesium Vite example](https://github.com/CesiumGS/cesium-vite-example)

## Source layout

```
src/main.ts                         Viewer, clock, lighting, Google vs free-map boot
src/config.ts                       Start pose, downtown look-at, fly speeds
src/camera/FlyController.ts         Fly camera
src/hud/Hud.ts                      On-screen readouts
src/freeMap/imagery.ts              OSM + Esri imagery and M toggle
src/freeMap/terrariumTerrain.ts     AWS Terrarium heightmaps
src/freeMap/buildings.ts            Optional Overpass building footprints
```
