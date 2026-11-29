import { KINGSPORT_BBOX } from "../config";

export type RoadWay = {
  id: number;
  nodes: number[];
  highway: string;
  name?: string;
  ref?: string;
  oneway: number;
  lanes: number;
  maxspeed: number;
  maxspeedDefaulted: boolean;
  bridge?: number;
  tunnel?: number;
  layer?: number;
};

export type RoadHit = {
  way: RoadWay;
  segmentIndex: number;
  longitude: number;
  latitude: number;
  /** Cesium heading (clockwise from north) along the chosen travel direction. */
  heading: number;
  distanceM: number;
  t: number;
  label: string;
  /** ENU meters of the projected point, filled in by the car controller. */
  east?: number;
  north?: number;
};

type Segment = {
  way: RoadWay;
  index: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  lon0: number;
  lat0: number;
  lon1: number;
  lat1: number;
};

export type GraphFile = {
  nodes: [number, number][];
  ways: Array<{
    id: number;
    n: number[];
    h: string;
    name?: string;
    ref?: string;
    oneway: number;
    lanes: number;
    maxspeed: number;
    maxspeedDefaulted?: boolean;
    bridge?: number;
    tunnel?: number;
    layer?: number;
  }>;
};

export type RoadQuery = {
  nearest(
    longitude: number,
    latitude: number,
    maxDistanceM?: number,
    preferredHeading?: number,
  ): RoadHit | undefined;
};

function boundsOf(nodes: [number, number][]): { south: number; west: number; north: number; east: number } {
  let south = 90, north = -90, west = 180, east = -180;
  for (const n of nodes) {
    if (!n) continue;
    const lon = n[0], lat = n[1];
    if (lat < south) south = lat;
    if (lat > north) north = lat;
    if (lon < west) west = lon;
    if (lon > east) east = lon;
  }
  if (south > north) return { ...KINGSPORT_BBOX };
  const pad = 0.002;
  return { south: south - pad, west: west - pad, north: north + pad, east: east + pad };
}

const CELL_M = 200;
const METERS_PER_DEG_LAT = 110540;

function metersPerDegLon(lat: number): number {
  return 111320 * Math.cos((lat * Math.PI) / 180);
}

function closerRoad(hit: RoadHit, best: RoadHit): boolean {
  const namedBonus = 2.5;
  const score = (h: RoadHit) => h.distanceM - (h.way.name ? namedBonus : 0);
  return score(hit) < score(best);
}

export class RoadGraph implements RoadQuery {
  readonly ways: RoadWay[] = [];
  readonly nodes: [number, number][] = [];
  private readonly segments: Segment[] = [];
  private readonly grid = new Map<number, number[]>();
  private readonly lat0: number;
  private readonly lon0: number;
  private readonly mx: number;
  private readonly my = METERS_PER_DEG_LAT;
  private readonly originX: number;
  private readonly originY: number;

  constructor(data: GraphFile) {
    this.nodes = data.nodes;
    const bounds = boundsOf(data.nodes);
    this.lat0 = (bounds.south + bounds.north) / 2;
    this.lon0 = (bounds.west + bounds.east) / 2;
    this.mx = metersPerDegLon(this.lat0);
    this.originX = (bounds.west - this.lon0) * this.mx;
    this.originY = (bounds.south - this.lat0) * this.my;

    for (const raw of data.ways) {
      const way: RoadWay = {
        id: raw.id,
        nodes: raw.n,
        highway: raw.h,
        name: raw.name,
        ref: raw.ref,
        oneway: raw.oneway,
        lanes: raw.lanes,
        maxspeed: raw.maxspeed,
        maxspeedDefaulted: Boolean(raw.maxspeedDefaulted),
        bridge: raw.bridge ?? 0,
        tunnel: raw.tunnel ?? 0,
        layer: raw.layer ?? 0,
      };
      this.ways.push(way);
      for (let i = 0; i < way.nodes.length - 1; i += 1) {
        const a = this.nodes[way.nodes[i]];
        const b = this.nodes[way.nodes[i + 1]];
        if (!a || !b) continue;
        const seg: Segment = {
          way,
          index: i,
          ax: (a[0] - this.lon0) * this.mx,
          ay: (a[1] - this.lat0) * this.my,
          bx: (b[0] - this.lon0) * this.mx,
          by: (b[1] - this.lat0) * this.my,
          lon0: a[0],
          lat0: a[1],
          lon1: b[0],
          lat1: b[1],
        };
        const id = this.segments.length;
        this.segments.push(seg);
        this.insertSegment(id, seg);
      }
    }
  }

