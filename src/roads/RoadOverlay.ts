import {
  Cartesian3,
  Cartographic,
  Color,
  CornerType,
  PolylineDashMaterialProperty,
  sampleTerrainMostDetailed,
  type Entity,
  type Viewer,
} from "cesium";
import { START } from "../config";
import { type RoadGraph, type RoadWay } from "./RoadGraph";

const OVERLAY_SKIP = new Set(["service", "footway", "path", "steps", "cycleway"]);
/** Small lift so ribbons sit on the terrain skin without floating. */
const ASPHALT_ABOVE_M = 1.5;
const MARKING_ABOVE_M = 1.85;
const LANE_WIDTH_M = 3.5;
const METERS_PER_DEG_LAT = 110540;
const SAMPLE_SPACING_M = 10;
const HEIGHT_BATCH = 256;

const ASPHALT = Color.fromCssColorString("#2a2c31");
const MARK_YELLOW = Color.fromCssColorString("#f0d24b").withAlpha(0.95);
const MARK_WHITE = Color.fromCssColorString("#f3f6fa").withAlpha(0.9);

export function widthMeters(way: RoadWay): number {
  if (way.lanes && way.lanes > 0) return way.lanes * LANE_WIDTH_M + 0.7;
  const h = way.highway;
  if (h === "motorway" || h === "motorway_link") return 4 * LANE_WIDTH_M + 0.8;
  if (h === "trunk" || h === "trunk_link") return 3 * LANE_WIDTH_M + 0.7;
  if (h.startsWith("primary")) return 2 * LANE_WIDTH_M + 0.8;
  if (h.startsWith("secondary")) return 2 * LANE_WIDTH_M + 0.5;
  if (h.startsWith("tertiary")) return 2 * LANE_WIDTH_M + 0.3;
  if (h === "living_street" || h === "service") return 4.5;
  return 6.4;
}

async function referenceHeight(viewer: Viewer, graph: RoadGraph): Promise<number> {
  const pending: Cartographic[] = [];
  const step = Math.max(1, Math.floor(Math.max(graph.nodes.length, 1) / 12));
  const fromGlobe: number[] = [];
  for (let i = 0; i < graph.nodes.length; i += step) {
    const n = graph.nodes[i];
    if (!n) continue;
    const carto = Cartographic.fromDegrees(n[0], n[1]);
    const h = viewer.scene.globe.getHeight(carto);
    if (h !== undefined && Number.isFinite(h)) fromGlobe.push(h);
    else if (pending.length < 8) pending.push(carto);
  }
  if (fromGlobe.length < 4 && pending.length > 0) {
    try {
      const detailed = await Promise.race([
        sampleTerrainMostDetailed(viewer.terrainProvider, pending),
        new Promise<undefined>((resolve) => {
          setTimeout(resolve, 2500);
        }),
      ]);
      if (detailed) {
        for (const c of detailed) {
          if (c && Number.isFinite(c.height)) fromGlobe.push(c.height);
        }
      }
    } catch {
      // Terrarium / custom terrain may not implement this.
    }
  }
  if (fromGlobe.length === 0) return START.groundEllipsoidHeightM;
  fromGlobe.sort((a, b) => a - b);
  return fromGlobe[Math.floor(fromGlobe.length / 2)]!;
}

type LonLat = { lon: number; lat: number };

function median(values: number[]): number | undefined {
  const v = values.filter((h) => Number.isFinite(h)).sort((a, b) => a - b);
  if (v.length === 0) return undefined;
  return v[Math.floor(v.length / 2)];
}

/** Drop height outliers so a mixed coarse/fine sample cannot form a sky-filling plane. */
function sanitizeSamples(samples: Sample[], tileMedian: number): Sample[] {
  const mid = median(samples.map((s) => s.h)) ?? tileMedian;
  return samples.map((s) => ({
    ...s,
    h: Math.abs(s.h - mid) > 20 ? mid : s.h,
  }));
}

type Sample = { lon: number; lat: number; h: number };

function collectPoints(graph: RoadGraph, way: RoadWay): LonLat[] {
  const out: LonLat[] = [];
  let lastLon = Number.NaN;
  let lastLat = Number.NaN;
  for (const index of way.nodes) {
    const n = graph.nodes[index];
    if (!n) continue;
    const lon = n[0];
    const lat = n[1];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    if (
      out.length > 0 &&
      Math.abs(lon - lastLon) * 111320 < SAMPLE_SPACING_M &&
      Math.abs(lat - lastLat) * METERS_PER_DEG_LAT < SAMPLE_SPACING_M
    ) {
      continue;
    }
    out.push({ lon, lat });
    lastLon = lon;
    lastLat = lat;
  }
  return out;
}

function timeoutMs<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      setTimeout(resolve, ms);
    }),
  ]);
}

