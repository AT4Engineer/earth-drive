import {
  BoundingSphere,
  Cartesian3,
  Cartographic,
  ComponentDatatype,
  Geometry,
  GeometryAttribute,
  GeometryAttributes,
  GeometryInstance,
  Material,
  MaterialAppearance,
  Primitive,
  ShadowMode,
  Ellipsoid,
  PrimitiveType,
  sampleTerrain,
  sampleTerrainMostDetailed,
  type Viewer,
} from "cesium";
import { START } from "../config";
import { type RoadGraph, type RoadWay } from "./RoadGraph";

const OVERLAY_SKIP = new Set(["service", "footway", "path", "steps", "cycleway"]);
/**
 * Lift above the sampled terrain surface. Small enough that the ribbon reads as
 * "on" the ground, large enough to win the depth test against a terrain LOD
 * that is a little coarser than the sampled one.
 */
export const ASPHALT_ABOVE_M = 0.5;
const LANE_WIDTH_M = 3.5;
const METERS_PER_DEG_LAT = 110540;
/** Densify ribbons so they follow terrain between sparse OSM nodes. */
const DENSIFY_M = 8;
/**
 * Fixed terrain level for road heights (~1 km tiles at 36°N). Sampling the
 * provider directly (not globe.getHeight, which returns whatever LOD happens
 * to be rendered at the moment, often a coarse level-6..10 tile tens of
 * meters off when the camera has not arrived yet) makes ribbon heights
 * deterministic and independent of where the camera is.
 */
const TERRAIN_LEVEL = 14;
const TERRAIN_FALLBACK_LEVEL = 11;
const SAMPLE_TIMEOUT_MS = 25000;
/** Height grid cell for the car's road-surface lookup (~11 m × 9 m). */
const GRID_DEG = 1e-4;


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

type LonLat = { lon: number; lat: number };

function metersPerDegLon(lat: number): number {
  return 111320 * Math.cos((lat * Math.PI) / 180);
}

