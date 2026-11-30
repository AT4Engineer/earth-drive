import {
  BoundingSphere,
  type Cesium3DTileset,
  ClippingPolygon,
  ClippingPolygonCollection,
  BoxGeometry,
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  ComponentDatatype,
  CylinderGeometry,
  Ellipsoid,
  EllipsoidGeometry,
  Geometry,
  GeometryAttribute,
  type GeometryAttributes,
  GeometryInstance,
  Material,
  MaterialAppearance,
  Matrix3,
  Matrix4,
  PerInstanceColorAppearance,
  PolygonPipeline,
  Primitive,
  PrimitiveType,
  ShadowMode,
  Transforms,
  type Viewer,
} from "cesium";
import { DETAIL_SHADER } from "./shader";

/**
 * Kingsport, TN street-level detail layer: real-width textured roads with
 * lane paint, curbs and sidewalks, junction pads, crosswalks, extruded
 * buildings with facades, and instanced street furniture/trees, streamed in
 * 250 m cells around the car from a small committed bundle
 * (public/data/kingsport, built by scripts/build-kingsport.mjs).
 */

type Manifest = {
  s: number; w: number; n: number; e: number;
  dLat: number; dLon: number; mLon: number;
  gridN: number; gridS: number; q: number;
  cells: [number, number][];
};
type RoadRec = [number, number, number, number, number, number[], string, number[] | 0];
type CellData = {
  o: [number, number];
  g: string;
  r: RoadRec[];
  j: [number, number, number][];
  x: [number, number, number, number][];
  b: [number, [number, number][] | number, number[]][] | [number, number, number[]][];
  p: number[][];
  k: number[][];
};
type Cell = {
  key: string;
  cx: number;
  cy: number;
  lon: number;
  lat: number;
  state: "loading" | "ready" | "failed";
  prims: Primitive[];
  props: Primitive[];
  lampsNight?: Primitive;
  /** Calibrated ground (ellipsoid m) at lon/lat inside this cell. */
  groundAt?: (lon: number, lat: number) => number;
};

const M_LAT = 110540;
const CLIP_MAX_M = 340; // Google mesh hidden within this radius of the car
const LIFT = 0.22; // road deck above the calibrated ground
const LOAD_RADIUS_M = 560;
const DROP_RADIUS_M = 800;
const PROPS_RADIUS_M = 250;
const ROAD_CLASS_MAJOR = new Set([1, 2, 3, 4, 11, 12, 13, 14]);

let sharedMaterial: Material | undefined;
function detailMaterial(): Material {
  if (!sharedMaterial) {
    sharedMaterial = new Material({
      fabric: {
        uniforms: {
          asphaltTex: "/textures/asphalt_color.jpg",
          concreteTex: "/textures/concrete_color.jpg",
          brickTex: "/textures/brick_color.jpg",
          blockTex: "/textures/block_color.jpg",
          grassTex: "/textures/grass_color.jpg",
          u_night: 0,
        },
        source: DETAIL_SHADER,
      },
      translucent: false,
    });
  }
  return sharedMaterial;
}
let sharedAppearance: MaterialAppearance | undefined;
function detailAppearance(): MaterialAppearance {
  if (!sharedAppearance) {
    sharedAppearance = new MaterialAppearance({
      material: detailMaterial(),
      materialSupport: MaterialAppearance.MaterialSupport.TEXTURED,
      translucent: false,
      faceForward: true,
      flat: false,
      // Decal-style depth pull: move each vertex toward the eye along its
      // view ray (no screen-space shift) by 3.5% of distance, capped at
      // 1.5 m, so the detail layer wins over the coarse photogrammetry
      // surface it sits on without floating visibly.
      vertexShaderSource: `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec2 st;
in float batchId;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec2 v_st;
void main()
{
    vec4 p = czm_computePosition();
    vec4 pe = czm_modelViewRelativeToEye * p;
    v_positionEC = pe.xyz;
    v_normalEC = czm_normal * normal;
    v_st = st;
    float d = length(pe.xyz);
    // No pull in orthographic passes (scene.sampleHeight / car probes),
    // so height picks see the true deck height.
    float pull = czm_orthographicIn3D > 0.5 ? 0.0 : min(0.035 * d, 1.5);
    pe.xyz *= max(0.0, 1.0 - pull / max(d, 0.01));
    gl_Position = czm_projection * pe;
}
`,
      renderState: {
        // Win the depth test against Google's mesh where they nearly coincide.
        polygonOffset: { enabled: true, factor: -2.0, units: -4.0 },
      },
    });
  }
  return sharedAppearance;
}

/** Mesh accumulator: ECEF positions, normals, st (code * 100 + u, v). */
class Mesh {
  pos: number[] = [];
  nrm: number[] = [];
  st: number[] = [];
  idx: number[] = [];
  private readonly c = new Cartesian3();
  private readonly n = new Cartesian3();
  constructor(private readonly toEcef: (x: number, y: number, z: number, out: Cartesian3) => Cartesian3, private readonly up: (x: number, y: number, out: Cartesian3) => Cartesian3) {}
  /** Vertex at local (x east, y north, z ellipsoid height); normal given in local ENU. */
  v(x: number, y: number, z: number, nx: number, ny: number, nz: number, s: number, t: number): number {
    const p = this.toEcef(x, y, z, this.c);
    this.pos.push(p.x, p.y, p.z);
    // ENU -> ECEF normal via the cell frame (cells are 250 m; frame is constant).
    const n = this.up(nx, ny, this.n);
    this.nrm.push(n.x, n.y, n.z);
    void nz;
    this.st.push(s, t);
    return this.pos.length / 3 - 1;
  }
  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }
  build(shadows: ShadowMode, pick: boolean): Primitive | undefined {
    if (this.idx.length === 0) return undefined;
    // One NaN vertex poisons the bounding sphere and the whole cell is culled:
    // drop triangles that touch a non-finite vertex.
    const bad = (i: number) => !Number.isFinite(this.pos[i * 3]!) || !Number.isFinite(this.pos[i * 3 + 1]!) || !Number.isFinite(this.pos[i * 3 + 2]!) || !Number.isFinite(this.st[i * 2]!) || !Number.isFinite(this.st[i * 2 + 1]!);
    let nBad = 0;
    for (let i = 0; i < this.pos.length / 3; i += 1) if (bad(i)) nBad += 1;
    if (nBad) {
      const keep: number[] = [];
      for (let t = 0; t < this.idx.length; t += 3) {
        const a = this.idx[t]!, b = this.idx[t + 1]!, c = this.idx[t + 2]!;
        if (!bad(a) && !bad(b) && !bad(c)) keep.push(a, b, c);
      }
      this.idx = keep;
      let ref = 0;
      while (ref < this.pos.length / 3 && bad(ref)) ref += 1;
      for (let i = 0; i < this.pos.length / 3; i += 1) {
        if (!bad(i)) continue;
        for (let k = 0; k < 3; k += 1) this.pos[i * 3 + k] = this.pos[ref * 3 + k]!;
        this.st[i * 2] = 0;
        this.st[i * 2 + 1] = 0;
        for (let k = 0; k < 3; k += 1) if (!Number.isFinite(this.nrm[i * 3 + k]!)) this.nrm[i * 3 + k] = 0;
      }
      console.warn(`Kingsport: dropped ${nBad} non-finite vertices`);
      if (this.idx.length === 0) return undefined;
    }
    for (let i = 0; i < this.nrm.length; i += 1) if (!Number.isFinite(this.nrm[i]!)) this.nrm[i] = 0;
    const pos = new Float64Array(this.pos);
    const geometry = new Geometry({
      attributes: {
        position: new GeometryAttribute({ componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: pos }),
        normal: new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 3, values: new Float32Array(this.nrm) }),
        st: new GeometryAttribute({ componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: new Float32Array(this.st) }),
      } as unknown as GeometryAttributes,
      indices: pos.length / 3 > 65535 ? new Uint32Array(this.idx) : new Uint16Array(this.idx),
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: BoundingSphere.fromVertices(this.pos),
    });
    return new Primitive({
      geometryInstances: new GeometryInstance({ geometry }),
      appearance: detailAppearance(),
      asynchronous: false,
      compressVertices: false,
      allowPicking: pick,
      shadows,
    });
  }
}

