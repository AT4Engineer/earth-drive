import type { GraphFile } from "./RoadGraph";

export const ROAD_TILE_Z = 12;

/** Public base for z12 road tiles. Override with VITE_ROAD_TILES_BASE_URL (CDN / object storage). */
export function roadTilesBaseUrl(): string {
  const raw = import.meta.env.VITE_ROAD_TILES_BASE_URL?.trim();
  return (raw && raw.length > 0 ? raw : "/data/roads").replace(/\/$/, "");
}

export const QUANT_SCALE = 10_000_000;

export const CLASS_FROM_CODE: Record<string, string> = {
  m: "motorway",
  ml: "motorway_link",
  t: "trunk",
  tl: "trunk_link",
  p: "primary",
  pl: "primary_link",
  s: "secondary",
  sl: "secondary_link",
  te: "tertiary",
  tel: "tertiary_link",
  u: "unclassified",
  r: "residential",
  ls: "living_street",
  sv: "service",
};

export type RoadTileJson = {
  v: number;
  z: number;
  x: number;
  y: number;
  o: [number, number];
  s: number;
  n: number[];
  w: Array<{
    i: number;
    h: string;
    o: number;
    l: number;
    s: number;
    n: number[];
    a?: string;
    r?: string;
    d?: number;
    b?: number;
    t?: number;
    y?: number;
  }>;
};

export type RoadManifest = {
  version: number;
  z: number;
  tileCount: number;
  tiles: Record<string, number[]>;
};

export function lonLatToTile(longitude: number, latitude: number, z = ROAD_TILE_Z): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((longitude + 180) / 360) * n);
  const latRad = (latitude * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  const max = n - 1;
  return {
    x: Math.max(0, Math.min(max, x)),
    y: Math.max(0, Math.min(max, y)),
  };
}

export function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

export function parseTileKey(key: string): { z: number; x: number; y: number } {
  const [z, x, y] = key.split("/").map(Number);
  return { z, x, y };
}

/** Ring of tiles around a lon/lat, including the center tile. */
export function tilesInRing(
  longitude: number,
  latitude: number,
  ring: number,
  z = ROAD_TILE_Z,
): { x: number; y: number }[] {
  const c = lonLatToTile(longitude, latitude, z);
  const n = 2 ** z;
  const out: { x: number; y: number }[] = [];
  for (let dy = -ring; dy <= ring; dy += 1) {
    for (let dx = -ring; dx <= ring; dx += 1) {
      const x = c.x + dx;
      const y = c.y + dy;
      if (x < 0 || y < 0 || x >= n || y >= n) continue;
      out.push({ x, y });
    }
  }
  return out;
}

export function decodeRoadTile(json: RoadTileJson): GraphFile {
  const origin = json.o;
  const scale = json.s || QUANT_SCALE;
  const nodes: [number, number][] = [];
  const raw = json.n;
  for (let i = 0; i < raw.length; i += 2) {
    nodes.push([origin[0] + raw[i]! / scale, origin[1] + raw[i + 1]! / scale]);
  }
  const ways: GraphFile["ways"] = json.w.map((w) => ({
    id: w.i,
    n: w.n,
    h: CLASS_FROM_CODE[w.h] ?? w.h,
    oneway: w.o,
    lanes: w.l,
    maxspeed: w.s,
    maxspeedDefaulted: Boolean(w.d),
    name: w.a,
    ref: w.r,
    bridge: w.b ? 1 : 0,
    tunnel: w.t ? 1 : 0,
    layer: w.y ?? 0,
  }));
  return { nodes, ways };
}

export function manifestHasTile(manifest: RoadManifest, x: number, y: number): boolean {
  const xs = manifest.tiles[String(y)];
  if (!xs || xs.length === 0) return false;
  // xs is sorted; binary search
  let lo = 0;
  let hi = xs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = xs[mid]!;
    if (v === x) return true;
    if (v < x) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}