async function heightsForPoints(
  viewer: Viewer,
  points: LonLat[],
  fallback: number,
): Promise<number[]> {
  if (points.length === 0) return [];
  const cartos = points.map((p) => Cartographic.fromDegrees(p.lon, p.lat));
  const out: (number | undefined)[] = cartos.map((c) => {
    const h = viewer.scene.globe.getHeight(c);
    return h !== undefined && Number.isFinite(h) ? h : undefined;
  });
  const missing: number[] = [];
  for (let i = 0; i < out.length; i += 1) {
    if (out[i] === undefined) missing.push(i);
  }
  // Only fill gaps. Sampling every vertex through the terrain provider can
  // hang the main thread for minutes on a 5×5 ring of city tiles.
  if (missing.length > 0) {
    try {
      for (let start = 0; start < missing.length; start += HEIGHT_BATCH) {
        const idx = missing.slice(start, start + HEIGHT_BATCH);
        const slice = idx.map((i) => Cartographic.clone(cartos[i]!));
        const detailed = await timeoutMs(sampleTerrainMostDetailed(viewer.terrainProvider, slice), 2000);
        if (!detailed) break;
        for (let i = 0; i < detailed.length; i += 1) {
          const d = detailed[i];
          if (d && Number.isFinite(d.height)) out[idx[i]!] = d.height;
        }
      }
    } catch {
      // Keep globe.getHeight / fallback values.
    }
  }
  return out.map((h) => (h !== undefined ? h : fallback));
}


function wantsMarkings(way: RoadWay): boolean {
  if (way.lanes >= 2) return true;
  const h = way.highway;
  return (
    h === "motorway" ||
    h === "trunk" ||
    h.startsWith("primary") ||
    h.startsWith("secondary")
  );
}

/**
 * Ground-hugging asphalt ribbons (width from lanes/class) with cheap center
 * lane markings on major roads. Heights are sampled from the active terrain
 * provider. Ribbons are PolylineVolume meshes built on the main thread so a
 * failed Cesium worker cannot leave a ready Primitive with no mesh.
 */
export type RoadOverlayHandle = {
  count: number;
  destroy: () => void;
};

export async function addRoadOverlay(viewer: Viewer, graph: RoadGraph): Promise<RoadOverlayHandle> {
  const addedEntities: Entity[] = [];
  let count = 0;

  const fallback = await referenceHeight(viewer, graph);

  type Planned = { way: RoadWay; points: LonLat[] };
  const planned: Planned[] = [];
  const allPoints: LonLat[] = [];
  for (const way of graph.ways) {
    if (OVERLAY_SKIP.has(way.highway)) continue;
    const points = collectPoints(graph, way);
    if (points.length < 2) continue;
    planned.push({ way, points });
    allPoints.push(...points);
  }

  const heights = await heightsForPoints(viewer, allPoints, fallback);
  let cursor = 0;

  for (let p = 0; p < planned.length; p += 1) {
    if (p > 0 && p % 80 === 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
    const { way, points } = planned[p]!;
    const asphalt: Sample[] = sanitizeSamples(
      points.map((pt) => ({
        lon: pt.lon,
        lat: pt.lat,
        h: (heights[cursor++] ?? fallback) + ASPHALT_ABOVE_M,
      })),
      fallback + ASPHALT_ABOVE_M,
    );
    if (asphalt.length < 2) continue;
    const midH = asphalt[Math.floor(asphalt.length / 2)]!.h;
    const width = Math.min(30, widthMeters(way));
    const flat = Cartesian3.fromDegreesArray(asphalt.flatMap((s) => [s.lon, s.lat]));
    try {
      addedEntities.push(
        viewer.entities.add({
          corridor: {
            positions: flat,
            width,
            height: midH,
            extrudedHeight: midH + 0.4,
            material: ASPHALT,
            cornerType: CornerType.BEVELED,
          },
        }),
      );
      count += 1;
    } catch {
      continue;
    }

    if (!wantsMarkings(way)) continue;
    const mark: Sample[] = asphalt.map((s) => ({
      ...s,
      h: s.h - ASPHALT_ABOVE_M + MARKING_ABOVE_M,
    }));
    if (mark.length < 2) continue;
    const positions = mark.map((s) => Cartesian3.fromDegrees(s.lon, s.lat, s.h));
    const oneway = way.oneway === 1;
    try {
      addedEntities.push(
        viewer.entities.add({
          polyline: {
            positions,
            width: oneway ? 1.8 : 2.2,
            material: new PolylineDashMaterialProperty({
              color: oneway ? MARK_WHITE : MARK_YELLOW,
              gapColor: Color.TRANSPARENT,
              dashLength: oneway ? 18 : 22,
            }),
            clampToGround: false,
          },
        }),
      );
    } catch {
      continue;
    }
  }

  return {
    count,
    destroy: () => {
      for (const ent of addedEntities) {
        try {
          viewer.entities.remove(ent);
        } catch {
          // already removed
        }
      }
    },
  };
}
