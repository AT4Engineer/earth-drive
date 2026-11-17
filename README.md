# Earth Drive

Free-roam driving and exploration on the real Earth at 1:1 scale.

**Milestone 1** starts you about 300 m above Dobyns-Bennett High School in Kingsport, Tennessee (~36.5484° N, 82.5618° W) and lets you fly around town.

**Milestone 2** adds a drivable car snapped to a static OSM road graph of Kingsport, with real-speed bicycle-model physics, chase/hood cameras, and a speed-limit HUD. Still no paid keys.

**Milestone 3** streams z12 road tiles so you can drive out of Kingsport across Tennessee, Virginia, and North Carolina without paid keys. Open `?debug=1` for teleports (I-26 near Johnson City, I-81 in Virginia).

The app runs with **no paid keys**. If `VITE_GOOGLE_MAPS_API_KEY` is present, it automatically streams [Google Photorealistic 3D Tiles](https://developers.google.com/maps/documentation/tile/3d-tiles). If a gitignored `VITE_CESIUM_ION_TOKEN` is present, free-map mode uses [Cesium World Terrain](https://cesium.com/platform/cesium-ion/content/cesium-world-terrain/) and [Cesium OSM Buildings](https://cesium.com/platform/cesium-ion/content/cesium-osm-buildings/). Without an ion token, terrain falls back to AWS Terrarium and buildings to a fail-soft Overpass fetch. The token is never hardcoded or committed.

## Prerequisites

- Node.js 20+
- Optional: a Google Maps Platform API key with the **Map Tiles API** enabled, for the photorealistic path
- Optional: a Cesium ion access token, for World Terrain and OSM Buildings in free map mode

## Setup

```bash
npm install
npm run dev
```

Open the printed local URL (Vite defaults to http://localhost:5173/). You should see a free-map-mode badge and be able to fly immediately. With an ion token the badge notes Cesium terrain + buildings.

### Optional Google 3D Tiles

```bash
export GOOGLE_MAPS_API_KEY="your-key"
./scripts/write-env.sh
npm run dev
```

`scripts/write-env.sh` copies `$GOOGLE_MAPS_API_KEY` into a gitignored `.env.local` as `VITE_GOOGLE_MAPS_API_KEY`. The key is never hardcoded or committed. Restart the dev server after writing `.env.local`. If the key is missing or the tileset fails to load, the app stays in free map mode.

### Optional Cesium ion (World Terrain + OSM Buildings)

Add a gitignored `.env.local` line:

```bash
VITE_CESIUM_ION_TOKEN=your-token
```

Free map mode then loads Cesium World Terrain and Cesium OSM Buildings. If the token is missing or those assets fail, terrain falls back to AWS Terrarium and buildings to the Overpass path. The car clamps to whichever terrain provider is active. Restart the dev server after changing `.env.local`.

### Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Vite dev server (add `-- --host` to listen on all interfaces) |
| `npm run build` | Production build to `dist/` |
| `npm run preview` | Serve the production build |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run write-env` | Same as `./scripts/write-env.sh` |
| `npm run screenshots` | Headless Playwright captures to `screenshots/` |
| `npm run extract-roads` | Rebuild `public/data/kingsport-roads.json` from a Geofabrik PBF |
| `npm run build-road-tiles` | Build z12 road tiles for Tennessee + Virginia + North Carolina |
| `npm run perf-drive` | Headless 20 km I-26 streaming sim; writes `screenshots/perf-drive.json` |
| `npm run screenshots:m3` | Playwright chase shots: I-26 (Johnson City), I-81 (Virginia), downtown Kingsport |

## Controls

Fly mode:

- **WASD** — move (forward / left / back / right)
- **Q / E** — down / up
- **Mouse drag** — look
- **Shift** — speed boost (5×)
- **Scroll** — change cruise speed
- **F** — enter the car on the nearest road under the camera
- **M** — toggle OSM streets and Esri World Imagery (free map mode only)

Drive mode:

- **WASD** or **arrow keys** — throttle, brake/reverse, and steer
- **Space** — handbrake
- **C** — cycle chase / hood camera
- **F** — exit the car back to fly mode

The HUD shows latitude, longitude, altitude (height above the WGS84 ellipsoid), and the local Kingsport clock (`America/New_York`). Fly speed and cruise rows are hidden while driving; the drive HUD shows speed in **mph**, the current road name, a compass heading, an estimated gear/RPM, a US-style speed-limit sign, and a **SPEEDING** warning when you are over the limit. Lighting follows the simulation clock (real time of day, unless a screenshot hook sets it).

Cesium’s credit display is left visible so required attribution can appear (`showCreditsOnScreen` is also set on the Google tileset).

## Free map mode (no keys)

Used automatically when no Google key is set:

| Layer | Source |
| --- | --- |
| Streets | OpenStreetMap raster tiles (`tile.openstreetmap.org`, max zoom 18) with on-screen credit **© OpenStreetMap contributors**. Used automatically when flying above ~1 km AGL. |
| Satellite | Esri World Imagery (`services.arcgisonline.com`, no key, max zoom 18 so street level does not overmagnify into white), with credit **Sources: Esri, Maxar, Earthstar Geographics, and the GIS User Community**. Selected automatically while driving or below ~1 km AGL. OSM raster (including label overlays) is **hidden while driving or below ~300 m AGL** so shields and street names are not magnified at car scale; road names come from the HUD. Above that, a low-alpha OSM overlay can sit on satellite for orientation. Toggle with **M** (locks a manual mode). |
| Terrain | Cesium World Terrain when `VITE_CESIUM_ION_TOKEN` is set. Otherwise [AWS Open Data Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) in Terrarium PNG encoding (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`), zoom 0–15. If those tiles cannot be fetched, the app falls back to a smooth ellipsoid and the badge notes that. |
| Buildings | Cesium OSM Buildings when an ion token is set. Otherwise an optional extrusion of OSM building footprints from the Overpass API for a small bbox around the start pose (one fetch per session). Skipped quietly if Overpass is down or rate-limits. |
| Roads | Static OSM extract in `public/data/kingsport-roads.json` (ODbL). See below. |

`globe.show` is **true** in free map mode. `Ion.defaultAccessToken` is set only when `VITE_CESIUM_ION_TOKEN` is present; otherwise it is cleared and the client should not call `api.cesium.com`.

Please respect the [OSM tile usage policy](https://operations.osmfoundation.org/policies/tiles/) (light, browser-side use with visible credit). Do not bulk-download Esri tiles; they are requested only as you fly, with attribution shown.

### AWS Terrain Tiles attribution

On-screen credit is shortened to “Terrain: AWS Terrain Tiles (USGS and other open-data contributors)”. The dataset is a composite; the project asks that the following sources be acknowledged: ArcticDEM (NSF / DigitalGlobe); Geoscience Australia; open data of Austria (DGM); Open Government Licence — Canada; Copernicus EU-DEM; NOAA ETOPO1; INEGI (Mexico); Land Information New Zealand; Kartverket (Norway); UK Environment Agency; and United States 3DEP / GMTED2010 / SRTM courtesy of the U.S. Geological Survey. See the [AWS Open Data registry page](https://registry.opendata.aws/terrain-tiles/).


## Driving (milestone 2)

Road data is **not** fetched live from Overpass. Instead:

1. Download the [Geofabrik Tennessee extract](https://download.geofabrik.de/north-america/us/tennessee-latest.osm.pbf) into `data-raw/` (gitignored).
2. Run `npm run extract-roads` (Node streaming PBF parser). It clips highway ways to the Kingsport bbox (36.47–36.60° N, 82.65–82.45° W) and writes a compact graph to `public/data/kingsport-roads.json` (~2.5 MiB, highway class, name, ref, oneway, lanes, maxspeed).
3. Missing `maxspeed` tags are filled with US city defaults: living_street/service 15 mph, residential/unclassified 25, tertiary 35, secondary 40, primary 50, trunk 55, motorway 70 (links slightly lower).

The on-screen credit includes **Road data © OpenStreetMap contributors (ODbL)**. Roads are drawn as dark asphalt ribbons (width from `lanes` or highway class) hugged to sampled terrain, with dashed center-line markings on major roads (service alleys omitted).

The car uses a **custom bicycle / Ackermann model** in a local ENU frame around a floating origin (rebased after ~2 km; geographic/ECEF positions stay in double precision). Tuned for about **8–9 s 0–60 mph**, a **~120 mph** top speed, and **60–0 in ~40 m**. Height is sampled from the active Cesium terrain provider (World Terrain when an ion token is set, otherwise AWS Terrarium). The car is gently sprung toward the nearest road centerline (not teleported) and can leave the pavement at a reduced off-road cap (~25 mph). A bright orange box-sedan glTF with a yellow silhouette stays visible in chase cam; headlights (emissive lamps plus beams) come on after local dusk. The chase camera lags behind the car and lifts to clear terrain and 3D buildings.

A Google Roads / Routes snap is **stubbed** in `src/roads/googleRoutes.ts` behind the Maps API key flag and is not called in milestone 2.



## Road streaming (milestone 3)

Road data is preprocessed into **z12 Web Mercator tiles** (~8 km across at Kingsport latitudes) of compact quantized JSON:

```
public/data/roads/{z}/{x}/{y}.json
public/data/roads/manifest.json
```

Coordinates are stored as integers relative to the tile origin (scale 1e7, about 1 cm). Each record keeps highway class, name, ref, oneway, lanes, and maxspeed (US defaults when OSM has no tag). Service alleys are omitted from the tile set to keep it small.

Build the current three-state extract (PBFs in gitignored `data-raw/`):

```bash
# Optional, if the extracts are not already in data-raw/:
#   curl -L -o data-raw/virginia-latest.osm.pbf https://download.geofabrik.de/north-america/us/virginia-latest.osm.pbf
#   curl -L -o data-raw/north-carolina-latest.osm.pbf https://download.geofabrik.de/north-america/us/north-carolina-latest.osm.pbf
npm run build-road-tiles
```

The same pipeline can later ingest a wider extract:

```bash
node scripts/build-road-tiles.mjs --regions us --z 12 --download
node scripts/build-road-tiles.mjs --regions planet --z 12 --download
```

`manifest.json` records the byte size of this run and a rough area-proportional estimate for the contiguous US and the planet (road density varies; treat those numbers as planning figures). The current TN+VA+NC extract is **5,995 z12 tiles, 436.37 MiB**. Estimates in the manifest: contiguous US ~9.8 GiB, planet ~115 GiB.

**These tiles are gitignored** (`public/data/roads/`). Generate them locally with `npm run build-road-tiles` after placing the Geofabrik PBFs in `data-raw/`. A deploy will later serve the same `{z}/{x}/{y}.json` layout from object storage or a CDN (Vercel Blob or Cloudflare R2 on a free tier are candidates). Point the client at that public prefix with:

```bash
VITE_ROAD_TILES_BASE_URL=https://your-bucket.example.com/data/roads
```

Leave it unset to load `/data/roads` from the Vite/static host. No storage account is required for local dev.

At runtime a **ring of tiles** (default 2, a 5×5 neighborhood) loads asynchronously around the car, asphalt ribbons are built per tile and disposed when the tile leaves the ring, and decoded graphs sit in an LRU cache (default 48). The floating origin still rebases after ~2 km; camera and car poses are computed in ECEF double precision, so there is no camera pop and positions stay accurate well past 100 km from Kingsport.

Debug teleports are **dev-only** and appear only when the page is opened with `?debug=1` (normal play has no teleport).

## Google 3D Tiles quota

When the Google path is active, Photorealistic 3D Tiles are billed by the Map Tiles API. **A root tileset request (`root.json`) starts a session** and is what counts against quota. Subsequent tile requests in that session are covered by it; a session lasts at least about three hours. Google offers a **free monthly usage tier** — check current [Map Tiles API pricing](https://developers.google.com/maps/documentation/tile/usage-and-billing) and restrict the key by HTTP referrer for any deployed origin.

## Stack

- TypeScript, Vite, CesiumJS (`cesium` on npm)
- Cesium static assets (Workers, Assets, Widgets, ThirdParty) are copied with `vite-plugin-static-copy`, following the [official Cesium Vite example](https://github.com/CesiumGS/cesium-vite-example)

## Source layout

```
src/main.ts                         Viewer, clock, lighting, Google vs free-map boot
src/config.ts                       Start pose, downtown / Stone Drive, vehicle constants
src/camera/FlyController.ts         Fly camera
src/hud/Hud.ts                      Fly + drive readouts and speed-limit sign
src/freeMap/imagery.ts              OSM + Esri imagery and M toggle
src/freeMap/terrariumTerrain.ts     AWS Terrarium heightmaps
src/freeMap/buildings.ts            Optional Overpass building footprints
src/roads/RoadGraph.ts              OSM graph and nearest-segment query (per tile)
src/roads/roadTile.ts               z12 tile math and quantized JSON decoder
src/roads/RoadNetwork.ts            Async ring + LRU tile streaming
src/debug/DebugMenu.ts              ?debug=1 teleport buttons
public/data/roads/                  Generated z12 tiles + manifest (gitignored; see VITE_ROAD_TILES_BASE_URL)
scripts/build-road-tiles.mjs        Geofabrik → road tiles pipeline
scripts/perf-drive.mjs              Headless 20 km I-26 streaming sim
src/roads/RoadOverlay.ts            Terrain-hugging asphalt ribbons and lane markings
src/roads/googleRoutes.ts           Stub for a future Google Roads/Routes path
src/vehicle/BicycleVehicle.ts       Bicycle-model physics
src/vehicle/FloatingOrigin.ts       Local ENU frame with rebase
src/vehicle/CarController.ts        Enter/exit, input, lagged chase cam, sedan model
public/models/sedan.gltf            Simple box-sedan (bright paint, lights)
public/data/kingsport-roads.json    Extracted Kingsport highway graph (ODbL)
scripts/extract-kingsport-roads.mjs Road pipeline
```