  static async load(url = "/data/kingsport-roads.json"): Promise<RoadGraph> {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to load road graph: ${response.status}`);
    }
    const data = (await response.json()) as GraphFile;
    return new RoadGraph(data);
  }

  projectToEnu(longitude: number, latitude: number): { x: number; y: number } {
    return {
      x: (longitude - this.lon0) * this.mx,
      y: (latitude - this.lat0) * this.my,
    };
  }

  nearest(
    longitude: number,
    latitude: number,
    maxDistanceM = 30,
    preferredHeading?: number,
  ): RoadHit | undefined {
    const x = (longitude - this.lon0) * this.mx;
    const y = (latitude - this.lat0) * this.my;
    const radiusCells = Math.max(1, Math.ceil(maxDistanceM / CELL_M));
    const cx = this.cellX(x);
    const cy = this.cellY(y);
    let best: RoadHit | undefined;
    const seen = new Set<number>();

    for (let dy = -radiusCells; dy <= radiusCells; dy += 1) {
      for (let dx = -radiusCells; dx <= radiusCells; dx += 1) {
        const bucket = this.grid.get(this.cellKey(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const id of bucket) {
          if (seen.has(id)) continue;
          seen.add(id);
          const hit = this.projectSegment(this.segments[id], x, y, preferredHeading);
          if (hit.distanceM > maxDistanceM) continue;
          if (!best || closerRoad(hit, best)) best = hit;
        }
      }
    }
    return best;
  }

  wayCoordinates(way: RoadWay): number[] {
    const coords: number[] = [];
    for (const index of way.nodes) {
      const n = this.nodes[index];
      if (!n) continue;
      coords.push(n[0], n[1]);
    }
    return coords;
  }

  static labelFor(way: RoadWay): string {
    if (way.name && way.ref) return `${way.name} (${way.ref})`;
    return way.name ?? way.ref ?? way.highway.replaceAll("_", " ");
  }

  private projectSegment(
    seg: Segment,
    x: number,
    y: number,
    preferredHeading?: number,
  ): RoadHit {
    const abx = seg.bx - seg.ax;
    const aby = seg.by - seg.ay;
    const len2 = abx * abx + aby * aby;
    const t = len2 <= 1e-8 ? 0 : Math.max(0, Math.min(1, ((x - seg.ax) * abx + (y - seg.ay) * aby) / len2));
    const px = seg.ax + abx * t;
    const py = seg.ay + aby * t;
    const dx = x - px;
    const dy = y - py;
    const distanceM = Math.hypot(dx, dy);
    const lon = seg.lon0 + (seg.lon1 - seg.lon0) * t;
    const lat = seg.lat0 + (seg.lat1 - seg.lat0) * t;
    const headingFwd = Math.atan2(abx, aby); // east, north → clockwise from north
    const headingRev = headingFwd + Math.PI;
    let heading = headingFwd;
    if (seg.way.oneway !== 1 && preferredHeading !== undefined) {
      const dFwd = angularDiff(preferredHeading, headingFwd);
      const dRev = angularDiff(preferredHeading, headingRev);
      if (dRev < dFwd) heading = headingRev;
    }
    return {
      way: seg.way,
      segmentIndex: seg.index,
      longitude: lon,
      latitude: lat,
      heading,
      distanceM,
      t,
      label: RoadGraph.labelFor(seg.way),
    };
  }

  private insertSegment(id: number, seg: Segment): void {
    const minX = Math.min(seg.ax, seg.bx);
    const maxX = Math.max(seg.ax, seg.bx);
    const minY = Math.min(seg.ay, seg.by);
    const maxY = Math.max(seg.ay, seg.by);
    const x0 = this.cellX(minX);
    const x1 = this.cellX(maxX);
    const y0 = this.cellY(minY);
    const y1 = this.cellY(maxY);
    for (let cy = y0; cy <= y1; cy += 1) {
      for (let cx = x0; cx <= x1; cx += 1) {
        const key = this.cellKey(cx, cy);
        const bucket = this.grid.get(key);
        if (bucket) bucket.push(id);
        else this.grid.set(key, [id]);
      }
    }
  }

  private cellX(x: number): number {
    return Math.floor((x - this.originX) / CELL_M);
  }

  private cellY(y: number): number {
    return Math.floor((y - this.originY) / CELL_M);
  }

  private cellKey(cx: number, cy: number): number {
    // Offset so slightly-out-of-bounds cells still hash uniquely.
    return (cy + 10_000) * 100_000 + (cx + 10_000);
  }
}

function angularDiff(a: number, b: number): number {
  const twoPi = Math.PI * 2;
  let d = ((a - b + Math.PI) % twoPi + twoPi) % twoPi - Math.PI;
  return Math.abs(d);
}
