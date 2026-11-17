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
