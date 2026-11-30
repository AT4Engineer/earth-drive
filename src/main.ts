import {
  Cartesian3,
  Cartographic,
  ClockStep,
  Color,
  EllipsoidTerrainProvider,
  GoogleMaps,
  Ion,
  Cesium3DTileset,
  CesiumTerrainProvider,
  JulianDate,
  Math as CesiumMath,
  SunLight,
  Viewer,
  createGooglePhotorealistic3DTileset,
  defined,
} from "cesium";
import "cesium/Build/Cesium/Widgets/widgets.css";
import "./style.css";

import { FlyController } from "./camera/FlyController";
import {
  DOWNTOWN,
  DOWNTOWN_INTERSECTION,
  ION_OSM_BUILDINGS_ASSET_ID,
  ION_TERRAIN_ASSET_ID,
  START,
  STONE_DRIVE,
  TIME_ZONE,
  DEBUG_TELEPORTS,
  isDebugEnabled,
  initialBearingRadians,
  startCameraHeightM,
} from "./config";
import { loadOsmBuildings } from "./freeMap/buildings";
import { addFreeImagery, type ImageryMode, type ImageryToggle } from "./freeMap/imagery";
import {
  createTerrariumTerrainProvider,
  probeTerrarium,
} from "./freeMap/terrariumTerrain";
import { Hud } from "./hud/Hud";
import { Graphics } from "./graphics/Graphics";
import { Gps } from "./gps/Gps";
import { DriveHud } from "./hud/DriveHud";
import { TeleportMenu } from "./teleport/TeleportMenu";
import { CityLabels } from "./teleport/CityLabels";
import { Compass } from "./hud/Compass";
import { KingsportDetail } from "./kingsport/DetailLayer";
import { findCity, type City } from "./teleport/cities";
import { isGoogleRoadsEnabled } from "./roads/googleRoutes";
import { addRoadOverlay } from "./roads/RoadOverlay";
import { RoadNetwork } from "./roads/RoadNetwork";
import type { TileLoadEvent, TileStats } from "./roads/RoadNetwork";
import { RoadGraph } from "./roads/RoadGraph";
import { CarController, type CameraMode } from "./vehicle/CarController";
import { mountDebugMenu } from "./debug/DebugMenu";

// Only use Cesium ion when a token is configured (never print it).
const ionToken = import.meta.env.VITE_CESIUM_ION_TOKEN?.trim() ?? "";
Ion.defaultAccessToken = ionToken
  ? ionToken
  : (undefined as unknown as string);

const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim() ?? "";

export type MapMode = "google" | "free";
export type TerrainMode = "ion" | "terrarium" | "ellipsoid" | "none";

export type EarthDriveApi = {
  viewer: Viewer;
  mode: MapMode;
  imagery: ImageryMode | "google";
  terrain: TerrainMode;
  ready: Promise<void>;
  setDowntownLowView: () => Promise<void>;
  enterCar: (options?: {
    longitude?: number;
    latitude?: number;
    heading?: number;
    speedMps?: number;
    searchRadiusM?: number;
  }) => Promise<boolean>;
  exitCar: () => void;
  setCameraMode: (mode: CameraMode) => void;
  getDriveState: () => ReturnType<CarController["getState"]> | undefined;
  enterStoneDrive: (speedMph?: number) => Promise<boolean>;
  enterDowntownIntersection: (speedMph?: number) => Promise<boolean>;
  ionBuildingsLoaded: boolean;
  /** Set the simulation clock to a local/ISO time (used for night screenshots). */
  setLocalTime: (iso: string, freeze?: boolean) => void;
  teleportTo: (idOrCoords: string | { longitude: number; latitude: number; heading?: number; speedMph?: number }) => Promise<boolean>;
  advanceAlongRoad: (meters: number) => Promise<boolean>;
  getTileStats: () => TileStats | undefined;
  getTileEvents: () => TileLoadEvent[];
  graphics?: Graphics;
  googleTileset?: Cesium3DTileset;
  car?: CarController;
  teleportToCity?: (name: string) => Promise<boolean>;
  kingsport?: unknown;
  tileDirStats?: { ahead: number; behind: number; side: number };
  gps?: Gps;
};

