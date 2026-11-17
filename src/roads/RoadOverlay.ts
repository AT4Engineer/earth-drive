import {
  Cartesian3,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  Credit,
  GeometryInstance,
  Material,
  PerInstanceColorAppearance,
  PolygonGeometry,
  PolygonHierarchy,
  PolylineCollection,
  Primitive,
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

function heightAt(viewer: Viewer, lon: number, lat: number, extra: number): number {
  const carto = Cartographic.fromDegrees(lon, lat);
  const sampled = viewer.scene.globe.getHeight(carto);
  return (sampled !== undefined && Number.isFinite(sampled)
    ? sampled
    : START.groundEllipsoidHeightM) + extra;
}

type Sample = { lon: number; lat: number; h: number };

function samplesFor(
  viewer: Viewer,
  graph: RoadGraph,
  way: RoadWay,
  extraH: number,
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
      Math.abs(lon - lastLon) * 111320 < 1.6 &&
      Math.abs(lat - lastLat) * METERS_PER_DEG_LAT < 1.6
    ) {
      continue;
    }
    out.push({ lon, lat, h: heightAt(viewer, lon, lat, extraH) });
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
export async function addRoadOverlay(viewer: Viewer, graph: RoadGraph): Promise<number> {
  const instances: GeometryInstance[] = [];
  const markings = new PolylineCollection();
  let count = 0;

  for (const way of graph.ways) {
    if (OVERLAY_SKIP.has(way.highway)) continue;
    const asphalt = samplesFor(viewer, graph, way, ASPHALT_ABOVE_M);
    const hierarchy = ribbonHierarchy(asphalt, widthMeters(way) * 0.5);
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
    const mark = samplesFor(viewer, graph, way, MARKING_ABOVE_M);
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

  if (instances.length > 0) {
    viewer.scene.primitives.add(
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
  }
  viewer.scene.primitives.add(markings);

  viewer.creditDisplay.addStaticCredit(
    new Credit("Road data © OpenStreetMap contributors (ODbL)", true),
  );
  return count;
}
