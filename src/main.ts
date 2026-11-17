import {
  Cartesian3,
  Cartographic,
  ClockStep,
  Color,
  EllipsoidTerrainProvider,
  GoogleMaps,
  Ion,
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
  START,
  TIME_ZONE,
  initialBearingRadians,
  startCameraHeightM,
} from "./config";
import { loadOsmBuildings } from "./freeMap/buildings";
import { addFreeImagery, type ImageryMode } from "./freeMap/imagery";
import {
  createTerrariumTerrainProvider,
  probeTerrarium,
} from "./freeMap/terrariumTerrain";
import { Hud } from "./hud/Hud";

// Never fall back to Cesium ion. Do this before creating the Viewer.
Ion.defaultAccessToken = undefined as unknown as string;

const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim() ?? "";

export type MapMode = "google" | "free";
export type TerrainMode = "terrarium" | "ellipsoid" | "none";

export type EarthDriveApi = {
  viewer: Viewer;
  mode: MapMode;
  imagery: ImageryMode | "google";
  terrain: TerrainMode;
  ready: Promise<void>;
  setDowntownLowView: () => Promise<void>;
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
// Default off until we know which path we're on; free mode turns it back on.
viewer.scene.globe.show = false;

setStartView(viewer, startCameraHeightM());

const fly = new FlyController(viewer);
const hudRoot = document.getElementById("hud");
if (!hudRoot) {
  throw new Error("Missing #hud element");
}
const hud = new Hud(hudRoot, fly, TIME_ZONE);

let mapMode: MapMode = "free";
let terrainMode: TerrainMode = "ellipsoid";
let imageryMode: ImageryMode | "google" = "osm";

async function loadGoogleTiles(): Promise<boolean> {
  if (!apiKey) return false;
  GoogleMaps.defaultApiKey = apiKey;
  try {
    const tileset = await createGooglePhotorealistic3DTileset(
      {
        key: apiKey,
        onlyUsingWithGoogleGeocoder: true,
      },
      { showCreditsOnScreen: true },
    );
    viewer.scene.primitives.add(tileset);
    viewer.scene.globe.show = false;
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

  const terrariumOk = await probeTerrarium();
  if (terrariumOk) {
    viewer.terrainProvider = createTerrariumTerrainProvider();
    terrainMode = "terrarium";
  } else {
    viewer.terrainProvider = new EllipsoidTerrainProvider();
    terrainMode = "ellipsoid";
    console.warn("AWS Terrarium terrain tiles were unavailable; using ellipsoid terrain.");
  }

  addFreeImagery(viewer, (mode) => {
    imageryMode = mode;
    setModeBadge(badgeText(mode, terrainMode));
    if (window.earthDrive) window.earthDrive.imagery = mode;
  });
  imageryMode = "osm";
  setModeBadge(badgeText("osm", terrainMode));
  hud.setFreeMapHints(true);

  void loadOsmBuildings(viewer).then((count) => {
    if (count > 0) console.info(`Loaded ${count} OSM buildings.`);
  });

  await snapStartToAgl(viewer);
  await waitForGlobeTiles(viewer, 25000);
}


async function setDowntownLowView(viewer: Viewer): Promise<void> {
  const camLat = DOWNTOWN.latitude - 0.0012;
  const camLon = DOWNTOWN.longitude;
  const samples = await viewer.scene.sampleHeightMostDetailed([
    Cartographic.fromDegrees(camLon, camLat),
  ]);
  const ground = samples[0]?.height;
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

async function boot(): Promise<void> {
  const usedGoogle = await loadGoogleTiles();
  if (!usedGoogle) {
    await enableFreeMap();
  }
}

const ready = boot();

window.earthDrive = {
  viewer,
  mode: mapMode,
  imagery: imageryMode,
  terrain: terrainMode,
  ready,
  setDowntownLowView: () => setDowntownLowView(viewer),
};

void ready.then(() => {
  if (!window.earthDrive) return;
  window.earthDrive.mode = mapMode;
  window.earthDrive.imagery = imageryMode;
  window.earthDrive.terrain = terrainMode;
});