declare global {
  interface Window {
    earthDrive?: EarthDriveApi;
  }
}

function orientationTowardDowntown(pitchDegrees: number = START.pitchDegrees) {
  return {
    heading: initialBearingRadians(START, DOWNTOWN),
    pitch: CesiumMath.toRadians(pitchDegrees),
    roll: 0,
  };
}

function setStartView(viewer: Viewer, heightMeters: number, pitchDegrees?: number): void {
  viewer.camera.setView({
    destination: Cartesian3.fromDegrees(
      START.longitude,
      START.latitude,
      heightMeters,
    ),
    orientation: orientationTowardDowntown(pitchDegrees),
  });
}

function waitForGlobeTiles(viewer: Viewer, timeoutMs = 25000): Promise<void> {
  return new Promise((resolve) => {
    if (viewer.scene.globe.tilesLoaded) {
      resolve();
      return;
    }
    const started = performance.now();
    const remove = viewer.scene.globe.tileLoadProgressEvent.addEventListener(
      (queued: number) => {
        if (queued === 0 || performance.now() - started > timeoutMs) {
          remove();
          resolve();
        }
      },
    );
    window.setTimeout(() => {
      remove();
      resolve();
    }, timeoutMs);
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function snapStartToAgl(viewer: Viewer): Promise<void> {
  await waitForGlobeTiles(viewer, 20000);
  const carto = Cartographic.fromDegrees(START.longitude, START.latitude);
  try {
    const sampled = await withTimeout(
      viewer.scene.sampleHeightMostDetailed([carto]),
      8000,
      "sampleHeightMostDetailed",
    );
    const ground = sampled[0]?.height;
    if (defined(ground) && Number.isFinite(ground)) {
      setStartView(viewer, ground + START.heightAglM);
    }
  } catch (error) {
    console.warn("Could not sample terrain height for start pose:", error);
  }
}

function setModeBadge(text: string | undefined): void {
  const el = document.getElementById("mode-badge");
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.textContent = text;
}

function badgeText(imagery: ImageryMode, terrain: TerrainMode): string {
  if (terrain === "ion") {
    return imagery === "satellite"
      ? "Free map mode (Satellite, Cesium terrain + buildings)"
      : "Free map mode (OSM, Cesium terrain + buildings)";
  }
  if (imagery === "satellite") {
    return terrain === "ellipsoid"
      ? "Free map mode (Satellite, ellipsoid terrain)"
      : "Free map mode (Satellite)";
  }
  return terrain === "ellipsoid"
    ? "Free map mode (OSM, ellipsoid terrain)"
    : "Free map mode (OSM)";
}

const viewer = new Viewer("cesiumContainer", {
  animation: false,
  timeline: false,
  baseLayerPicker: false,
  baseLayer: false,
  geocoder: false,
  homeButton: false,
  infoBox: false,
  sceneModePicker: false,
  selectionIndicator: false,
  navigationHelpButton: false,
  fullscreenButton: true,
  terrainProvider: new EllipsoidTerrainProvider(),
  shouldAnimate: true,
  requestRenderMode: false,
  // Skip 2D/Columbus bounding-sphere projection. Primitive batch tables
  // can hand GeographicProjection a null cartographic and stop the renderer.
  scene3DOnly: true,
});

// Keep Cesium's credit display visible for OSM / Esri / Google attribution.
viewer.clock.currentTime = JulianDate.now();
viewer.clock.clockStep = ClockStep.SYSTEM_CLOCK;
viewer.clock.shouldAnimate = true;
viewer.scene.light = new SunLight();
viewer.scene.globe.enableLighting = true;
viewer.scene.globe.dynamicAtmosphereLighting = true;
if (viewer.scene.skyAtmosphere) {
  viewer.scene.skyAtmosphere.show = true;
}
viewer.scene.backgroundColor = Color.BLACK;
viewer.scene.globe.baseColor = Color.fromCssColorString("#0b1220");
viewer.scene.globe.depthTestAgainstTerrain = true;
const graphics = new Graphics(viewer);

// One bad optional shader must never stop the game: on a render error,
// drop optional effects (road meshes, building shader, post FX) and restart.
viewer.scene.rethrowRenderErrors = false;
(viewer.cesiumWidget as unknown as { showRenderLoopErrors: boolean }).showRenderLoopErrors = false;
let renderErrors = 0;
viewer.scene.renderError.addEventListener((_scene: unknown, error: unknown) => {
  renderErrors += 1;
  console.error("Render error; switching to safe mode:", error);
  try {
    graphics.disableOptional();
    roadNetwork?.disableOverlays();
  } catch (e) {
    console.error("Safe mode cleanup failed", e);
  }
  if (renderErrors <= 3) {
    window.setTimeout(() => {
      viewer.useDefaultRenderLoop = true;
    }, 50);
  }
});
// Default off until we know which path we're on; free mode turns it back on.
viewer.scene.globe.show = false;

setStartView(viewer, startCameraHeightM());

const fly = new FlyController(viewer);
const hudRoot = document.getElementById("hud");
if (!hudRoot) {
  throw new Error("Missing #hud element");
}
const hud = new Hud(hudRoot, fly, TIME_ZONE);
hud.setClockSource(() => JulianDate.toDate(viewer.clock.currentTime));

viewer.clock.onTick.addEventListener(() => {
  if (!imageryControls) return;
  const c = viewer.camera.positionCartographic;
  const ground = viewer.scene.globe.getHeight(c);
  const agl =
    c.height - (ground !== undefined && Number.isFinite(ground) ? ground : START.groundEllipsoidHeightM);
  imageryControls.updateAuto(agl, Boolean(car?.driving));
  applyNightLook();
});

let car: CarController | undefined;
let mapMode: MapMode = "free";
let terrainMode: TerrainMode = "ellipsoid";
let imageryMode: ImageryMode | "google" = "satellite";
let ionBuildingsLoaded = false;
let imageryControls: ImageryToggle | undefined;
let roadNetwork: RoadNetwork | undefined;
let googleTileset: Cesium3DTileset | undefined;

/** Debug: count tile content loads in front of vs. behind the camera. */
const tileDirStats = { ahead: 0, behind: 0, side: 0 };
function trackTileDirections(tileset: Cesium3DTileset): void {
  const toTile = new Cartesian3();
  tileset.tileLoad.addEventListener((tile: { boundingSphere: { center: Cartesian3; radius: number } }) => {
    const cam = viewer.camera;
    const bs = tile.boundingSphere;
    Cartesian3.subtract(bs.center, cam.positionWC, toTile);
    const dist = Cartesian3.magnitude(toTile);
    const along = Cartesian3.dot(toTile, cam.directionWC);
    if (dist <= bs.radius || along > bs.radius) tileDirStats.ahead += 1;
    else if (along < -bs.radius) tileDirStats.behind += 1;
    else tileDirStats.side += 1;
  });
}
let gps: Gps | undefined;

async function loadGoogleTiles(): Promise<boolean> {
  if (!apiKey || new URLSearchParams(location.search).has("free")) return false;
  GoogleMaps.defaultApiKey = apiKey;
  try {
    const tileset = await createGooglePhotorealistic3DTileset(
      {
        key: apiKey,
        onlyUsingWithGoogleGeocoder: true,
      },
      {
        showCreditsOnScreen: true,
        // Only what's in view, at full detail: frustum culling stays on, no
        // sibling/flight preloading, no foveated or dynamic SSE (both blur
        // street level), and requests keep flowing while driving.
        // NOT skipLevelOfDetail: with Google's REPLACE-refined, non-watertight
        // tiles it renders nothing (black holes / a lone coarse slab) wherever
        // the desired LOD isn't loaded yet. Plain refinement keeps the parent
        // tile on screen until its children arrive, so the view is always covered.
        maximumScreenSpaceError: 8,
        cullWithChildrenBounds: true,
        preloadFlightDestinations: false,
        preloadWhenHidden: false,
        loadSiblings: false,
        skipLevelOfDetail: false,
        foveatedScreenSpaceError: false,
        dynamicScreenSpaceError: false,
        cullRequestsWhileMoving: false,
        cacheBytes: 2048 * 1024 * 1024,
        maximumCacheOverflowBytes: 1024 * 1024 * 1024,
      },
    );
    tileset.dynamicScreenSpaceError = false;
    trackTileDirections(tileset);
    graphics.styleGoogleTiles(tileset);
    if (ionToken) {
      // Bare-earth reference for the car's tile-height probe (globe stays hidden).
      try {
        viewer.terrainProvider = await CesiumTerrainProvider.fromIonAssetId(ION_TERRAIN_ASSET_ID);
      } catch (error) {
        console.warn("Ion terrain unavailable for height reference", error);
      }
    }
    viewer.scene.primitives.add(tileset);
    googleTileset = tileset;
    // Per Google's guidance: photorealistic tiles replace the globe entirely.
    viewer.scene.globe.show = false;
    viewer.scene.skyAtmosphere!.show = true;
    mapMode = "google";
    terrainMode = "none";
    imageryMode = "google";
    setModeBadge(undefined);
    hud.setFreeMapHints(false);
    return true;
  } catch (error) {
    console.error("Failed to load Google Photorealistic 3D Tiles; using free map mode:", error);
    return false;
  }
}

async function enableFreeMap(): Promise<void> {
  mapMode = "free";
  viewer.scene.globe.show = true;

  let ionTerrainOk = false;
  if (ionToken) {
    try {
      viewer.terrainProvider = await CesiumTerrainProvider.fromIonAssetId(ION_TERRAIN_ASSET_ID);
      terrainMode = "ion";
      ionTerrainOk = true;
    } catch (error) {
      console.warn("Cesium World Terrain failed to load; using free terrain.", error);
    }
  }

  const terrariumOk = ionTerrainOk ? true : await probeTerrarium();
  if (ionTerrainOk) {
    // terrain already set
  } else if (terrariumOk) {
    viewer.terrainProvider = createTerrariumTerrainProvider();
    terrainMode = "terrarium";
  } else {
    viewer.terrainProvider = new EllipsoidTerrainProvider();
    terrainMode = "ellipsoid";
    console.warn("AWS Terrarium terrain tiles were unavailable; using ellipsoid terrain.");
  }

  imageryControls = addFreeImagery(viewer, (mode) => {
    imageryMode = mode;
    setModeBadge(badgeText(mode, terrainMode));
    if (window.earthDrive) window.earthDrive.imagery = mode;
  });
  imageryMode = imageryControls.getMode();
  setModeBadge(badgeText(imageryControls.getMode(), terrainMode));
  hud.setFreeMapHints(true);

  let ionBuildingsOk = false;
  if (ionToken) {
    try {
      const tileset = await Cesium3DTileset.fromIonAssetId(ION_OSM_BUILDINGS_ASSET_ID);
      graphics.styleBuildings(tileset);
      viewer.scene.primitives.add(tileset);
      ionBuildingsOk = true;
      ionBuildingsLoaded = true;
      console.info("Loaded Cesium OSM Buildings.");
    } catch (error) {
      console.warn("Cesium OSM Buildings failed to load; using free buildings.", error);
    }
  }
  if (!ionBuildingsOk) {
    void loadOsmBuildings(viewer).then((count) => {
      if (count > 0) console.info(`Loaded ${count} OSM buildings.`);
    });
  }

  await snapStartToAgl(viewer);
  await waitForGlobeTiles(viewer, 25000);
  await setupDriving();
}


async function setDowntownLowView(viewer: Viewer): Promise<void> {
  const camLat = DOWNTOWN.latitude - 0.0012;
  const camLon = DOWNTOWN.longitude;
  let ground: number | undefined;
  try {
    const samples = await Promise.race([
      viewer.scene.sampleHeightMostDetailed([
        Cartographic.fromDegrees(camLon, camLat),
      ]),
      new Promise<undefined>((resolve) => {
        setTimeout(() => resolve(undefined), 8000);
      }),
    ]);
    ground = samples?.[0]?.height;
  } catch (error) {
    console.warn("Downtown height sample failed:", error);
  }
  if (ground === undefined || !Number.isFinite(ground)) {
    const synced = viewer.scene.globe.getHeight(Cartographic.fromDegrees(camLon, camLat));
    ground = synced;
  }
  const height = (defined(ground) && Number.isFinite(ground) ? ground : START.groundEllipsoidHeightM) + 80;
  viewer.camera.setView({
    destination: Cartesian3.fromDegrees(camLon, camLat, height),
    orientation: {
      heading: initialBearingRadians(
        { latitude: camLat, longitude: camLon },
        DOWNTOWN,
      ),
      pitch: CesiumMath.toRadians(-18),
      roll: 0,
    },
  });
}

async function setupDriving(): Promise<void> {
  try {
    const network = new RoadNetwork(viewer);
    // ?noroads simulates a clone without the generated road tiles.
    const ok = !new URLSearchParams(location.search).has("noroads") && (await network.initialize());
    if (ok) {
      roadNetwork = network;
      if (mapMode === "google") network.overlaysEnabled = false;
      await network.setCenter(START.longitude, START.latitude, { force: true, awaitOverlays: false });
      console.info("Road streaming ready.", network.getStats());
      car = new CarController(viewer, fly, hud, network, network);
      if (mapMode === "google") car.tileSurface = true;
      gps = new Gps(viewer, network, car, () => mapMode === "google");
      new DriveHud(car, network, gps, () => JulianDate.toDate(viewer.clock.currentTime));
    } else {
      // No road tiles (e.g. a fresh clone that never ran build-us.sh): use the
      // bundled Kingsport graph. In Google mode the car must still ride the
      // 3D tiles, and no road meshes are drawn over the photogrammetry.
      const graph = await RoadGraph.load("/data/kingsport-roads.json");
      if (mapMode !== "google") {
        const overlay = await addRoadOverlay(viewer, graph);
        console.info(`Tile manifest missing; loaded local graph (${graph.ways.length} ways, ${overlay.count} overlays).`);
      } else {
        console.info(`Tile manifest missing; local Kingsport graph only (${graph.ways.length} ways).`);
      }
      car = new CarController(viewer, fly, hud, graph);
      if (mapMode === "google") car.tileSurface = true;
    }
    // Teleport menu, compass and city labels work with or without road tiles.
    teleportMenu = new TeleportMenu((c) => void teleportToCity(c));
    const labels = new CityLabels(viewer);
    const drivingNow = () => Boolean(car?.driving);
    new Compass(viewer, drivingNow);
    // Kingsport street-level detail layer (K toggles, ?kdetail=0 starts off).
    if (mapMode === "google") {
      kingsport = new KingsportDetail(
        viewer,
        () => {
          const st = car?.getState();
          if (st?.driving) return { lon: st.longitude, lat: st.latitude, street: true };
          const c = viewer.camera.positionCartographic;
          return { lon: CesiumMath.toDegrees(c.longitude), lat: CesiumMath.toDegrees(c.latitude), street: c.height < 900 };
        },
        () => graphics.nightFactor(),
        () => (car ? [(car as unknown as { car: object }).car] : []),
        () => googleTileset,
      );
      if (car) {
        const k = kingsport;
        (car as unknown as { groundFallback?: (lon: number, lat: number) => number | undefined }).groundFallback = (lon, lat) => k.groundHeightAt(lon, lat);
      }
    }
    viewer.scene.preRender.addEventListener(() => labels.setVisible(!drivingNow()));
    if (isGoogleRoadsEnabled()) {
      console.info("Google Roads/Routes key is present but that path is stubbed; using the OSM road tiles.");
    }
    if (isDebugEnabled()) {
      mountDebugMenu((id) => {
        void teleportTo(id);
      });
    }
  } catch (error) {
    console.warn("Road graph unavailable; driving disabled.", error);
  }
}

async function boot(): Promise<void> {
  const usedGoogle = await loadGoogleTiles();
  if (!usedGoogle) {
    await enableFreeMap();
  } else {
    await setupDriving();
  }
  // ?cam=lat,lon,alt[,headingDeg,pitchDeg]: exact fly-mode camera (bug repro).
  const camParam = new URLSearchParams(location.search).get("cam");
  if (camParam) {
    const [la, lo, al, hd, pt] = camParam.split(",").map(Number);
    if ([la, lo, al].every((v) => Number.isFinite(v))) {
      viewer.camera.setView({
        destination: Cartesian3.fromDegrees(lo!, la!, al!),
        orientation: {
          heading: CesiumMath.toRadians(Number.isFinite(hd) ? hd! : 0),
          pitch: CesiumMath.toRadians(Number.isFinite(pt) ? pt! : -20),
          roll: 0,
        },
      });
    }
  }
  const cityParam = new URLSearchParams(location.search).get("city");
  if (cityParam) {
    const c = findCity(cityParam);
    if (c) await teleportToCity(c);
    else console.warn("Unknown ?city=", cityParam);
  }
}

let teleportMenu: TeleportMenu | undefined;
let kingsport: KingsportDetail | undefined;

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

function orTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), sleepMs(ms).then(() => fallback)]);
}

