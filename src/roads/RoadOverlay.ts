import {
  Cartesian3,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  GeometryInstance,
  Material,
  PerInstanceColorAppearance,
  PolygonGeometry,
  PolygonHierarchy,
  PolylineCollection,
  Primitive,
  sampleTerrainMostDetailed,
  type Viewer,
} from "cesium";
import { START } from "../config";
import { type RoadGraph, type RoadWay } from "./RoadGraph";

const OVERLAY_SKIP = new Set(["service", "footway", "path", "steps", "cycleway"]);
const ASPHALT_ABOVE_M = 0.95;
const MARKING_ABOVE_M = 1.15;
const LANE_WIDTH_M = 3.5;
const METERS_PER_DEG_LAT = 110540;

const ASPHALT = Color.fromCssColorString("#2a2b2e").withAlpha(0.9);
const MARK_YELLOW = Color.fromCssColorString("#f0d24b").withAlpha(0.95);
const MARK_WHITE = Color.fromCssColorString("#f3f6fa").withAlpha(0.9);

function metersPerDegLon(lat: number): number {
  return 111320 * Math.cos((lat * Math.PI) / 180);
}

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
  const samples: number[] = [];
  const pending: Cartographic[] = [];
  const step = Math.max(1, Math.floor(Math.max(graph.nodes.length, 1) / 12));
  for (let i = 0; i < graph.nodes.length; i += step) {
    const n = graph.nodes[i];
    if (!n) continue;
    const carto = Cartographic.fromDegrees(n[0], n[1]);
    const h = viewer.scene.globe.getHeight(carto);
    if (h !== undefined && Number.isFinite(h)) samples.push(h);
    else if (pending.length < 8) pending.push(carto);
  }
  if (samples.length < 4 && pending.length > 0) {
    try {
      const detailed = await Promise.race([
        sampleTerrainMostDetailed(viewer.terrainProvider, pending),
        new Promise<undefined>((resolve) => {
          setTimeout(resolve, 2500);
        }),
      ]);
      if (detailed) {
        for (const c of detailed) {
          if (c && Number.isFinite(c.height)) samples.push(c.height);
        }
      }
    } catch {
      // Terrarium / custom terrain may not implement this.
    }
  }
  if (samples.length === 0) return START.groundEllipsoidHeightM;
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)]!;
}

function heightAt(
  viewer: Viewer,
  lon: number,
  lat: number,
  extra: number,
  fallback: number,
): number {
  const carto = Cartographic.fromDegrees(lon, lat);
  const sampled = viewer.scene.globe.getHeight(carto);
  return (sampled !== undefined && Number.isFinite(sampled) ? sampled : fallback) + extra;
}

type Sample = { lon: number; lat: number; h: number };

function samplesFor(
  viewer: Viewer,
  graph: RoadGraph,
  way: RoadWay,
  extraH: number,
  fallback: number,
): Sample[] {
  const out: Sample[] = [];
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
      Math.abs(lon - lastLon) * 111320 < 12 &&
      Math.abs(lat - lastLat) * METERS_PER_DEG_LAT < 12
    ) {
      continue;
    }
    out.push({ lon, lat, h: heightAt(viewer, lon, lat, extraH, fallback) });
    lastLon = lon;
    lastLat = lat;
  }
  return out;
}

function offsetPoint(s: Sample, eastM: number, northM: number): Cartesian3 {
  const mx = metersPerDegLon(s.lat);
  return Cartesian3.fromDegrees(s.lon + eastM / mx, s.lat + northM / METERS_PER_DEG_LAT, s.h);
}

function ribbonHierarchy(samples: Sample[], halfWidth: number): PolygonHierarchy | undefined {
  if (samples.length < 2) return undefined;
  const left: Cartesian3[] = [];
  const right: Cartesian3[] = [];
  for (let i = 0; i < samples.length; i += 1) {
    const prev = samples[Math.max(0, i - 1)]!;
    const next = samples[Math.min(samples.length - 1, i + 1)]!;
    const mx = metersPerDegLon(samples[i]!.lat);
    const e = (next.lon - prev.lon) * mx;
    const n = (next.lat - prev.lat) * METERS_PER_DEG_LAT;
    const len = Math.hypot(e, n);
    if (len < 1e-4) continue;
    const ue = e / len;
    const un = n / len;
    // Perpendicular (left of travel direction).
    left.push(offsetPoint(samples[i]!, -un * halfWidth, ue * halfWidth));
    right.push(offsetPoint(samples[i]!, un * halfWidth, -ue * halfWidth));
  }
  if (left.length < 2) return undefined;
  return new PolygonHierarchy([...left, ...right.reverse()]);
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
 * provider — no GroundPrimitive, which crashes under SwiftShader.
 */
export type RoadOverlayHandle = {
  count: number;
  destroy: () => void;
};

export async function addRoadOverlay(viewer: Viewer, graph: RoadGraph): Promise<RoadOverlayHandle> {
  const instances: GeometryInstance[] = [];
  const markings = new PolylineCollection();
  let count = 0;

  const fallback = await referenceHeight(viewer, graph);
  let processed = 0;
  for (const way of graph.ways) {
    processed += 1;
    if (processed % 80 === 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
    if (OVERLAY_SKIP.has(way.highway)) continue;
    const asphalt = samplesFor(viewer, graph, way, ASPHALT_ABOVE_M, fallback);
    const hierarchy = ribbonHierarchy(asphalt, Math.min(30, widthMeters(way)) * 0.5);
    if (!hierarchy) continue;
    try {
      instances.push(
        new GeometryInstance({
          geometry: new PolygonGeometry({
            polygonHierarchy: hierarchy,
            perPositionHeight: true,
            vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT,
          }),
          attributes: {
            color: ColorGeometryInstanceAttribute.fromColor(ASPHALT),
          },
        }),
      );
      count += 1;
    } catch {
      continue;
    }

    if (!wantsMarkings(way)) continue;
    const mark = samplesFor(viewer, graph, way, MARKING_ABOVE_M, fallback);
    if (mark.length < 2) continue;
    const positions = mark.map((s) => Cartesian3.fromDegrees(s.lon, s.lat, s.h));
    const oneway = way.oneway === 1;
    markings.add({
      positions,
      width: oneway ? 1.6 : 2,
      material: Material.fromType("PolylineDash", {
        color: oneway ? MARK_WHITE : MARK_YELLOW,
        gapColor: Color.TRANSPARENT,
        dashLength: oneway ? 18 : 22,
      }),
    });
  }

  const added: { destroy?: () => void }[] = [];
  if (instances.length > 0) {
    const primitive = viewer.scene.primitives.add(
      new Primitive({
        geometryInstances: instances,
        appearance: new PerInstanceColorAppearance({
          closed: false,
          translucent: true,
          flat: true,
          renderState: {
            depthTest: { enabled: true },
            polygonOffset: { enabled: true, factor: 1, units: 1 },
          },
        }),
        asynchronous: true,
        releaseGeometryInstances: true,
      }),
    );
    added.push(primitive);
  }
  const marks = viewer.scene.primitives.add(markings);
  added.push(marks);

  return {
    count,
    destroy: () => {
      for (const p of added) {
        try {
          viewer.scene.primitives.remove(p);
          p.destroy?.();
        } catch {
          // already removed
        }
      }
    },
  };
}
