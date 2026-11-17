import {
  Cartesian3,
  Color,
  HeightReference,
  type Viewer,
} from "cesium";
import { DOWNTOWN, START, type LatLon } from "../config";

/** Half-size of the one-shot Overpass bbox, in degrees (~2 km at this latitude). */
const BBOX_PAD_DEG = 0.018;
const DEFAULT_HEIGHT_M = 10;
const METERS_PER_LEVEL = 3.5;
const REQUEST_TIMEOUT_MS = 12000;

const OVERPASS_ENDPOINTS = [
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass-api.de/api/interpreter",
];

type OverpassWay = {
  type: string;
  geometry?: { lat: number; lon: number }[];
  tags?: Record<string, string>;
};

type OverpassResponse = {
  elements?: OverpassWay[];
};

let sessionCache: Promise<number> | undefined;

function bboxAround(points: LatLon[], pad: number): string {
  const lats = points.map((p) => p.latitude);
  const lons = points.map((p) => p.longitude);
  const south = Math.min(...lats) - pad;
  const west = Math.min(...lons) - pad;
  const north = Math.max(...lats) + pad;
  const east = Math.max(...lons) + pad;
  return `${south},${west},${north},${east}`;
}

function buildingHeightM(tags: Record<string, string> | undefined): number {
  if (!tags) return DEFAULT_HEIGHT_M;
  const rawHeight = tags.height ?? tags["building:height"];
  if (rawHeight) {
    const meters = Number.parseFloat(rawHeight);
    if (Number.isFinite(meters) && meters > 0) return meters;
  }
  const levels = Number.parseFloat(tags["building:levels"] ?? "");
  if (Number.isFinite(levels) && levels > 0) return levels * METERS_PER_LEVEL;
  return DEFAULT_HEIGHT_M;
}

async function fetchOverpass(query: string): Promise<OverpassResponse> {
  let lastError: unknown;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`${endpoint} returned ${response.status}`);
      }
      return (await response.json()) as OverpassResponse;
    } catch (error) {
      lastError = error;
    } finally {
      window.clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Overpass request failed");
}

/**
 * One Overpass fetch per session for a small bbox around the start pose.
 * Failures are ignored so a down or rate-limited API never blocks the map.
 */
export function loadOsmBuildings(viewer: Viewer): Promise<number> {
  if (!sessionCache) {
    sessionCache = loadOsmBuildingsUncached(viewer).catch((error) => {
      console.warn("OSM buildings skipped:", error);
      return 0;
    });
  }
  return sessionCache;
}

async function loadOsmBuildingsUncached(viewer: Viewer): Promise<number> {
  const bbox = bboxAround([START, DOWNTOWN], BBOX_PAD_DEG);
  const query = `[out:json][timeout:10];way["building"](${bbox});out geom;`;
  const data = await fetchOverpass(query);
  const elements = data.elements ?? [];
  let count = 0;

  for (const element of elements) {
    const geom = element.geometry;
    if (!geom || geom.length < 3) continue;
    const lonLat: number[] = [];
    for (const point of geom) {
      lonLat.push(point.lon, point.lat);
    }
    const height = buildingHeightM(element.tags);
    viewer.entities.add({
      polygon: {
        hierarchy: Cartesian3.fromDegreesArray(lonLat),
        material: Color.fromCssColorString("#e6dccb").withAlpha(0.92),
        outline: true,
        outlineColor: Color.fromCssColorString("#5c5346").withAlpha(0.8),
        height: 0,
        heightReference: HeightReference.CLAMP_TO_GROUND,
        extrudedHeight: height,
        extrudedHeightReference: HeightReference.RELATIVE_TO_GROUND,
      },
    });
    count += 1;
  }

  return count;
}