/** Wait (bounded) for the Google tileset to finish loading what's in view. */
async function waitForTiles(maxMs: number): Promise<void> {
  const ts = googleTileset;
  if (!ts) return;
  const t0 = performance.now();
  // Let at least a few frames run so the new view issues requests.
  await new Promise((r) => window.setTimeout(r, 400));
  while (!ts.tilesLoaded && performance.now() - t0 < maxMs) {
    await new Promise((r) => window.setTimeout(r, 200));
  }
}

/**
 * Menu jump only (driving stays 1:1): stream the city's road tiles, park the
 * camera above it and wait for the 3D tiles, then drop the car on the nearest
 * road and clear any GPS route.
 */
async function teleportToCity(c: City): Promise<boolean> {
  if (!car) return false;
  const menu = teleportMenu;
  menu?.setLoading(`Teleporting to ${c.name}, ${c.state}…`);
  try {
    gps?.clear();
    car.exitCar();
    // Smooth Google-Earth style arc (up, over, down) while roads stream in.
    menu?.setLoading(undefined);
    const arrived = new Promise<void>((resolve) => {
      viewer.camera.flyTo({
        destination: Cartesian3.fromDegrees(c.lon, c.lat, 900),
        orientation: { heading: 0, pitch: CesiumMath.toRadians(-50), roll: 0 },
        duration: 4,
        complete: () => resolve(),
        cancel: () => resolve(),
      });
    });
    const roads = roadNetwork
      ? Promise.race([roadNetwork.setCenter(c.lon, c.lat, true).catch(() => undefined), sleepMs(10000)])
      : Promise.resolve();
    await Promise.race([Promise.all([arrived, roads]), sleepMs(15000)]);
    menu?.setLoading(`Loading ${c.name}, ${c.state}…`);
    // Bounded waits: on a real GPU tilesLoaded may never settle while
    // streaming continues, so never block the overlay for more than ~8 s.
    await waitForTiles(8000);
    const spawn = { longitude: c.lon, latitude: c.lat, speedMps: 0, searchRadiusM: 800, allowNoRoad: true };
    let ok = await orTimeout(car.enterCar(spawn), 12000, false);
    if (ok) {
      menu?.setLoading(`Loading ${c.name} streets…`);
      await waitForTiles(8000);
      // Re-seat on the now-detailed surface.
      ok = (await orTimeout(car.enterCar(spawn), 12000, false)) || ok;
    } else {
      console.warn(`Could not place the car in ${c.name}; staying in fly mode.`);
    }
    return ok;
  } finally {
    menu?.setLoading(undefined);
  }
}