/** Way vertices, de-duplicated and densified to DENSIFY_M spacing. */
function collectPoints(graph: RoadGraph, way: RoadWay): LonLat[] {
  const out: LonLat[] = [];
  for (const index of way.nodes) {
    const n = graph.nodes[index];
    if (!n) continue;
    const lon = n[0];
    const lat = n[1];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const prev = out[out.length - 1];
    if (prev) {
      const mx = metersPerDegLon(lat);
      const d = Math.hypot((lon - prev.lon) * mx, (lat - prev.lat) * METERS_PER_DEG_LAT);
      if (d < 0.5) continue;
      const steps = Math.floor(d / DENSIFY_M);
      for (let s = 1; s < steps; s += 1) {
        const t = s / steps;
        out.push({ lon: prev.lon + (lon - prev.lon) * t, lat: prev.lat + (lat - prev.lat) * t });
      }
    }
    out.push({ lon, lat });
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

async function sampleAtLevel(viewer: Viewer, cartos: Cartographic[], level: number): Promise<boolean> {
  try {
    const done = await timeoutMs(sampleTerrain(viewer.terrainProvider, level, cartos), SAMPLE_TIMEOUT_MS);
    return done !== undefined;
  } catch {
    return false;
  }
}

/**
 * Terrain heights for every point, sampled from the terrain provider at a
 * fixed level. Falls back to a coarser level, then to the rendered globe,
 * then to a reference height.
 */
async function heightsForPoints(
  viewer: Viewer,
  points: LonLat[],
  refine: boolean[],
): Promise<number[]> {
  if (points.length === 0) return [];
  const cartos = points.map((p) => Cartographic.fromDegrees(p.lon, p.lat, Number.NaN));
  await refineMostDetailed(viewer, cartos, refine);
  const provider = viewer.terrainProvider;
  const maxLevel =
    (provider.availability as unknown as { _maximumLevel?: number } | undefined)?._maximumLevel;
  const level = maxLevel !== undefined ? Math.min(TERRAIN_LEVEL, maxLevel) : TERRAIN_LEVEL;
  await sampleAtLevel(viewer, cartos.filter((c) => !Number.isFinite(c.height)), level);
  let missing = cartos.filter((c) => !Number.isFinite(c.height));
  if (missing.length > 0) {
    await sampleAtLevel(viewer, missing, TERRAIN_FALLBACK_LEVEL);
    missing = missing.filter((c) => !Number.isFinite(c.height));
  }
  for (const c of missing) {
    const h = viewer.scene.globe.getHeight(c);
    if (h !== undefined && Number.isFinite(h)) c.height = h;
  }
  const finite = cartos.map((c) => c.height).filter((h) => Number.isFinite(h)).sort((a, b) => a - b);
  const fallback = finite.length > 0 ? finite[Math.floor(finite.length / 2)]! : START.groundEllipsoidHeightM;
  return cartos.map((c) => (Number.isFinite(c.height) ? c.height : fallback));
}

/**
 * Interstates and trunks run through cuts and fills that only the provider's
 * finest levels resolve (I-26 near Johnson City sits ~8 m below the level-14
 * surface). Sample those ways at full detail; the requests stay along the
 * corridor, so this is a few dozen terrain tiles per road tile.
 */
async function refineMostDetailed(viewer: Viewer, cartos: Cartographic[], refine: boolean[]): Promise<void> {
  const subset = cartos.filter((_, i) => refine[i]);
  if (subset.length === 0) return;
  const work = subset.map((c) => Cartographic.clone(c));
  try {
    const done = await timeoutMs(sampleTerrainMostDetailed(viewer.terrainProvider, work), SAMPLE_TIMEOUT_MS);
    if (!done) return;
    for (let i = 0; i < subset.length; i += 1) {
      const h = work[i]!.height;
      if (Number.isFinite(h)) subset[i]!.height = h;
    }
  } catch {
    // Providers without availability (Terrarium) fall back to the fixed level.
  }
}

const REFINE_CLASSES = new Set(["motorway", "motorway_link", "trunk", "trunk_link"]);

function wantsMarkings(way: RoadWay): boolean {
  if (way.lanes >= 2) return true;
  const h = way.highway;
  return h === "motorway" || h === "trunk" || h.startsWith("primary") || h.startsWith("secondary");
}

function gridKey(lon: number, lat: number): number {
  const qx = Math.round(lon / GRID_DEG) + 2_000_000;
  const qy = Math.round(lat / GRID_DEG) + 1_000_000;
  return qy * 4_000_000 + qx;
}


export type RoadOverlayHandle = {
  count: number;
  /**
   * Top-of-deck ellipsoid height near lon/lat, if a road passes there. With
   * `near`, returns the deck closest to that height (bridge vs. underpass).
   */
  surfaceHeight: (lon: number, lat: number, near?: number) => number | undefined;
  /** Way decks: per-way sample points with deck heights (for GPS ribbon). */
  deckHeightForWay: (wayId: number, lon: number, lat: number) => number | undefined;
  destroy: () => void;
};

const CLASS_RANK: Record<string, number> = {
  motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2,
  motorway_link: 5, trunk_link: 4, primary_link: 3, secondary_link: 2, tertiary_link: 1,
};

/** One shared GLSL material: asphalt with lane markings, concrete sides. */
const ROAD_MATERIAL_SOURCE = `
// Cheap value noise (no dependency on optional czm_ noise builtins), returns -1..1.
float edHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float edNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  float a = edHash21(i);
  float b = edHash21(i + vec2(1.0, 0.0));
  float c = edHash21(i + vec2(0.0, 1.0));
  float d = edHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y) * 2.0 - 1.0;
}
float edLine(float u, float c, float hw, float aa) {
  return 1.0 - smoothstep(hw - aa, hw + aa, abs(u - c));
}
czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material material = czm_getDefaultMaterial(materialInput);
  vec2 st = materialInput.st;
  float code = floor(st.x / 1000.0);
  float u = st.x - code * 1000.0;
  float v = st.y;
  float n1 = edNoise(vec2(u, v) * 1.7) * 0.5 + 0.5;
  float n2 = edNoise(vec2(u * 0.11, v * 0.04)) * 0.5 + 0.5;
  if (code >= 98.0) {
    // Concrete curb, barrier and deck sides.
    vec3 c = vec3(0.52, 0.51, 0.49) * (0.85 + 0.25 * n1) * (0.9 + 0.15 * n2);
    material.diffuse = c;
    material.specular = 0.02;
    material.shininess = 6.0;
    return material;
  }
  float major = mod(code, 2.0);
  float rest = floor(code / 2.0);
  float oneway = mod(rest, 2.0);
  float lanes = max(1.0, floor(rest / 2.0));
  float W = lanes * 3.5 + 0.7;
  float aa = max(fwidth(u) * 1.2, 0.02);
  // Asphalt: dark aggregate, wear patches, tire tracks.
  vec3 asphalt = vec3(0.085, 0.087, 0.092) * (0.8 + 0.4 * n1) * (0.85 + 0.3 * n2);
  float laneU = mod(u - 0.35, 3.5);
  float track = (1.0 - smoothstep(0.25, 0.55, abs(laneU - 0.95))) + (1.0 - smoothstep(0.25, 0.55, abs(laneU - 2.55)));
  asphalt *= 1.0 - 0.12 * track * major;
  vec3 color = asphalt;
  float white = 0.0;
  float yellow = 0.0;
  float dash = step(fract(v / 12.0), 0.25);
  if (major > 0.5) {
    white = max(white, edLine(u, 0.35, 0.075, aa));
    if (oneway > 0.5) {
      white = max(white, edLine(u, W - 0.35, 0.075, aa));
      for (int k = 1; k < 8; k++) {
        if (float(k) >= lanes) break;
        white = max(white, edLine(u, 0.35 + float(k) * 3.5, 0.06, aa) * dash);
      }
    } else {
      white = max(white, edLine(u, W - 0.35, 0.075, aa));
      float c = W * 0.5;
      yellow = max(edLine(u, c - 0.17, 0.06, aa), edLine(u, c + 0.17, 0.06, aa));
      float per = floor(lanes / 2.0);
      for (int k = 1; k < 4; k++) {
        if (float(k) >= per) break;
        white = max(white, edLine(u, c - float(k) * 3.5, 0.06, aa) * dash);
        white = max(white, edLine(u, c + float(k) * 3.5, 0.06, aa) * dash);
      }
    }
  } else if (oneway < 0.5 && lanes >= 2.0) {
    float c = W * 0.5;
    yellow = edLine(u, c, 0.06, aa) * step(fract(v / 12.0), 0.3);
  }
  float paintWear = 0.75 + 0.25 * n1;
  color = mix(color, vec3(0.86, 0.86, 0.84) * paintWear, white);
  color = mix(color, vec3(0.85, 0.66, 0.12) * paintWear, yellow);
  material.diffuse = color;
  material.specular = 0.04 + 0.05 * max(white, yellow);
  material.shininess = 12.0;
  return material;
}
`;

let sharedAppearance: MaterialAppearance | undefined;
function roadAppearance(): MaterialAppearance {
  if (!sharedAppearance) {
    sharedAppearance = new MaterialAppearance({
      material: new Material({ fabric: { source: ROAD_MATERIAL_SOURCE }, translucent: false }),
      materialSupport: MaterialAppearance.MaterialSupport.TEXTURED,
      translucent: false,
      faceForward: true,
      flat: false,
    });
  }
  return sharedAppearance;
}

type HeightCell = number[];

/**
 * Raised 3D road meshes per road tile: an asphalt deck with procedural lane
 * markings, thickness skirts (curbs/embankment edges), and bridges at their
 * real height (deck interpolated between abutments, never below a clearance
 * over the ground for layered overpasses) with concrete parapets.
 */
export async function addRoadOverlay(viewer: Viewer, graph: RoadGraph): Promise<RoadOverlayHandle> {
  type Planned = { way: RoadWay; points: LonLat[] };
  const planned: Planned[] = [];
  const allPoints: LonLat[] = [];
  const refine: boolean[] = [];
  for (const way of graph.ways) {
    if (OVERLAY_SKIP.has(way.highway)) continue;
    const points = collectPoints(graph, way);
    if (points.length < 2) continue;
    planned.push({ way, points });
    allPoints.push(...points);
    const major = REFINE_CLASSES.has(way.highway) || Boolean(way.bridge);
    for (let i = 0; i < points.length; i += 1) refine.push(major);
  }

  const heights = await heightsForPoints(viewer, allPoints, refine);
  const grid = new Map<number, HeightCell>();
  const wayDecks = new Map<number, { lon: number[]; lat: number[]; h: number[] }>();

  const positions: number[] = [];
  const normals: number[] = [];
  const sts: number[] = [];
  const indices: number[] = [];
  const scratch = new Cartesian3();
  const nScratch = new Cartesian3();
  const ellipsoid = Ellipsoid.WGS84;
  let count = 0;
  let cursor = 0;

  const pushVertex = (lon: number, lat: number, h: number, normal: Cartesian3, s: number, t: number): number => {
    Cartesian3.fromDegrees(lon, lat, h, ellipsoid, scratch);
    positions.push(scratch.x, scratch.y, scratch.z);
    normals.push(normal.x, normal.y, normal.z);
    sts.push(s, t);
    return positions.length / 3 - 1;
  };

  for (const { way, points } of planned) {
    const hs = heights.slice(cursor, cursor + points.length);
    cursor += points.length;
    const n = points.length;
    // Along-road distances.
    const along: number[] = [0];
    for (let i = 1; i < n; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      along.push(along[i - 1]! + Math.hypot((b.lon - a.lon) * metersPerDegLon(b.lat), (b.lat - a.lat) * METERS_PER_DEG_LAT));
    }
    const L = along[n - 1]! || 1;
    const isBridge = Boolean(way.bridge) || (way.layer ?? 0) > 0;
    const isTunnel = Boolean(way.tunnel);
    const rank = CLASS_RANK[way.highway] ?? 0;
    const deck: number[] = new Array(n);
    for (let i = 0; i < n; i += 1) {
      let h = hs[i]!;
      if ((isBridge || isTunnel) && n > 2) {
        const t = along[i]! / L;
        const lerp = hs[0]! + (hs[n - 1]! - hs[0]!) * t;
        if (isTunnel) h = lerp;
        else {
          const ramp = Math.min(1, along[i]! / 40, (L - along[i]!) / 40);
          const clearance = Math.max(0, way.layer ?? 1) > 0 ? 5.8 * Math.max(1, way.layer ?? 1) : 0;
          h = Math.max(lerp, hs[i]! + clearance * ramp);
        }
      }
      deck[i] = h + ASPHALT_ABOVE_M + rank * 0.03;
    }
    // Car-surface lookups.
    const rec = { lon: [] as number[], lat: [] as number[], h: [] as number[] };
    for (let i = 0; i < n; i += 1) {
      const p = points[i]!;
      const key = gridKey(p.lon, p.lat);
      const cell = grid.get(key);
      if (cell) cell.push(deck[i]!);
      else grid.set(key, [deck[i]!]);
      rec.lon.push(p.lon);
      rec.lat.push(p.lat);
      rec.h.push(deck[i]!);
    }
    wayDecks.set(way.id, rec);
    count += 1;
    if (isTunnel) continue;

    const rawW = Math.min(30, widthMeters(way));
    const lanes = Math.max(1, Math.min(8, Math.round((rawW - 0.7) / 3.5)));
    const W = lanes * 3.5 + 0.7;
    const half = W / 2;
    const major = wantsMarkings(way) ? 1 : 0;
    const oneway = way.oneway === 1 ? 1 : 0;
    const code = (lanes * 2 + oneway) * 2 + major;
    const thick = isBridge ? 1.6 : 0.9;
    const parapet = isBridge ? 1.0 : 0;
    const prev = { L: -1, R: -1, Lb: -1, Rb: -1, Lp: -1, Rp: -1, Lpo: -1, Rpo: -1, Lpb: -1, Rpb: -1 };
    for (let i = 0; i < n; i += 1) {
      const p = points[i]!;
      const a = points[Math.max(0, i - 1)]!;
      const b = points[Math.min(n - 1, i + 1)]!;
      const mx = metersPerDegLon(p.lat);
      let dx = (b.lon - a.lon) * mx;
      let dy = (b.lat - a.lat) * METERS_PER_DEG_LAT;
      const len = Math.hypot(dx, dy) || 1;
      dx /= len;
      dy /= len;
      const ox = (-dy * half) / mx;
      const oy = (dx * half) / METERS_PER_DEG_LAT;
      const h = deck[i]!;
      const up = ellipsoid.geodeticSurfaceNormal(Cartesian3.fromDegrees(p.lon, p.lat, 0, ellipsoid, nScratch), new Cartesian3());
      // Outward horizontal normals for the skirts (ECEF from local east/north).
      const east = Cartesian3.normalize(Cartesian3.cross(Cartesian3.UNIT_Z, up, new Cartesian3()), new Cartesian3());
      const north = Cartesian3.cross(up, east, new Cartesian3());
      const leftN = Cartesian3.add(
        Cartesian3.multiplyByScalar(east, -dy, new Cartesian3()),
        Cartesian3.multiplyByScalar(north, dx, new Cartesian3()),
        new Cartesian3(),
      );
      const rightN = Cartesian3.negate(leftN, new Cartesian3());
      const t = along[i]!;
      const L0 = pushVertex(p.lon + ox, p.lat + oy, h, up, code * 1000, t);
      const R0 = pushVertex(p.lon - ox, p.lat - oy, h, up, code * 1000 + W, t);
      const Lb = pushVertex(p.lon + ox, p.lat + oy, h - thick, leftN, 98000, t);
      const Rb = pushVertex(p.lon - ox, p.lat - oy, h - thick, rightN, 98000 + 2, t);
      const Lt = pushVertex(p.lon + ox, p.lat + oy, h, leftN, 98000 + 1, t);
      const Rt = pushVertex(p.lon - ox, p.lat - oy, h, rightN, 98000 + 3, t);
      let Lp = -1, Rp = -1, Lpo = -1, Rpo = -1, Lpb = -1, Rpb = -1;
      if (parapet > 0) {
        const ix = (-dy * (half - 0.3)) / mx;
        const iy = (dx * (half - 0.3)) / METERS_PER_DEG_LAT;
        Lp = pushVertex(p.lon + ix, p.lat + iy, h + parapet, up, 98000 + 4, t);
        Rp = pushVertex(p.lon - ix, p.lat - iy, h + parapet, up, 98000 + 5, t);
        Lpb = pushVertex(p.lon + ix, p.lat + iy, h, rightN, 98000 + 6, t);
        Rpb = pushVertex(p.lon - ix, p.lat - iy, h, leftN, 98000 + 7, t);
        Lpo = pushVertex(p.lon + ox, p.lat + oy, h + parapet, leftN, 98000 + 8, t);
        Rpo = pushVertex(p.lon - ox, p.lat - oy, h + parapet, rightN, 98000 + 9, t);
      }
      if (i > 0) {
        indices.push(prev.L, prev.R, L0, L0, prev.R, R0);
        indices.push(prev.Lb, prev.Lp >= 0 ? prev.Lpo : prev.L + 4, Lb, Lb, prev.Lp >= 0 ? prev.Lpo : prev.L + 4, Lp >= 0 ? Lpo : Lt);
        indices.push(prev.Rb, prev.Rp >= 0 ? prev.Rpo : prev.R + 4, Rb, Rb, prev.Rp >= 0 ? prev.Rpo : prev.R + 4, Rp >= 0 ? Rpo : Rt);
        if (Lp >= 0 && prev.Lp >= 0) {
          indices.push(prev.Lp, prev.Lpo, Lp, Lp, prev.Lpo, Lpo);
          indices.push(prev.Rp, prev.Rpo, Rp, Rp, prev.Rpo, Rpo);
          indices.push(prev.Lpb, prev.Lp, Lpb, Lpb, prev.Lp, Lp);
          indices.push(prev.Rpb, prev.Rp, Rpb, Rpb, prev.Rp, Rp);
        }
      }
      prev.L = L0; prev.R = R0; prev.Lb = Lb; prev.Rb = Rb;
      prev.Lp = Lp; prev.Rp = Rp; prev.Lpo = Lpo; prev.Rpo = Rpo; prev.Lpb = Lpb; prev.Rpb = Rpb;
    }
  }

  let mesh: Primitive | undefined;
  if (indices.length > 0) {
    const pos = new Float64Array(positions);
    const geometry = new Geometry({
      attributes: {
        position: new GeometryAttribute({ componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: pos }),
        normal: new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 3, values: new Float32Array(normals) }),
        st: new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: new Float32Array(sts) }),
      } as unknown as GeometryAttributes,
      indices: pos.length / 3 > 65535 ? new Uint32Array(indices) : new Uint16Array(indices),
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: BoundingSphere.fromVertices(positions),
    });
    mesh = new Primitive({
      geometryInstances: new GeometryInstance({ geometry }),
      appearance: roadAppearance(),
      asynchronous: false,
      compressVertices: false,
      allowPicking: false,
      shadows: ShadowMode.RECEIVE_ONLY,
    });
    viewer.scene.primitives.add(mesh);
  }

  const surfaceHeight = (lon: number, lat: number, near?: number): number | undefined => {
    let best: number | undefined;
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const cell = grid.get(gridKey(lon + dx * GRID_DEG, lat + dy * GRID_DEG));
        if (!cell) continue;
        for (const h of cell) {
          if (best === undefined) best = h;
          else if (near !== undefined) {
            if (Math.abs(h - near) < Math.abs(best - near)) best = h;
          } else if (h > best) best = h;
        }
      }
      if (best !== undefined && dy === 0 && near === undefined) {
        // keep scanning for a higher deck nearby
      }
    }
    return best;
  };

  const deckHeightForWay = (wayId: number, lon: number, lat: number): number | undefined => {
    const rec = wayDecks.get(wayId);
    if (!rec) return undefined;
    let bestD = Infinity;
    let bestH: number | undefined;
    for (let i = 0; i < rec.lon.length; i += 1) {
      const d = (rec.lon[i]! - lon) ** 2 + (rec.lat[i]! - lat) ** 2;
      if (d < bestD) {
        bestD = d;
        bestH = rec.h[i];
      }
    }
    return bestH;
  };

  return {
    count,
    surfaceHeight,
    deckHeightForWay,
    destroy: () => {
      if (mesh) viewer.scene.primitives.remove(mesh);
    },
  };
}