export class KingsportDetail {
  private manifest?: Manifest;
  private cellSet = new Set<string>();
  private readonly cells = new Map<string, Cell>();
  private enabled: boolean;
  private offset = 0; // DEM -> Google mesh vertical calibration (m)
  /** Live vertical trim from Google probes at the focus (m), all cells. */
  private shift = 0;
  private shiftMatrix = Matrix4.clone(Matrix4.IDENTITY);
  /** Hole cut in the Google mesh around the focus, where our ground exists. */
  private clip: ClippingPolygonCollection | undefined;
  private clipAt: { lon: number; lat: number; r: number } | undefined;
  clipRadius = 0;
  /** Cells where our ground matched Google's surface near the car. */
  private trimOk = new Set<string>();
  private lastTrimRaw = NaN;
  private offsetSamples: number[] = [];
  private lastUpdate = 0;
  private building = false;
  private night = false;
  /** Primitives the car/height probes should treat as ground (roads). */
  readonly roadPrims = new Set<Primitive>();

  constructor(
    private readonly viewer: Viewer,
    private readonly focus: () => { lon: number; lat: number; street: boolean } | undefined,
    private readonly nightFactor: () => number,
    private readonly exclude: () => object[],
    private readonly tileset: () => Cesium3DTileset | undefined = () => undefined,
  ) {
    this.enabled = new URLSearchParams(location.search).get("kdetail") !== "0";
    window.addEventListener("keydown", (e) => {
      if (e.code !== "KeyK" || e.repeat || e.ctrlKey || e.metaKey) return;
      const t = document.activeElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
      this.setEnabled(!this.enabled);
    });
    void this.loadManifest();
    viewer.scene.preRender.addEventListener(() => this.tick());
  }

  /** Road-deck height inside the clipped area (car ground fallback). */
  groundHeightAt(lon: number, lat: number): number | undefined {
    const m = this.manifest;
    const at = this.clipAt;
    if (!m || !at || !this.enabled || this.clipRadius <= 0) return undefined;
    if (Math.hypot((lon - at.lon) * m.mLon, (lat - at.lat) * M_LAT) > this.clipRadius) return undefined;
    const c = this.cells.get(`${Math.floor((lon - m.w) / m.dLon)}_${Math.floor((lat - m.s) / m.dLat)}`);
    if (!c?.groundAt || c.state !== "ready") return undefined;
    return c.groundAt(lon, lat) + LIFT + this.shift;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    for (const c of this.cells.values()) {
      for (const p of c.prims) p.show = on;
      if (!on) for (const p of c.props) p.show = false;
      if (c.lampsNight) c.lampsNight.show = on && this.night;
    }
    if (!on && this.clip) this.clip.enabled = false;
    console.info(`Kingsport detail layer ${on ? "on" : "off"}`);
  }

  stats(): { cells: number; ready: number; offset: number; shift: number; clip: number; trimRaw: number; enabled: boolean } {
    let ready = 0;
    for (const c of this.cells.values()) if (c.state === "ready") ready += 1;
    return { cells: this.cells.size, ready, offset: this.offset, shift: this.shift, clip: this.clipRadius, trimRaw: this.lastTrimRaw, enabled: this.enabled };
  }

  private async loadManifest(): Promise<void> {
    try {
      const r = await fetch("/data/kingsport/manifest.json");
      if (!r.ok) return;
      this.manifest = (await r.json()) as Manifest;
      this.cellSet = new Set(this.manifest.cells.map(([x, y]) => `${x}_${y}`));
    } catch (e) {
      console.warn("Kingsport detail bundle unavailable", e);
    }
  }

  private tick(): void {
    const night = this.nightFactor();
    const mat = sharedMaterial;
    if (mat) mat.uniforms.u_night = night > 0.4 ? 1 : 0;
    const isNight = night > 0.4;
    if (isNight !== this.night) {
      this.night = isNight;
      for (const c of this.cells.values()) if (c.lampsNight) c.lampsNight.show = this.enabled && isNight;
    }
    const now = performance.now();
    if (now - this.lastUpdate < 250) return;
    this.lastUpdate = now;
    const m = this.manifest;
    if (!m) return;
    const f = this.focus();
    if (f?.street && this.enabled) this.trimToMesh(f.lon, f.lat);
    this.updateClip(f);
    const inTown = f && f.lat > m.s - 0.01 && f.lat < m.n + 0.01 && f.lon > m.w - 0.01 && f.lon < m.e + 0.01;
    // Props LOD + drop far cells.
    for (const c of this.cells.values()) {
      const d = f ? Math.hypot((c.lon - f.lon) * m.mLon, (c.lat - f.lat) * M_LAT) : Infinity;
      const showProps = this.enabled && d < PROPS_RADIUS_M + 125 && Boolean(f?.street);
      for (const p of c.props) p.show = showProps;
      if (c.lampsNight) c.lampsNight.show = showProps && this.night;
      if (d > DROP_RADIUS_M || !inTown) this.dropCell(c);
    }
    if (!f || !inTown || !f.street || !this.enabled || this.building) return;
    // Nearest missing cell within the load radius.
    const ccx = Math.floor((f.lon - m.w) / m.dLon);
    const ccy = Math.floor((f.lat - m.s) / m.dLat);
    const rad = Math.ceil(LOAD_RADIUS_M / 250);
    let best: [number, number] | undefined;
    let bestD = Infinity;
    for (let dy = -rad; dy <= rad; dy += 1) {
      for (let dx = -rad; dx <= rad; dx += 1) {
        const cx = ccx + dx;
        const cy = ccy + dy;
        const key = `${cx}_${cy}`;
        if (!this.cellSet.has(key) || this.cells.has(key)) continue;
        const lon = m.w + (cx + 0.5) * m.dLon;
        const lat = m.s + (cy + 0.5) * m.dLat;
        const d = Math.hypot((lon - f.lon) * m.mLon, (lat - f.lat) * M_LAT);
        if (d < LOAD_RADIUS_M && d < bestD) {
          bestD = d;
          best = [cx, cy];
        }
      }
    }
    if (best) void this.loadCell(best[0], best[1]);
  }

  private dropCell(c: Cell): void {
    if (c.state === "loading") return;
    const prims = this.viewer.scene.primitives;
    for (const p of [...c.prims, ...c.props, ...(c.lampsNight ? [c.lampsNight] : [])]) {
      this.roadPrims.delete(p);
      prims.remove(p);
    }
    this.cells.delete(c.key);
  }

  private async loadCell(cx: number, cy: number): Promise<void> {
    const m = this.manifest!;
    const key = `${cx}_${cy}`;
    const cell: Cell = {
      key, cx, cy, lon: m.w + (cx + 0.5) * m.dLon, lat: m.s + (cy + 0.5) * m.dLat,
      state: "loading", prims: [], props: [],
    };
    this.cells.set(key, cell);
    this.building = true;
    try {
      const r = await fetch(`/data/kingsport/${key}.json`);
      const data = (await r.json()) as CellData;
      if (!this.cells.has(key)) return;
      // Wait (bounded) until the photogrammetry under the cell is sampleable.
      let corr: ((x: number, y: number) => number) | undefined;
      for (let attempt = 0; attempt < 12 && this.cells.has(key); attempt += 1) {
        corr = this.calibrateGrid(data);
        if (corr) break;
        await new Promise((res) => setTimeout(res, 700));
      }
      if (!this.cells.has(key)) return;
      this.buildCell(cell, data, corr);
      for (const p of [...cell.prims, ...cell.props, ...(cell.lampsNight ? [cell.lampsNight] : [])]) p.modelMatrix = this.shiftMatrix;
      cell.state = "ready";
    } catch (e) {
      console.warn("Kingsport cell failed", key, e);
      cell.state = "failed";
    } finally {
      this.building = false;
    }
  }