const ready = boot();

async function enterAt(
  longitude: number,
  latitude: number,
  speedMph?: number,
): Promise<boolean> {
  if (!car) return false;
  const mph = speedMph ?? 0;
  return car.enterCar({
    longitude,
    latitude,
    speedMps: mph / 2.236936,
    searchRadiusM: 250,
  });
}

function applyNightLook(): void {
  const date = JulianDate.toDate(viewer.clock.currentTime);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(date);
  void parts;
  const night = graphics.nightFactor();
  if (viewer.scene.skyAtmosphere) {
    viewer.scene.skyAtmosphere.brightnessShift = -0.5 * night;
    viewer.scene.skyAtmosphere.saturationShift = -0.15 * night;
  }
  const count = viewer.imageryLayers.length;
  for (let i = 0; i < count; i += 1) {
    const layer = viewer.imageryLayers.get(i);
    layer.brightness = 1 - 0.55 * night;
    layer.contrast = 1 + 0.15 * night;
    layer.saturation = 1.05;
  }
}


async function teleportTo(
  idOrCoords: string | { longitude: number; latitude: number; heading?: number; speedMph?: number },
): Promise<boolean> {
  if (!car) return false;
  let longitude: number;
  let latitude: number;
  let speedMph = 60;
  let heading: number | undefined;
  if (typeof idOrCoords === "string") {
    const spot = DEBUG_TELEPORTS.find((t) => t.id === idOrCoords);
    if (!spot) {
      console.warn("Unknown teleport id", idOrCoords);
      return false;
    }
    longitude = spot.longitude;
    latitude = spot.latitude;
    speedMph = spot.speedMph;
  } else {
    longitude = idOrCoords.longitude;
    latitude = idOrCoords.latitude;
    heading = idOrCoords.heading;
    if (idOrCoords.speedMph !== undefined) speedMph = idOrCoords.speedMph;
  }
  if (roadNetwork) await roadNetwork.setCenter(longitude, latitude, true);
  return car.enterCar({
    longitude,
    latitude,
    heading,
    speedMps: speedMph / 2.236936,
    searchRadiusM: 400,
  });
}

