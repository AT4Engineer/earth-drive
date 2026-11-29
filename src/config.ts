/** Dobyns-Bennett High School, Kingsport, Tennessee. */
export const START = {
  latitude: 36.5484,
  longitude: -82.5618,
  /** Camera height above local ground at start. */
  heightAglM: 300,
  /**
   * Approximate WGS84 ellipsoid height of the ground near DBHS.
   * Kingsport is ~365 m AMSL; local geoid offset is about −30 m.
   */
  groundEllipsoidHeightM: 335,
  /** Look slightly down toward the city rather than straight at the horizon. */
  pitchDegrees: -22,
} as const;

/** Church Circle (Broad Street), downtown Kingsport. */
export const DOWNTOWN = {
  latitude: 36.549152,
  longitude: -82.558371,
} as const;

/** Kingsport local time zone. */
export const TIME_ZONE = "America/New_York";

/** Switch to satellite imagery at or below this camera height AGL, and while driving. */
export const STREET_LEVEL_AGL_M = 1000;

/**
 * Hide OSM raster (including label overlays) at or below this AGL, and while
 * driving. Standard OSM tiles overmagnify into giant shields at car scale;
 * road names come from the HUD instead.
 */
export const CAR_SCALE_AGL_M = 300;

/** Local hours (America/New_York) when headlights turn on. */
export const NIGHT_HOURS = { from: 17, until: 7 } as const;

/** glTF +Z forward is entity +X after Cesium's Y-up conversion; yaw so length follows heading. */
export const SEDAN_HEADING_OFFSET_RAD = -Math.PI / 2;

export const CHASE_CAM = {
  backM: 9.5,
  upM: 3.2,
  lookAheadM: 9,
  pitchDegrees: -18,
  /** Lower = more lag / smoother follow. */
  lagPerSec: 2.2,
  headingLagPerSec: 3.2,
  minClearanceM: 1.3,
  speedBackGain: 0.06,
  speedUpGain: 0.015,
} as const;


export const FLY = {
  defaultSpeedMps: 40,
  minSpeedMps: 2,
  maxSpeedMps: 500,
  boostMultiplier: 5,
  /** Multiplier applied per scroll notch when changing cruise speed. */
  speedScrollFactor: 1.15,
  lookSensitivity: 0.005,
} as const;

export type LatLon = {
  latitude: number;
  longitude: number;
};

/** Initial bearing from `from` to `to`, clockwise from north, in radians. */
export function initialBearingRadians(from: LatLon, to: LatLon): number {
  const lat1 = (from.latitude * Math.PI) / 180;
  const lat2 = (to.latitude * Math.PI) / 180;
  const dLon = ((to.longitude - from.longitude) * Math.PI) / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return Math.atan2(y, x);
}

export function startCameraHeightM(): number {
  return START.groundEllipsoidHeightM + START.heightAglM;
}

/** Kingsport extract bbox used by the road pipeline. */
export const KINGSPORT_BBOX = {
  south: 36.47,
  west: -82.65,
  north: 36.6,
  east: -82.45,
} as const;

/** West Stone Drive / US-11W just north of downtown, a wide 55 mph arterial. */
export const STONE_DRIVE = {
  latitude: 36.559778,
  longitude: -82.561455,
  name: "West Stone Drive",
} as const;

/** Broad Street at Church Circle, downtown Kingsport. */
export const DOWNTOWN_INTERSECTION = {
  // Mid-block on Broad Street, ~100 m northeast of Church Circle,
  // so the car stays on the named 35 mph stretch for screenshots.
  latitude: 36.549065,
  longitude: -82.558564,
  name: "Broad Street",
} as const;

/** Sedan-like bicycle-model parameters (SI units unless noted). */
export const VEHICLE = {
  massKg: 1500,
  wheelbaseM: 2.7,
  widthM: 1.85,
  lengthM: 4.6,
  heightM: 1.45,
  /** Peak mechanical power. */
  powerW: 140_000,
  /** Longitudinal acceleration cap (~0–60 mph in ~8.4 s after drag). */
  maxAccelMps2: 3.4,
  /** ~60–0 in 40 m with drag and rolling resistance. */
  maxBrakeMps2: 8.8,
  handbrakeMps2: 11,
  maxSpeedMps: 54, // ~120 mph; power roll-off only in the last 4%
  maxReverseMps: 8.9, // 20 mph
  maxSteerRad: (35 * Math.PI) / 180,
  steerResponse: 7,
  dragCd: 0.3,
  dragAreaM2: 2.2,
  rollingResistance: 0.013,
  /** Distance at which on-road centering is applied. */
  snapRadiusM: 9,
  /** Beyond this, treat as off-road (slower). */
  offRoadRadiusM: 12,
  offRoadMaxMps: 11.2, // 25 mph
  lateralCorrectPerSec: 2.2,
  headingAssistPerSec: 1.4,
  originRebaseM: 2000,
} as const;

/** Cesium ion assets used only when VITE_CESIUM_ION_TOKEN is set. */
export const ION_TERRAIN_ASSET_ID = 1; // Cesium World Terrain
export const ION_OSM_BUILDINGS_ASSET_ID = 96188; // Cesium OSM Buildings


/** Debug-only teleports (?debug). I-26 near Johnson City and I-81 in Virginia. */
export const DEBUG_TELEPORTS = [
  {
    id: "i26",
    name: "I-26 near Johnson City",
    latitude: 36.315942,
    longitude: -82.347212,
    speedMph: 70,
  },
  {
    id: "i81",
    name: "I-81 in Virginia",
    latitude: 36.700507,
    longitude: -81.963193,
    speedMph: 70,
  },
  {
    id: "kingsport",
    name: "West Stone Drive",
    latitude: 36.559778,
    longitude: -82.561455,
    speedMph: 48,
  },
] as const;

export function isDebugEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("debug");
}