  // ------------------------------------------------------------------ build
  private decodeDem(d: CellData): (x: number, y: number) => number {
    const m = this.manifest!;
    const raw = atob(d.g);
    const grid = new Int16Array(raw.length / 2);
    for (let i = 0; i < grid.length; i += 1) {
      let v = raw.charCodeAt(i * 2) | (raw.charCodeAt(i * 2 + 1) << 8);
      if (v > 32767) v -= 65536;
      grid[i] = v;
    }
    const N = m.gridN;
    const S = m.gridS;
    return (x: number, y: number): number => {
      const gx = Math.min(N - 1.001, Math.max(0, x / S));
      const gy = Math.min(N - 1.001, Math.max(0, y / S));
      const ix = Math.floor(gx);
      const iy = Math.floor(gy);
      const fx = gx - ix;
      const fy = gy - iy;
      const a = grid[iy * N + ix]!;
      const b = grid[iy * N + ix + 1]!;
      const c = grid[(iy + 1) * N + ix]!;
      const e = grid[(iy + 1) * N + ix + 1]!;
      return ((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + e * fx) * fy) / 10;
    };
  }

  /**
   * Keep the deck glued to the photogrammetry right where the player is:
   * probe Google's surface around the focus (min of 5, so canopy over the
   * street does not count), compare with our calibrated ground and ease a
   * shared vertical trim (applied as one modelMatrix to every cell).
   */
  private trimToMesh(lon: number, lat: number): void {
    const m = this.manifest;
    if (!m) return;
    const key = `${Math.floor((lon - m.w) / m.dLon)}_${Math.floor((lat - m.s) / m.dLat)}`;
    const cell = this.cells.get(key);
    if (!cell?.groundAt || cell.state !== "ready") return;
    const ex = this.ownPrims();
    const carto = new Cartographic();
    let best = Infinity;
    for (const [dx, dy] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]] as const) {
      carto.longitude = ((lon + dx / m.mLon) * Math.PI) / 180;
      carto.latitude = ((lat + dy / M_LAT) * Math.PI) / 180;
      carto.height = 0;
      try {
        const h = this.viewer.scene.sampleHeight(carto, ex as never, 0.3);
        if (h !== undefined && Number.isFinite(h)) best = Math.min(best, h);
      } catch {
        // picking unavailable
      }
    }
    if (!Number.isFinite(best)) return;
    const raw = best - (cell.groundAt(lon, lat) + LIFT) + 0.04;
    this.lastTrimRaw = raw;
    if (Math.abs(raw) <= 2.5) this.trimOk.add(key);
    else this.trimOk.delete(key);
    // A roof/canopy/our own deck is not the street: ignore implausible trims.
    if (Math.abs(raw) > 2.5) return;
    // Probe landed on our own deck (exclusion missed): no information.
    if (Math.abs(raw - 0.04 - this.shift) < 0.03) return;
    const target = raw;
    const next = this.shift + Math.max(-0.5, Math.min(0.5, (target - this.shift) * 0.35));
    if (Math.abs(next - this.shift) < 0.005) return;
    this.shift = next;
    const up = Cartesian3.normalize(Cartesian3.fromDegrees(lon, lat, 0), new Cartesian3());
    // Geodetic up (not geocentric): use the ellipsoid surface normal.
    Ellipsoid.WGS84.geodeticSurfaceNormal(Cartesian3.fromDegrees(lon, lat, 0), up);
    Matrix4.fromTranslation(Cartesian3.multiplyByScalar(up, this.shift, up), this.shiftMatrix);
    for (const c of this.cells.values()) {
      for (const p of [...c.prims, ...c.props, ...(c.lampsNight ? [c.lampsNight] : [])]) p.modelMatrix = this.shiftMatrix;
    }
  }

  /**
   * Hide Google's photogrammetry inside a circle around the focus so the
   * detail layer (lawn, roads, buildings, trees) fully replaces it there.
   * The radius only grows over cells that are built, so there is never a
   * hole with nothing in it; Google stays as the distant backdrop.
   */
  private updateClip(f: { lon: number; lat: number; street: boolean } | undefined): void {
    const ts = this.tileset();
    const m = this.manifest;
    if (!ts || !m) return;
    let r = 0;
    const carKey = f ? `${Math.floor((f.lon - m.w) / m.dLon)}_${Math.floor((f.lat - m.s) / m.dLat)}` : "";
    // Only cut Google away where our ground provably sits on its surface;
    // otherwise keep the photogrammetry (never leave the car over a void).
    if (f && f.street && this.enabled && this.trimOk.has(carKey)) {
      r = CLIP_MAX_M;
      const ccx = Math.floor((f.lon - m.w) / m.dLon);
      const ccy = Math.floor((f.lat - m.s) / m.dLat);
      const fx = (f.lon - m.w) * m.mLon, fy = (f.lat - m.s) * M_LAT;
      const rad = Math.ceil(CLIP_MAX_M / 250) + 1;
      for (let dy = -rad; dy <= rad; dy += 1) {
        for (let dx = -rad; dx <= rad; dx += 1) {
          const cx = ccx + dx, cy = ccy + dy;
          const c = this.cells.get(`${cx}_${cy}`);
          if (c && c.state === "ready") continue;
          // Distance from the focus to this cell's rectangle.
          const x0 = cx * 250, y0 = cy * 250;
          const ddx = Math.max(x0 - fx, 0, fx - (x0 + 250));
          const ddy = Math.max(y0 - fy, 0, fy - (y0 + 250));
          r = Math.min(r, Math.hypot(ddx, ddy));
        }
      }
      r -= 15; // feather: keep the cut inside built ground
      if (r < 60) r = 0;
    }
    if (r <= 0) {
      if (this.clip) this.clip.enabled = false;
      this.clipRadius = 0;
      return;
    }
    const prev = this.clipAt;
    const moved = prev ? Math.hypot((f!.lon - prev.lon) * m.mLon, (f!.lat - prev.lat) * M_LAT) : Infinity;
    if (this.clip?.enabled && prev && moved < 15 && Math.abs(r - prev.r) < 20) return;
    const pts: Cartesian3[] = [];
    for (let i = 0; i < 40; i += 1) {
      const a = (i / 40) * Math.PI * 2;
      pts.push(Cartesian3.fromDegrees(f!.lon + (Math.cos(a) * r) / m.mLon, f!.lat + (Math.sin(a) * r) / M_LAT, 0));
    }
    if (!this.clip) {
      this.clip = new ClippingPolygonCollection({ polygons: [] });
      ts.clippingPolygons = this.clip;
    }
    this.clip.removeAll();
    this.clip.add(new ClippingPolygon({ positions: pts }));
    this.clip.enabled = true;
    this.clipAt = { lon: f!.lon, lat: f!.lat, r };
    this.clipRadius = r;
  }

  /** Everything we draw, so height probes only hit the Google mesh. */
  private ownPrims(): unknown[] {
    const out: unknown[] = [...this.exclude()];
    for (const c of this.cells.values()) {
      out.push(...c.prims, ...c.props);
      if (c.lampsNight) out.push(c.lampsNight);
    }
    return out;
  }

  /**
   * Per-cell DEM -> Google mesh correction field: probe the rendered
   * photogrammetry on a 7x7 grid (42 m), keep the low side (trees, cars and
   * roofs read high) and return a bilinear correction. Undefined when the
   * tiles under the cell are not rendered yet.
   */
  private calibrateGrid(d: CellData): ((x: number, y: number) => number) | undefined {
    const m = this.manifest!;
    const dem = this.decodeDem(d);
    const scene = this.viewer.scene;
    const ex = this.ownPrims();
    const G = 7;
    const step = 250 / (G - 1);
    const vals: (number | undefined)[] = [];
    const carto = new Cartographic();
    for (let iy = 0; iy < G; iy += 1) {
      for (let ix = 0; ix < G; ix += 1) {
        const x = ix * step, y = iy * step;
        carto.longitude = ((d.o[0] + x / m.mLon) * Math.PI) / 180;
        carto.latitude = ((d.o[1] + y / M_LAT) * Math.PI) / 180;
        carto.height = 0;
        let v: number | undefined;
        try {
          const h = scene.sampleHeight(carto, ex as never, 0.5);
          if (h !== undefined && Number.isFinite(h)) {
            const diff = h - dem(x, y);
            if (Math.abs(diff) < 25) v = diff;
          }
        } catch {
          // picking unavailable
        }
        vals.push(v);
      }
    }
    const ok = vals.filter((v): v is number => v !== undefined).sort((a, b) => a - b);
    if (ok.length < G * G * 0.4) return undefined;
    const base = ok[Math.floor(ok.length * 0.3)]!;
    this.offsetSamples.push(base);
    if (this.offsetSamples.length > 15) this.offsetSamples.shift();
    const srt = [...this.offsetSamples].sort((a, b) => a - b);
    this.offset = srt[Math.floor(srt.length / 2)]!;
    // Clamp outliers (roofs/canopy high, holes low), fill gaps with base.
    const f = vals.map((v) => (v === undefined ? base : Math.max(base - 2.5, Math.min(base + 0.8, v))));
    // One 3x3 min-ish smoothing pass: average of the lower neighbours.
    const sm = f.map((_, i) => {
      const ix = i % G, iy = Math.floor(i / G);
      const nb: number[] = [];
      for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
        const jx = ix + dx, jy = iy + dy;
        if (jx >= 0 && jy >= 0 && jx < G && jy < G) nb.push(f[jy * G + jx]!);
      }
      nb.sort((a, b) => a - b);
      const low = nb.slice(0, Math.max(2, Math.ceil(nb.length / 2)));
      return 0.5 * f[i]! + 0.5 * (low.reduce((a, b) => a + b, 0) / low.length);
    });
    return (x: number, y: number): number => {
      const gx = Math.min(G - 1.001, Math.max(0, x / step));
      const gy = Math.min(G - 1.001, Math.max(0, y / step));
      const ix = Math.floor(gx), iy = Math.floor(gy);
      const fx = gx - ix, fy = gy - iy;
      const a = sm[iy * G + ix]!, b = sm[iy * G + ix + 1]!;
      const c = sm[(iy + 1) * G + ix]!, e = sm[(iy + 1) * G + ix + 1]!;
      return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + e * fx) * fy;
    };
  }

  private buildCell(cell: Cell, d: CellData, corr?: (x: number, y: number) => number): void {
    const m = this.manifest!;
    const q = m.q;
    const lon0 = d.o[0];
    const lat0 = d.o[1];
    const mLon = m.mLon;
    // Height grid (dm, ellipsoid) at gridS spacing from the cell's SW corner.
    const raw = atob(d.g);
    const grid = new Int16Array(raw.length / 2);
    for (let i = 0; i < grid.length; i += 1) {
      const lo = raw.charCodeAt(i * 2);
      const hi = raw.charCodeAt(i * 2 + 1);
      let v = lo | (hi << 8);
      if (v > 32767) v -= 65536;
      grid[i] = v;
    }
    const N = m.gridN;
    const S = m.gridS;
    const dem = (x: number, y: number): number => {
      const gx = Math.min(N - 1.001, Math.max(0, x / S));
      const gy = Math.min(N - 1.001, Math.max(0, y / S));
      const ix = Math.floor(gx);
      const iy = Math.floor(gy);
      const fx = gx - ix;
      const fy = gy - iy;
      const a = grid[iy * N + ix]!;
      const b = grid[iy * N + ix + 1]!;
      const c = grid[(iy + 1) * N + ix]!;
      const e = grid[(iy + 1) * N + ix + 1]!;
      return ((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + e * fx) * fy) / 10;
    };
    const lx = (qxv: number) => (qxv / q) * mLon;
    const ly = (qyv: number) => (qyv / q) * M_LAT;

    const off = this.offset;
    const ground = corr ? (x: number, y: number) => dem(x, y) + corr(x, y) : (x: number, y: number) => dem(x, y) + off;
    cell.groundAt = (lon: number, lat: number) => ground((lon - lon0) * mLon, (lat - lat0) * M_LAT);

    // Local frame: ENU at the cell SW corner; positions via fromDegrees for accuracy.
    const enu = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(lon0, lat0, 0));
    const rot = Matrix4.getMatrix3(enu, new Matrix3());
    const toEcef = (x: number, y: number, z: number, out: Cartesian3) =>
      Cartesian3.fromDegrees(lon0 + x / mLon, lat0 + y / M_LAT, z, Ellipsoid.WGS84, out);
    const tmpN = new Cartesian3();
    const upRot = (nx: number, ny: number, out: Cartesian3) => {
      tmpN.x = nx;
      tmpN.y = ny;
      tmpN.z = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
      return Matrix3.multiplyByVector(rot, tmpN, out);
    };
    // For side faces we pass (nx, ny) horizontal unit vectors: z = 0.
    const roads = new Mesh(toEcef, upRot);
    // Draped ground (lawn) on the calibrated DEM: replaces the clipped
    // photogrammetry near the car. Per-quad vertices so u can wrap at 50 m.
    {
      const GS = 10;
      const nb2 = d.b.filter((b) => b[0] === 2).length;
      const paved = nb2 >= 6;
      const n = Math.round(250 / GS);
      for (let iy = 0; iy < n; iy += 1) {
        for (let ix = 0; ix < n; ix += 1) {
          const x0 = ix * GS, y0 = iy * GS, x1 = x0 + GS, y1 = y0 + GS;
          const u0 = x0 % 50, u1 = u0 + GS;
          const z00 = ground(x0, y0) - 0.06, z10 = ground(x1, y0) - 0.06;
          const z01 = ground(x0, y1) - 0.06, z11 = ground(x1, y1) - 0.06;
          const gx = (z10 - z00 + z11 - z01) / (2 * GS), gy = (z01 - z00 + z11 - z10) / (2 * GS);
          const inv = 1 / Math.hypot(gx, gy, 1);
          const nx = -gx * inv, ny = -gy * inv;
          // Downtown: paved hardscape instead of lawn.
          const gc = paved ? 713 : 720;
          const a = roads.v(x0, y0, z00, nx, ny, 1, gc * 100 + u0, y0);
          const b = roads.v(x1, y0, z10, nx, ny, 1, gc * 100 + u1, y0);
          const c = roads.v(x1, y1, z11, nx, ny, 1, gc * 100 + u1, y1);
          const e = roads.v(x0, y1, z01, nx, ny, 1, gc * 100 + u0, y1);
          roads.quad(a, b, c, e);
        }
      }
    }
    const bld = new Mesh(toEcef, upRot);

    // ---------------- junction pads (asphalt, no paint)
    const junctions = d.j.map(([jx, jy, r]) => ({ x: lx(jx), y: ly(jy), r: r / 10 }));
    for (const j of junctions) {
      const R = j.r * 1.25 + 0.4;
      const z = ground(j.x, j.y) + LIFT + 0.03;
      const c0 = roads.v(j.x, j.y, z, 0, 0, 1, 100 * 100 + 50, 50);
      const segs = 20;
      const first = roads.pos.length / 3;
      for (let i = 0; i < segs; i += 1) {
        const a = (i / segs) * Math.PI * 2;
        roads.v(j.x + Math.cos(a) * R, j.y + Math.sin(a) * R, z, 0, 0, 1, 100 * 100 + 50 + Math.cos(a) * R, 50 + Math.sin(a) * R);
      }
      for (let i = 0; i < segs; i += 1) roads.idx.push(c0, first + i, first + ((i + 1) % segs));
    }
    const nearJunction = (x: number, y: number): number => {
      let best = Infinity;
      for (const j of junctions) {
        const dd = Math.hypot(x - j.x, y - j.y) - j.r * 1.25;
        if (dd < best) best = dd;
      }
      return best;
    };

    // ---------------- roads
    const roadMeta: { pts: { x: number; y: number }[]; w: number; dirs: number[] }[] = [];
    for (const rec of d.r) {
      const [cls, , wDm, flags, , coords, jflags, deck] = rec;
      if (flags & 4) continue; // tunnels: Google mesh shows the portal; skip
      const W = Math.max(3, wDm / 10);
      const oneway = flags & 1 ? 1 : 0;
      const swL = Boolean(flags & 8);
      const swR = Boolean(flags & 16);
      const major = ROAD_CLASS_MAJOR.has(cls);
      const style = major ? 2 : cls === 5 ? 1 : 0;
      const wIdx = Math.min(60, Math.round(W * 2));
      const code = 100 + wIdx * 8 + oneway * 4 + style;
      // Densified polyline in local meters, with deck heights for bridges.
      const pts: { x: number; y: number; z: number; j: boolean }[] = [];
      for (let i = 0; i < coords.length / 2; i += 1) {
        const x = lx(coords[i * 2]!);
        const y = ly(coords[i * 2 + 1]!);
        const z = deck ? (deck as number[])[i]! / 10 + off : ground(x, y);
        const jj = jflags[i] === "1";
        const prev = pts[pts.length - 1];
        if (prev) {
          const L = Math.hypot(x - prev.x, y - prev.y);
          if (L < 0.3) continue;
          const steps = Math.floor(L / 5);
          for (let s = 1; s < steps; s += 1) {
            const t = s / steps;
            const ix = prev.x + (x - prev.x) * t;
            const iy = prev.y + (y - prev.y) * t;
            pts.push({ x: ix, y: iy, z: deck ? prev.z + (z - prev.z) * t : ground(ix, iy), j: false });
          }
        }
        pts.push({ x, y, z, j: jj });
      }
      if (pts.length < 2) continue;
      // Trim ends that sit on a junction pad.
      const trimEnd = (fromStart: boolean) => {
        const arr = fromStart ? pts : [...pts].reverse();
        const p0 = arr[0]!;
        if (!p0.j) return;
        const jn = junctions.find((j) => Math.hypot(j.x - p0.x, j.y - p0.y) < 0.6);
        if (!jn) return;
        const cut = jn.r * 1.25 - 0.3;
        let acc = 0;
        while (arr.length > 2) {
          const a = arr[0]!;
          const b = arr[1]!;
          const L = Math.hypot(b.x - a.x, b.y - a.y);
          if (acc + L > cut) {
            const t = (cut - acc) / L;
            arr[0] = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t, j: false };
            break;
          }
          acc += L;
          arr.shift();
        }
        if (!fromStart) {
          pts.length = 0;
          pts.push(...arr.reverse());
        }
      };
      trimEnd(true);
      trimEnd(false);
      if (pts.length < 2) continue;
      const dirs: number[] = [];
      for (let i = 0; i < pts.length; i += 1) {
        const a = pts[Math.max(0, i - 1)]!;
        const b = pts[Math.min(pts.length - 1, i + 1)]!;
        dirs.push(Math.atan2(b.x - a.x, b.y - a.y));
      }
      roadMeta.push({ pts, w: W, dirs });
      let v = 0;
      for (let i = 1; i < pts.length; i += 1) {
        const a = pts[i - 1]!;
        const b = pts[i]!;
        const L = Math.hypot(b.x - a.x, b.y - a.y);
        const v0 = v;
        const v1 = v + L;
        v = v1;
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const segCode = nearJunction(mx, my) < 1.5 ? 100 : code;
        // Right-hand normals at both ends (heading = atan2(dx, dy)).
        const ha = dirs[i - 1]!;
        const hb = dirs[i]!;
        const ra = [Math.cos(ha), -Math.sin(ha)];
        const rb = [Math.cos(hb), -Math.sin(hb)];
        const za = a.z + LIFT;
        const zb = b.z + LIFT;
        const half = W / 2;
        // Deck: u runs 0 (left edge) .. W (right edge).
        const L0 = roads.v(a.x - ra[0]! * half, a.y - ra[1]! * half, za, 0, 0, 1, segCode * 100 + 0, v0);
        const R0 = roads.v(a.x + ra[0]! * half, a.y + ra[1]! * half, za, 0, 0, 1, segCode * 100 + W, v0);
        const R1 = roads.v(b.x + rb[0]! * half, b.y + rb[1]! * half, zb, 0, 0, 1, segCode * 100 + W, v1);
        const L1 = roads.v(b.x - rb[0]! * half, b.y - rb[1]! * half, zb, 0, 0, 1, segCode * 100 + 0, v1);
        roads.quad(L0, R0, R1, L1);
        for (const side of [-1, 1]) {
          const sw = side < 0 ? swL : swR;
          const nax = ra[0]! * side, nay = ra[1]! * side;
          const nbx = rb[0]! * side, nby = rb[1]! * side;
          const ea = { x: a.x + nax * half, y: a.y + nay * half };
          const eb = { x: b.x + nbx * half, y: b.y + nby * half };
          if (sw && segCode !== 100) {
            const curbH = 0.15;
            const swW = 1.8;
            // Curb face (gutter edge up to sidewalk).
            const c0 = roads.v(ea.x, ea.y, za, -nax, -nay, 0, 711 * 100 + 0, v0);
            const c1 = roads.v(eb.x, eb.y, zb, -nbx, -nby, 0, 711 * 100 + 0, v1);
            const c2 = roads.v(eb.x, eb.y, zb + curbH, -nbx, -nby, 0, 711 * 100 + curbH, v1);
            const c3 = roads.v(ea.x, ea.y, za + curbH, -nax, -nay, 0, 711 * 100 + curbH, v0);
            roads.quad(c0, c1, c2, c3);
            // Sidewalk top.
            const s0 = roads.v(ea.x, ea.y, za + curbH, 0, 0, 1, 710 * 100 + 0, v0);
            const s1 = roads.v(eb.x, eb.y, zb + curbH, 0, 0, 1, 710 * 100 + 0, v1);
            const s2 = roads.v(eb.x + nbx * swW, eb.y + nby * swW, zb + curbH, 0, 0, 1, 710 * 100 + swW, v1);
            const s3 = roads.v(ea.x + nax * swW, ea.y + nay * swW, za + curbH, 0, 0, 1, 710 * 100 + swW, v0);
            roads.quad(s0, s1, s2, s3);
            // Outer face down into the ground.
            const oa = { x: ea.x + nax * swW, y: ea.y + nay * swW };
            const ob = { x: eb.x + nbx * swW, y: eb.y + nby * swW };
            const o0 = roads.v(oa.x, oa.y, za + curbH, nax, nay, 0, 712 * 100 + 0, v0);
            const o1 = roads.v(ob.x, ob.y, zb + curbH, nbx, nby, 0, 712 * 100 + 0, v1);
            const o2 = roads.v(ob.x, ob.y, zb - 0.8, nbx, nby, 0, 712 * 100 + 1, v1);
            const o3 = roads.v(oa.x, oa.y, za - 0.8, nax, nay, 0, 712 * 100 + 1, v0);
            roads.quad(o0, o1, o2, o3);
          } else {
            // Asphalt edge skirt so the raised deck never floats.
            const k0 = roads.v(ea.x, ea.y, za, nax, nay, 0, 712 * 100 + 0, v0);
            const k1 = roads.v(eb.x, eb.y, zb, nbx, nby, 0, 712 * 100 + 0, v1);
            const k2 = roads.v(eb.x + nbx * 0.4, eb.y + nby * 0.4, zb - 0.9, nbx, nby, 0, 712 * 100 + 1, v1);
            const k3 = roads.v(ea.x + nax * 0.4, ea.y + nay * 0.4, za - 0.9, nax, nay, 0, 712 * 100 + 1, v0);
            roads.quad(k0, k1, k2, k3);
          }
        }
      }
    }

    // ---------------- crosswalks (zebra) and parking lots
    for (const [qxv, qyv, hd1000, wDm] of d.x) {
      const x = lx(qxv);
      const y = ly(qyv);
      const hd = hd1000 / 1000;
      const W = wDm / 10;
      const z = ground(x, y) + LIFT + 0.05;
      const fx = Math.sin(hd), fy = Math.cos(hd); // along road
      const rx = Math.cos(hd), ry = -Math.sin(hd); // across
      const depth = 3.0;
      for (let s = -W / 2 + 0.3; s < W / 2 - 0.3; s += 1.1) {
        const p = (ox: number, oy: number) => roads.v(x + rx * ox + fx * oy, y + ry * ox + fy * oy, z, 0, 0, 1, 700 * 100 + 1, 1);
        roads.quad(p(s, -depth / 2), p(s + 0.55, -depth / 2), p(s + 0.55, depth / 2), p(s, depth / 2));
      }
    }
    for (const ring of d.k) {
      const pts2: Cartesian2[] = [];
      for (let i = 0; i < ring.length / 2; i += 1) pts2.push(new Cartesian2(lx(ring[i * 2]!), ly(ring[i * 2 + 1]!)));
      const tri = PolygonPipeline.triangulate(pts2, undefined);
      if (!tri || tri.length === 0) continue;
      let zmin = Infinity;
      for (const p of pts2) zmin = Math.min(zmin, ground(p.x, p.y));
      const base = roads.pos.length / 3;
      for (const p of pts2) roads.v(p.x, p.y, Math.max(zmin, ground(p.x, p.y)) + LIFT - 0.05, 0, 0, 1, 100 * 100 + ((p.x % 90) + 90) % 90, p.y);
      for (const t of tri) roads.idx.push(base + t);
    }

    // ---------------- buildings
    for (const rec of d.b as [number, number, number[]][]) {
      const [kind, hDm, coords] = rec;
      const ring: Cartesian2[] = [];
      for (let i = 0; i < coords.length / 2; i += 1) ring.push(new Cartesian2(lx(coords[i * 2]!), ly(coords[i * 2 + 1]!)));
      if (ring.length < 3) continue;
      // CCW orientation.
      let area = 0;
      for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i]!;
        const b = ring[(i + 1) % ring.length]!;
        area += a.x * b.y - b.x * a.y;
      }
      if (area < 0) ring.reverse();
      area = Math.abs(area) / 2;
      // Slightly larger than the footprint to cover Google's blob.
      let cxm = 0, cym = 0;
      for (const p of ring) { cxm += p.x; cym += p.y; }
      cxm /= ring.length; cym /= ring.length;
      for (const p of ring) { p.x = cxm + (p.x - cxm) * 1.03; p.y = cym + (p.y - cym) * 1.03; }
      let zmin = Infinity;
      for (const p of ring) zmin = Math.min(zmin, ground(p.x, p.y));
      const base = zmin - 0.6;
      const H = hDm / 10;
      const variant = Math.abs(Math.round(cxm * 7 + cym * 13)) % 10;
      const wallCode = 800 + kind * 10 + variant;
      const gable = (kind === 1 || kind === 6) && area < 400 ? this.obb(ring) : undefined;
      const eaveH = gable ? H - Math.min(2.6, gable.short * 0.32) : H;
      const top = zmin + eaveH;
      // Walls.
      for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i]!;
        const b = ring[(i + 1) % ring.length]!;
        const L = Math.hypot(b.x - a.x, b.y - a.y);
        if (L < 0.05) continue;
        const nx = (b.y - a.y) / L, ny = -(b.x - a.x) / L; // outward for CCW
        const uw = Math.min(L, 99);
        const w0 = bld.v(a.x, a.y, base, nx, ny, 0, wallCode * 100 + 0, -0.6 + (base - zmin + 0.6));
        const w1 = bld.v(b.x, b.y, base, nx, ny, 0, wallCode * 100 + uw, -0.6 + (base - zmin + 0.6));
        const w2 = bld.v(b.x, b.y, top, nx, ny, 0, wallCode * 100 + uw, eaveH);
        const w3 = bld.v(a.x, a.y, top, nx, ny, 0, wallCode * 100 + 0, eaveH);
        bld.quad(w0, w1, w2, w3);
      }
      if (gable) {
        this.gableRoof(bld, gable, top, H - eaveH);
      } else {
        const tri = PolygonPipeline.triangulate(ring, undefined);
        if (!tri) continue;
        const b0 = bld.pos.length / 3;
        for (const p of ring) bld.v(p.x, p.y, top, 0, 0, 1, 890 * 100 + ((p.x % 90) + 90) % 90, p.y);
        for (const t of tri) bld.idx.push(b0 + t);
      }
    }

    const prims = this.viewer.scene.primitives;
    const roadPrim = roads.build(ShadowMode.RECEIVE_ONLY, true);
    const bldPrim = bld.build(ShadowMode.ENABLED, false);
    for (const p of [roadPrim, bldPrim]) {
      if (!p) continue;
      p.show = this.enabled;
      prims.add(p);
      cell.prims.push(p);
    }
    if (roadPrim) this.roadPrims.add(roadPrim);

    this.buildProps(cell, d, lx, ly, ground, roadMeta, lon0, lat0, mLon);
  }

  /** Min-area oriented rectangle (for gable houses); undefined if not boxy. */
  private obb(ring: Cartesian2[]): { cx: number; cy: number; ax: number; ay: number; long: number; short: number } | undefined {
    let best: { cx: number; cy: number; ax: number; ay: number; long: number; short: number } | undefined;
    let bestA = Infinity;
    let area = 0;
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i]!;
      const b = ring[(i + 1) % ring.length]!;
      area += a.x * b.y - b.x * a.y;
      const L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L < 0.5) continue;
      const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (const p of ring) {
        const pu = p.x * ux + p.y * uy;
        const pv = -p.x * uy + p.y * ux;
        minU = Math.min(minU, pu); maxU = Math.max(maxU, pu); minV = Math.min(minV, pv); maxV = Math.max(maxV, pv);
      }
      const A = (maxU - minU) * (maxV - minV);
      if (A < bestA) {
        bestA = A;
        const cu = (minU + maxU) / 2, cv = (minV + maxV) / 2;
        const du = maxU - minU, dv = maxV - minV;
        const longU = du >= dv;
        best = {
          cx: cu * ux - cv * uy,
          cy: cu * uy + cv * ux,
          ax: longU ? ux : -uy,
          ay: longU ? uy : ux,
          long: Math.max(du, dv),
          short: Math.min(du, dv),
        };
      }
    }
    if (!best || Math.abs(area) / 2 < 0.75 * bestA) return undefined;
    return best;
  }

  private gableRoof(mesh: Mesh, g: { cx: number; cy: number; ax: number; ay: number; long: number; short: number }, eave: number, rise: number): void {
    const o = 0.35; // overhang
    const hl = g.long / 2 + o, hs = g.short / 2 + o;
    const bx = -g.ay, by = g.ax; // short axis
    const P = (l: number, s: number) => ({ x: g.cx + g.ax * l + bx * s, y: g.cy + g.ay * l + by * s });
    const slope = Math.hypot(hs, rise);
    for (const side of [-1, 1]) {
      const e0 = P(-hl, side * hs), e1 = P(hl, side * hs), r1 = P(hl, 0), r0 = P(-hl, 0);
      const nh = rise / slope; // horizontal component of the normal
      const nx = bx * side * nh, ny = by * side * nh;
      const ez = eave - 0.12;
      const a = mesh.v(e0.x, e0.y, ez, nx, ny, 1, 891 * 100 + 0, 0);
      const b = mesh.v(e1.x, e1.y, ez, nx, ny, 1, 891 * 100 + Math.min(99, g.long), 0);
      const c = mesh.v(r1.x, r1.y, eave + rise, nx, ny, 1, 891 * 100 + Math.min(99, g.long), slope);
      const d = mesh.v(r0.x, r0.y, eave + rise, nx, ny, 1, 891 * 100 + 0, slope);
      mesh.quad(a, b, c, d);
    }
    // Gable end triangles (wall material: siding).
    for (const end of [-1, 1]) {
      const l = end * g.long / 2;
      const p0 = P(l, -g.short / 2), p1 = P(l, g.short / 2), pt = P(l, 0);
      const nx = g.ax * end, ny = g.ay * end;
      const code = 810;
      const i0 = mesh.v(p0.x, p0.y, eave, nx, ny, 0, code * 100 + 0, 2.5);
      const i1 = mesh.v(p1.x, p1.y, eave, nx, ny, 0, code * 100 + g.short, 2.5);
      const i2 = mesh.v(pt.x, pt.y, eave + rise, nx, ny, 0, code * 100 + g.short / 2, 2.5 + rise);
      mesh.idx.push(i0, i1, i2);
    }
  }

  // ------------------------------------------------------------------ props
  private buildProps(
    cell: Cell,
    d: CellData,
    lx: (v: number) => number,
    ly: (v: number) => number,
    ground: (x: number, y: number) => number,
    roadMeta: { pts: { x: number; y: number }[]; w: number; dirs: number[] }[],
    lon0: number,
    lat0: number,
    mLon: number,
  ): void {
    // Occupancy (2 m) of roads + buildings, for procedural yard trees that
    // replace the photogrammetry canopy hidden by the clip.
    const OC = 2, ON = 125;
    const occ = new Uint8Array(ON * ON);
    const mark = (x: number, y: number, r: number) => {
      const i0 = Math.max(0, Math.floor((x - r) / OC)), i1 = Math.min(ON - 1, Math.floor((x + r) / OC));
      const j0 = Math.max(0, Math.floor((y - r) / OC)), j1 = Math.min(ON - 1, Math.floor((y + r) / OC));
      for (let j = j0; j <= j1; j += 1) for (let i = i0; i <= i1; i += 1) occ[j * ON + i] = 1;
    };
    for (const rm of roadMeta) {
      for (let k = 0; k + 1 < rm.pts.length; k += 1) {
        const a = rm.pts[k]!, b = rm.pts[k + 1]!;
        const L = Math.hypot(b.x - a.x, b.y - a.y);
        const n = Math.max(1, Math.ceil(L / 2));
        for (let t = 0; t <= n; t += 1) mark(a.x + ((b.x - a.x) * t) / n, a.y + ((b.y - a.y) * t) / n, rm.w / 2 + 4.5);
      }
    }
    for (const b of d.b) {
      const c = b[2] as number[];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k + 1 < c.length; k += 2) {
        const x = lx(c[k]!), y = ly(c[k + 1]!);
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      for (let y = y0; y <= y1 + 0.1; y += 2) for (let x = x0; x <= x1 + 0.1; x += 2) mark(x, y, 3.5);
    }
    const residential = d.b.some((b) => b[0] === 1) || d.r.some((r) => r[0] === 7);
    const scatter: [number, number, number][] = [];
    if (residential && !d.b.some((b) => b[0] === 2)) {
      for (let gy = 0; gy < 250; gy += 11) {
        for (let gx = 0; gx < 250; gx += 11) {
          const k = (lon0 * 1e5 + gx) * 0.731 + (lat0 * 1e5 + gy) * 1.913;
          const h = (Math.sin(k * 12.9898) * 43758.5453) % 1;
          const r0 = Math.abs(h);
          if (r0 > 0.42 || scatter.length > 140) continue;
          const x = gx + 2 + r0 * 16, y = gy + 2 + Math.abs((Math.sin(k * 7.13) * 9631.7) % 1) * 7;
          const i = Math.floor(x / OC), j = Math.floor(y / OC);
          if (i < 0 || j < 0 || i >= ON || j >= ON || occ[j * ON + i]) continue;
          mark(x, y, 3);
          scatter.push([x, y, r0]);
        }
      }
    }
    const vf = PerInstanceColorAppearance.VERTEX_FORMAT;
    const G = KingsportDetail.geoms ?? (KingsportDetail.geoms = {
      pole8: new CylinderGeometry({ length: 8.5, topRadius: 0.07, bottomRadius: 0.11, slices: 8, vertexFormat: vf }),
      pole6: new CylinderGeometry({ length: 6.2, topRadius: 0.1, bottomRadius: 0.13, slices: 8, vertexFormat: vf }),
      pole3: new CylinderGeometry({ length: 2.4, topRadius: 0.035, bottomRadius: 0.035, slices: 6, vertexFormat: vf }),
      wood: new CylinderGeometry({ length: 10.5, topRadius: 0.12, bottomRadius: 0.16, slices: 7, vertexFormat: vf }),
      trunk: new CylinderGeometry({ length: 3.4, topRadius: 0.11, bottomRadius: 0.2, slices: 6, vertexFormat: vf }),
      crown: new EllipsoidGeometry({ radii: new Cartesian3(2.8, 2.8, 3.2), stackPartitions: 7, slicePartitions: 9, vertexFormat: vf }),
      crown2: new EllipsoidGeometry({ radii: new Cartesian3(2.0, 2.0, 2.3), stackPartitions: 6, slicePartitions: 8, vertexFormat: vf }),
      cone: new CylinderGeometry({ length: 7.0, topRadius: 0.0, bottomRadius: 2.2, slices: 9, vertexFormat: vf }),
      octagon: new CylinderGeometry({ length: 0.04, topRadius: 0.4, bottomRadius: 0.4, slices: 8, vertexFormat: vf }),
      arm: BoxGeometry.fromDimensions({ dimensions: new Cartesian3(2.2, 0.1, 0.1), vertexFormat: vf }),
      head: BoxGeometry.fromDimensions({ dimensions: new Cartesian3(0.75, 0.32, 0.14), vertexFormat: vf }),
      sigHead: BoxGeometry.fromDimensions({ dimensions: new Cartesian3(0.36, 0.3, 1.05), vertexFormat: vf }),
      sign: BoxGeometry.fromDimensions({ dimensions: new Cartesian3(0.62, 0.04, 0.78), vertexFormat: vf }),
      xarm: BoxGeometry.fromDimensions({ dimensions: new Cartesian3(2.4, 0.12, 0.12), vertexFormat: vf }),
      lamp: BoxGeometry.fromDimensions({ dimensions: new Cartesian3(0.55, 0.22, 0.04), vertexFormat: vf }),
    });
    const inst: GeometryInstance[] = [];
    const night: GeometryInstance[] = [];
    const tmpT = new Cartesian3();
    const add = (list: GeometryInstance[], geom: unknown, x: number, y: number, z: number, heading: number, local: [number, number, number], color: Color, scale = 1, rotX = 0) => {
      const pos = Cartesian3.fromDegrees(lon0 + x / mLon, lat0 + y / M_LAT, z, Ellipsoid.WGS84, tmpT);
      const frame = Transforms.eastNorthUpToFixedFrame(pos);
      // Rotate so local +x points along `heading` (clockwise from north).
      const r = Matrix3.fromRotationZ(Math.PI / 2 - heading);
      if (rotX) Matrix3.multiply(r, Matrix3.fromRotationX(rotX), r);
      const m4 = Matrix4.fromRotationTranslation(r, new Cartesian3(0, 0, 0));
      const t4 = Matrix4.fromTranslation(new Cartesian3(...local));
      const s4 = Matrix4.fromUniformScale(scale);
      const model = Matrix4.multiply(frame, Matrix4.multiply(m4, Matrix4.multiply(t4, s4, new Matrix4()), new Matrix4()), new Matrix4());
      list.push(new GeometryInstance({ geometry: geom as never, modelMatrix: model, attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) } }));
    };
    const metal = Color.fromBytes(70, 72, 75);
    const metalLight = Color.fromBytes(150, 152, 150);
    const wood = Color.fromBytes(92, 72, 52);
    const trunkC = Color.fromBytes(70, 56, 44);
    const autumn = [
      Color.fromBytes(150, 82, 38), Color.fromBytes(122, 70, 36), Color.fromBytes(168, 112, 44),
      Color.fromBytes(110, 84, 58), Color.fromBytes(132, 56, 34), Color.fromBytes(98, 88, 70),
    ];
    const evergreen = Color.fromBytes(38, 62, 40);
    const rnd = (k: number) => {
      const s = Math.sin(k * 12.9898) * 43758.5453;
      return s - Math.floor(s);
    };
    // Deciduous tree: trunk + 3 clustered, jittered crowns (late-autumn mix).
    const deciduous = (x: number, y: number, z: number, s: number, seed: number, hd: number) => {
      const c = autumn[Math.floor(rnd(seed + 1) * autumn.length)]!;
      const tone = 0.8 + rnd(seed + 5) * 0.35;
      add(inst, G.crown, x, y, z + 5.2 * s, hd, [0, 0, 0], Color.multiplyByScalar(c, tone, new Color()), s);
      add(inst, G.crown2, x, y, z + 4.5 * s, hd, [1.7 * s, 0.5 * s, 0], Color.multiplyByScalar(c, tone * 0.82, new Color()), s * (0.85 + rnd(seed + 2) * 0.3));
      add(inst, G.crown2, x, y, z + 6.4 * s, hd + 2.2, [1.2 * s, -0.6 * s, 0], Color.multiplyByScalar(c, tone * 1.12, new Color()), s * (0.7 + rnd(seed + 3) * 0.3));
    };
    for (const [x, y, r0] of scatter) {
      const z = ground(x, y);
      const s = 0.85 + r0 * 0.9;
      add(inst, G.trunk, x, y, z + 1.7 * s, 0, [0, 0, 0], trunkC, s);
      if (r0 < 0.09) add(inst, G.cone, x, y, z + (2.2 + 3.5) * s, 0, [0, 0, 0], evergreen, s);
      else deciduous(x, y, z, s, x * 0.37 + y * 0.11, r0 * 6.28);
    }
    for (const p of d.p) {
      const [kind, qxv, qyv, h1000, wDm, extra] = p as [number, number, number, number, number, number?];
      const x = lx(qxv);
      const y = ly(qyv);
      const z = ground(x, y);
      const hd = h1000 / 1000;
      const seed = qxv * 0.37 + qyv * 0.11;
      if (kind === 1) {
        // Cobra-head streetlight: pole, arm toward the road, head.
        add(inst, G.pole8, x, y, z + 4.25, hd, [0, 0, 0], metal);
        add(inst, G.arm, x, y, z + 8.3, hd, [1.0, 0, 0], metal);
        add(inst, G.head, x, y, z + 8.25, hd, [2.2, 0, 0], metalLight);
        add(night, G.lamp, x, y, z + 8.16, hd, [2.2, 0, 0], Color.fromBytes(255, 214, 150));
      } else if (kind === 2) {
        // Signal: pole + mast arm over the road + heads.
        const reach = Math.min(9, (wDm ?? 80) / 20 + 1.5);
        for (const a of [0.4, 2.0, 3.6, 5.2]) {
          const ang = hd + a;
          const px = x + Math.sin(ang) * (reach + 0.8);
          const py = y + Math.cos(ang) * (reach + 0.8);
          const pz = ground(px, py);
          add(inst, G.pole6, px, py, pz + 3.1, 0, [0, 0, 0], Color.fromBytes(84, 86, 70));
          const armHd = ang + Math.PI;
          const armBox = BoxGeometry.fromDimensions({ dimensions: new Cartesian3(reach, 0.14, 0.14), vertexFormat: vf });
          add(inst, armBox, px, py, pz + 6.0, armHd, [reach / 2, 0, 0], Color.fromBytes(84, 86, 70));
          add(inst, G.sigHead, px, py, pz + 5.3, armHd, [reach * 0.75, 0, 0], Color.fromBytes(46, 46, 40));
          add(night, G.lamp, px, py, pz + 5.62, armHd + Math.PI / 2, [0, -reach * 0.75 - 0.16, 0], Color.fromBytes(220, 40, 30), 0.6, Math.PI / 2);
        }
      } else if (kind === 3 || kind === 7) {
        // Sign on the right side of the approach, facing oncoming traffic.
        const W = (wDm ?? 70) / 10;
        const rx = Math.cos(hd), ry = -Math.sin(hd);
        const sx = x + rx * (W / 2 + 1.0) - Math.sin(hd) * (kind === 3 ? 3.5 : 0);
        const sy = y + ry * (W / 2 + 1.0) - Math.cos(hd) * (kind === 3 ? 3.5 : 0);
        const sz = ground(sx, sy);
        add(inst, G.pole3, sx, sy, sz + 1.2, 0, [0, 0, 0], metalLight);
        if (kind === 3) add(inst, G.octagon, sx, sy, sz + 2.35, hd + Math.PI / 2, [0, 0, 0], Color.fromBytes(178, 24, 28), 1, Math.PI / 2);
        else add(inst, G.sign, sx, sy, sz + 2.15, hd + Math.PI / 2, [0, 0, 0], Color.fromBytes(236, 236, 230));
        void extra;
      } else if (kind === 4 || kind === 5) {
        const s = (wDm ? wDm / 100 : 0.8 + rnd(seed) * 0.5) || 1;
        add(inst, G.trunk, x, y, z + 1.7 * s, 0, [0, 0, 0], trunkC, s);
        if (kind === 5) {
          add(inst, G.cone, x, y, z + (2.2 + 3.5) * s, 0, [0, 0, 0], evergreen, s);
        } else {
          deciduous(x, y, z, s, seed, hd);
        }
      } else if (kind === 6) {
        add(inst, G.wood, x, y, z + 5.2, 0, [0, 0, 0], wood);
        add(inst, G.xarm, x, y, z + 9.9, hd + rnd(seed) * 3, [0, 0, 0], wood);
      }
    }
    const prims = this.viewer.scene.primitives;
    if (inst.length) {
      const p = new Primitive({
        geometryInstances: inst,
        appearance: new PerInstanceColorAppearance({ flat: false, translucent: false, closed: true }),
        asynchronous: true,
        allowPicking: false,
        shadows: ShadowMode.ENABLED,
      });
      p.show = false;
      prims.add(p);
      cell.props.push(p);
    }
    if (night.length) {
      const p = new Primitive({
        geometryInstances: night,
        appearance: new PerInstanceColorAppearance({ flat: true, translucent: false }),
        asynchronous: true,
        allowPicking: false,
        shadows: ShadowMode.DISABLED,
      });
      p.show = false;
      prims.add(p);
      cell.lampsNight = p;
    }
  }

  private static geoms: Record<string, unknown> | undefined;


}