function setLocalTime(iso: string, freeze = true): void {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    console.warn("setLocalTime: invalid date", iso);
    return;
  }
  viewer.clock.shouldAnimate = true;
  viewer.clock.clockStep = ClockStep.TICK_DEPENDENT;
  viewer.clock.multiplier = freeze ? 0 : 1;
  viewer.clock.currentTime = JulianDate.fromDate(date);
  applyNightLook();
}

window.earthDrive = {
  viewer,
  mode: mapMode,
  imagery: imageryMode,
  terrain: terrainMode,
  ready,
  setDowntownLowView: () => setDowntownLowView(viewer),
  enterCar: (options) => car?.enterCar(options) ?? Promise.resolve(false),
  exitCar: () => car?.exitCar(),
  setCameraMode: (mode) => car?.setCameraMode(mode),
  getDriveState: () => car?.getState(),
  enterStoneDrive: (speedMph = 48) => enterAt(STONE_DRIVE.longitude, STONE_DRIVE.latitude, speedMph),
  enterDowntownIntersection: (speedMph = 28) =>
    enterAt(DOWNTOWN_INTERSECTION.longitude, DOWNTOWN_INTERSECTION.latitude, speedMph),
  ionBuildingsLoaded,
  setLocalTime,
  teleportTo,
  get kingsport() {
    return kingsport;
  },
  teleportToCity: (name: string) => {
    const c = findCity(name);
    return c ? teleportToCity(c) : Promise.resolve(false);
  },
  advanceAlongRoad: (meters) => car?.advanceAlongRoad(meters) ?? Promise.resolve(false),
  getTileStats: () => roadNetwork?.getStats(),
  getTileEvents: () => roadNetwork?.events ?? [],
  graphics,
  get gps() {
    return gps;
  },
  tileDirStats,
  get car() {
    return car;
  },
  get googleTileset() {
    return googleTileset;
  },
};


void ready.then(() => {
  if (!window.earthDrive) return;
  window.earthDrive.mode = mapMode;
  window.earthDrive.imagery = imageryMode;
  window.earthDrive.terrain = terrainMode;
  window.earthDrive.ionBuildingsLoaded = ionBuildingsLoaded;
});
