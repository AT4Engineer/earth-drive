#!/usr/bin/env node
/**
 * Build z12 road tiles from Geofabrik state extracts for Earth Drive.
 *
 * Current milestone (three states):
 *   node scripts/build-road-tiles.mjs
 *   npm run build-road-tiles
 *
 * Later, the same command can take a wider region list once the PBFs are
 * in data-raw/ (or --download is set):
 *   node scripts/build-road-tiles.mjs --regions us
 *   node scripts/build-road-tiles.mjs --regions planet
 *
 * Size estimate (after measuring TN+VA+NC): the 3-state footprint is
 * written to public/data/roads/manifest.json as stats.estimate. Roughly,
 * the contiguous US is ~27× the land area of TN+VA+NC, and the planet is
 * roughly 10–15× the US road network. See the manifest after a run.
 *
 * Output: public/data/roads/{z}/{x}/{y}.json  (quantized compact JSON)
 *         public/data/roads/manifest.json
 *
 * Raw PBFs are gitignored under data-raw/. Service highways are omitted
 * from tiles to keep the set small; residential and up are included.
 */
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const parseOSM = require("osm-pbf-parser");

const ROOT = path.resolve(import.meta.dirname, "..");
const RAW = path.join(ROOT, "data-raw");
const DEFAULT_OUT = path.join(ROOT, "public", "data", "roads");

const GEO_BASE = "https://download.geofabrik.de";

/** Geofabrik paths relative to the extracts root. */
const REGIONS = {
  tennessee: "north-america/us/tennessee-latest.osm.pbf",
  virginia: "north-america/us/virginia-latest.osm.pbf",
  "north-carolina": "north-america/us/north-carolina-latest.osm.pbf",
  // Stubs for later expansion — the pipeline is the same; only the PBF list grows.
  us: "north-america/us-latest.osm.pbf",
  planet: "planet-latest.osm.pbf",
};

const DRIVABLE = new Set([
  "motorway",
  "motorway_link",
  "trunk",
  "trunk_link",
  "primary",
  "primary_link",
  "secondary",
  "secondary_link",
  "tertiary",
  "tertiary_link",
  "unclassified",
  "residential",
  "living_street",
  // service omitted: huge count, little use for intercity driving
]);

const DEFAULT_MAXSPEED_MPH = {
  motorway: 70,
  motorway_link: 55,
  trunk: 55,
  trunk_link: 45,
  primary: 50,
  primary_link: 45,
  secondary: 40,
  secondary_link: 35,
  tertiary: 35,
  tertiary_link: 30,
  unclassified: 25,
  residential: 25,
  living_street: 15,
  service: 15,
};

const CLASS_CODE = {
  motorway: "m",
  motorway_link: "ml",
  trunk: "t",
  trunk_link: "tl",
  primary: "p",
  primary_link: "pl",
  secondary: "s",
  secondary_link: "sl",
  tertiary: "te",
  tertiary_link: "tel",
  unclassified: "u",
  residential: "r",
  living_street: "ls",
  service: "sv",
};

export const CLASS_FROM_CODE = Object.fromEntries(
  Object.entries(CLASS_CODE).map(([k, v]) => [v, k]),
);

const TILE_Z = 12;
const QUANT_SCALE = 10_000_000; // 1e-7 deg ≈ 1 cm
const TILE_PAD_DEG = 0.0012; // ~100 m overlap so ribbons meet at seams
const AREA_TN_VA_NC_KM2 = 109_247 + 110_787 + 139_391;
const AREA_CONUS_KM2 = 8_080_464;
const PLANET_ROAD_FACTOR = 12; // very rough vs CONUS

function parseArgs(argv) {
  const args = {
    regions: ["tennessee", "virginia", "north-carolina"],
    z: TILE_Z,
    out: DEFAULT_OUT,
    download: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--regions") args.regions = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--z") args.z = Number(argv[++i]);
    else if (a === "--out") args.out = path.resolve(argv[++i]);
    else if (a === "--download") args.download = true;
    else if (a === "--no-manifest") args.noManifest = true;
    else if (a === "--manifest-only") args.manifestOnly = true;
    else if (a === "--help" || a === "-h") args.help = true;
  }
  return args;
}

function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  return { x: clamp(x, 0, n - 1), y: clamp(y, 0, n - 1) };
}

function tileBBox(x, y, z) {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = unitToLat(y / n);
  const south = unitToLat((y + 1) / n);
  return { west, south, east, north };
}

function unitToLat(unit) {
  const t = Math.PI * (1 - 2 * unit);
  return (180 / Math.PI) * Math.atan(Math.sinh(t));
}

function padBBox(b, pad) {
  return {
    west: b.west - pad,
    south: b.south - pad,
    east: b.east + pad,
    north: b.north + pad,
  };
}

function inside(lon, lat, b) {
  return lon >= b.west && lon <= b.east && lat >= b.south && lat <= b.north;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/** Liang–Barsky clip of a segment to an axis-aligned lon/lat bbox. */
function clipSegment(a, b, box) {
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const p = [-dx, dx, -dy, dy];
  const q = [a[0] - box.west, box.east - a[0], a[1] - box.south, box.north - a[1]];
  for (let i = 0; i < 4; i += 1) {
    const pi = p[i];
    const qi = q[i];
    if (pi === 0) {
      if (qi < 0) return undefined;
      continue;
    }
    const t = qi / pi;
    if (pi < 0) {
      if (t > t1) return undefined;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return undefined;
      if (t < t1) t1 = t;
    }
  }
  return [
    [a[0] + t0 * dx, a[1] + t0 * dy],
    [a[0] + t1 * dx, a[1] + t1 * dy],
  ];
}

function clipPolyline(coords, box) {
  const parts = [];
  let cur = [];
  const pushCur = () => {
    if (cur.length >= 2) parts.push(cur);
    cur = [];
  };
  for (let i = 1; i < coords.length; i += 1) {
    const a = coords[i - 1];
    const b = coords[i];
    const clipped = clipSegment(a, b, box);
    if (!clipped) {
      pushCur();
      continue;
    }
    const [c0, c1] = clipped;
    if (cur.length === 0) cur.push(c0);
    else {
      const last = cur[cur.length - 1];
      if (Math.abs(last[0] - c0[0]) > 1e-10 || Math.abs(last[1] - c0[1]) > 1e-10) {
        pushCur();
        cur.push(c0);
      }
    }
    cur.push(c1);
    if (!inside(b[0], b[1], box)) pushCur();
  }
  pushCur();
  return parts;
}

function tilesTouched(coords, z) {
  const keys = new Set();
  const n = 2 ** z;
  const add = (lon, lat) => {
    const t = lonLatToTile(lon, lat, z);
    keys.add(`${t.x}/${t.y}`);
    // Neighbor if within pad of an edge so clipped ways land in both tiles.
    const { west, south, east, north } = tileBBox(t.x, t.y, z);
    if (lon - west < TILE_PAD_DEG && t.x > 0) keys.add(`${t.x - 1}/${t.y}`);
    if (east - lon < TILE_PAD_DEG && t.x < n - 1) keys.add(`${t.x + 1}/${t.y}`);
    if (lat - south < TILE_PAD_DEG && t.y < n - 1) keys.add(`${t.x}/${t.y + 1}`);
    if (north - lat < TILE_PAD_DEG && t.y > 0) keys.add(`${t.x}/${t.y - 1}`);
  };
  for (let i = 0; i < coords.length; i += 1) {
    add(coords[i][0], coords[i][1]);
    if (i === 0) continue;
    const a = coords[i - 1];
    const b = coords[i];
    const steps = Math.max(
      Math.abs(b[0] - a[0]) * 111_320,
      Math.abs(b[1] - a[1]) * 110_540,
    );
    if (steps > 2000) {
      const k = Math.ceil(steps / 1500);
      for (let s = 1; s < k; s += 1) {
        add(a[0] + ((b[0] - a[0]) * s) / k, a[1] + ((b[1] - a[1]) * s) / k);
      }
    }
  }
  return keys;
}

function parseOneway(value) {
  if (value === undefined || value === null) return 0;
  const v = String(value).toLowerCase();
  if (v === "yes" || v === "true" || v === "1") return 1;
  if (v === "-1" || v === "reverse") return -1;
  return 0;
}

function parseLanes(tags, oneway) {
  const raw = tags.lanes ?? tags["lanes:forward"];
  const n = Number.parseInt(raw, 10);
  if (Number.isFinite(n) && n > 0) return n;
  if (tags.highway === "service" || tags.highway === "living_street") return 1;
  return oneway ? 1 : 2;
}

function parseMaxspeedMph(tags) {
  const raw = tags.maxspeed ?? tags["maxspeed:forward"];
  if (!raw) return undefined;
  const s = String(raw).trim().toLowerCase();
  if (s === "signals" || s === "none" || s === "variable") return undefined;
  if (s === "walk" || s === "walking") return 15;
  const mph = s.match(/^(\d+(?:\.\d+)?)\s*mph$/);
  if (mph) return Math.round(Number(mph[1]));
  const kmh = s.match(/^(\d+(?:\.\d+)?)\s*km\/?h$/);
  if (kmh) return Math.round(Number(kmh[1]) * 0.621371);
  const bare = s.match(/^(\d+(?:\.\d+)?)$/);
  if (bare) return Math.round(Number(bare[1]));
  return undefined;
}

function memMB() {
  const m = process.memoryUsage();
  return `heap ${(m.heapUsed / 1048576).toFixed(0)} MiB`;
}

function parsePbfWays(pbfPath) {
  const rawWays = [];
  const needed = new Set();
  let nodeCount = 0;
  let wayCount = 0;
  const collect = new Transform({
    objectMode: true,
    transform(items, _enc, next) {
      for (const item of items) {
        if (item.type === "node") nodeCount += 1;
        else if (item.type === "way") {
          wayCount += 1;
          const highway = item.tags?.highway;
          if (!highway || !DRIVABLE.has(highway)) continue;
          rawWays.push({ id: item.id, refs: item.refs, tags: item.tags });
          for (const ref of item.refs) needed.add(ref);
        }
      }
      next();
    },
  });
  return pipeline(fs.createReadStream(pbfPath), parseOSM(), collect).then(() => ({
    rawWays,
    needed,
    nodeCount,
    wayCount,
  }));
}

function parsePbfNodes(pbfPath, needed) {
  const nodes = new Map();
  const collect = new Transform({
    objectMode: true,
    transform(items, _enc, next) {
      for (const item of items) {
        if (item.type === "node" && needed.has(item.id)) {
          nodes.set(item.id, [item.lon, item.lat]);
        }
      }
      next();
    },
  });
  return pipeline(fs.createReadStream(pbfPath), parseOSM(), collect).then(() => nodes);
}

function encodeTile(z, x, y, polylines) {
  const box = tileBBox(x, y, z);
  const origin = [box.west, box.south];
  const coordIndex = new Map();
  const qnodes = [];
  const indexOf = (lon, lat) => {
    const qx = Math.round((lon - origin[0]) * QUANT_SCALE);
    const qy = Math.round((lat - origin[1]) * QUANT_SCALE);
    const key = `${qx},${qy}`;
    let i = coordIndex.get(key);
    if (i === undefined) {
      i = qnodes.length / 2;
      coordIndex.set(key, i);
      qnodes.push(qx, qy);
    }
    return i;
  };
  const ways = [];
  for (const pl of polylines) {
    const n = pl.coords.map(([lon, lat]) => indexOf(lon, lat));
    if (n.length < 2) continue;
    const rec = {
      i: pl.id,
      h: CLASS_CODE[pl.highway] ?? pl.highway,
      o: pl.oneway,
      l: pl.lanes,
      s: pl.maxspeed,
      n,
    };
    if (pl.name) rec.a = pl.name;
    if (pl.ref) rec.r = pl.ref;
    if (pl.maxspeedDefaulted) rec.d = 1;
    if (pl.bridge) rec.b = 1;
    if (pl.tunnel) rec.t = 1;
    if (pl.layer) rec.y = pl.layer;
    ways.push(rec);
  }
  return {
    v: 1,
    z,
    x,
    y,
    o: origin,
    s: QUANT_SCALE,
    n: qnodes,
    w: ways,
  };
}

function decodeTile(json) {
  const origin = json.o;
  const scale = json.s;
  const nodes = [];
  for (let i = 0; i < json.n.length; i += 2) {
    nodes.push([origin[0] + json.n[i] / scale, origin[1] + json.n[i + 1] / scale]);
  }
  return { nodes, ways: json.w, z: json.z, x: json.x, y: json.y };
}

function tilePath(outDir, z, x, y) {
  return path.join(outDir, String(z), String(x), `${y}.json`);
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function mergeAndWrite(outDir, z, x, y, incoming) {
  const file = tilePath(outDir, z, x, y);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  for (let tries = 0; ; tries += 1) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      if (tries > 3000) {
        fs.rmSync(lock, { recursive: true, force: true });
      }
      Atomics.wait(SLEEP_BUF, 0, 0, 10);
    }
  }
  try {
    return mergeAndWriteLocked(outDir, z, x, y, incoming, file);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function mergeAndWriteLocked(outDir, z, x, y, incoming, file) {
  let polylines = incoming;
  if (fs.existsSync(file)) {
    const existing = decodeTile(JSON.parse(fs.readFileSync(file, "utf8")));
    const seen = new Set(incoming.map((p) => `${p.id}:${p.coords[0][0].toFixed(6)}`));
    const reused = [];
    for (const w of existing.ways) {
      const coords = w.n.map((i) => existing.nodes[i]).filter(Boolean);
      if (coords.length < 2) continue;
      const key = `${w.i}:${coords[0][0].toFixed(6)}`;
      if (seen.has(key)) continue;
      reused.push({
        id: w.i,
        highway: CLASS_FROM_CODE[w.h] ?? w.h,
        oneway: w.o,
        lanes: w.l,
        maxspeed: w.s,
        name: w.a,
        ref: w.r,
        maxspeedDefaulted: Boolean(w.d),
        bridge: w.b ? 1 : 0,
        tunnel: w.t ? 1 : 0,
        layer: w.y ?? 0,
        coords,
      });
    }
    polylines = reused.concat(incoming);
  }
  const encoded = encodeTile(z, x, y, polylines);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(encoded));
  fs.renameSync(tmp, file);
  return encoded.w.length;
}

function regionRel(region) {
  return REGIONS[region] ?? `north-america/us/${region}-latest.osm.pbf`;
}

function pbfLocalPath(region) {
  const rel = regionRel(region);
  if (!rel) return undefined;
  const base = path.basename(rel);
  return path.join(RAW, base);
}

async function maybeDownload(region) {
  const rel = regionRel(region);
  const dest = pbfLocalPath(region);
  if (!dest) throw new Error(`Unknown region: ${region}`);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1000) return dest;
  const url = `${GEO_BASE}/${rel}`;
  console.log(`Downloading ${url} -> ${dest}`);
  fs.mkdirSync(RAW, { recursive: true });
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`Download failed ${res.status} ${url}`);
  const tmp = `${dest}.tmp`;
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
  return dest;
}

function listExistingTiles(outDir, z) {
  const root = path.join(outDir, String(z));
  const byY = new Map();
  if (!fs.existsSync(root)) return byY;
  for (const xName of fs.readdirSync(root)) {
    const xDir = path.join(root, xName);
    if (!fs.statSync(xDir).isDirectory()) continue;
    const x = Number(xName);
    if (!Number.isFinite(x)) continue;
    for (const f of fs.readdirSync(xDir)) {
      if (!f.endsWith(".json")) continue;
      const y = Number(f.replace(/\.json$/, ""));
      if (!Number.isFinite(y)) continue;
      const arr = byY.get(y) ?? [];
      arr.push(x);
      byY.set(y, arr);
    }
  }
  for (const arr of byY.values()) arr.sort((a, b) => a - b);
  return byY;
}

async function processRegion(region, z, outDir) {
  const pbfPath = pbfLocalPath(region);
  if (!pbfPath || !fs.existsSync(pbfPath)) {
    throw new Error(`Missing PBF for ${region}: ${pbfPath}`);
  }
  console.log(`\n== ${region}  ${path.basename(pbfPath)} (${(fs.statSync(pbfPath).size / 1048576).toFixed(1)} MiB)  ${memMB()} ==`);
  const t0 = Date.now();
  console.log("Pass 1: collect drivable ways...");
  const { rawWays, needed, nodeCount, wayCount } = await parsePbfWays(pbfPath);
  console.log(
    `  scanned ${nodeCount.toLocaleString()} nodes, ${wayCount.toLocaleString()} ways; kept ${rawWays.length.toLocaleString()} highways, ${needed.size.toLocaleString()} node refs  (${((Date.now() - t0) / 1000).toFixed(1)}s, ${memMB()})`,
  );
  const t1 = Date.now();
  console.log("Pass 2: collect node coordinates...");
  const nodes = await parsePbfNodes(pbfPath, needed);
  needed.clear();
  console.log(
    `  resolved ${nodes.size.toLocaleString()} / ${rawWays.length.toLocaleString()} ways' nodes  (${((Date.now() - t1) / 1000).toFixed(1)}s, ${memMB()})`,
  );

  const buckets = new Map();
  let dropped = 0;
  let defaulted = 0;
  let clippedParts = 0;
  for (const way of rawWays) {
    const coords = [];
    for (const ref of way.refs) {
      const c = nodes.get(ref);
      if (c) coords.push(c);
    }
    if (coords.length < 2) {
      dropped += 1;
      continue;
    }
    const oneway = parseOneway(way.tags.oneway);
    if (oneway === -1) coords.reverse();
    const parsed = parseMaxspeedMph(way.tags);
    const maxspeed = parsed ?? DEFAULT_MAXSPEED_MPH[way.tags.highway] ?? 25;
    if (parsed === undefined) defaulted += 1;
    const base = {
      id: way.id,
      highway: way.tags.highway,
      oneway: oneway === -1 ? 1 : oneway,
      lanes: parseLanes(way.tags, oneway !== 0),
      maxspeed,
      maxspeedDefaulted: parsed === undefined,
      name: way.tags.name,
      ref: way.tags.ref,
      bridge: way.tags.bridge && way.tags.bridge !== "no" ? 1 : 0,
      tunnel: way.tags.tunnel && way.tags.tunnel !== "no" ? 1 : 0,
      layer: Number.parseInt(way.tags.layer ?? "0", 10) || 0,
    };
    for (const key of tilesTouched(coords, z)) {
      const [xs, ys] = key.split("/");
      const x = Number(xs);
      const y = Number(ys);
      const box = padBBox(tileBBox(x, y, z), TILE_PAD_DEG);
      const parts = clipPolyline(coords, box);
      if (parts.length === 0) continue;
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      for (const part of parts) {
        list.push({ ...base, coords: part });
        clippedParts += 1;
      }
    }
  }
  nodes.clear();
  rawWays.length = 0;

  console.log(
    `  binning: ${buckets.size.toLocaleString()} tiles, ${clippedParts.toLocaleString()} clipped parts, ${dropped.toLocaleString()} dropped, ${defaulted.toLocaleString()} defaulted maxspeed  ${memMB()}`,
  );
  let written = 0;
  for (const [key, list] of buckets) {
    const [xs, ys] = key.split("/");
    mergeAndWrite(outDir, z, Number(xs), Number(ys), list);
    written += 1;
  }
  buckets.clear();
  console.log(`  wrote/merged ${written.toLocaleString()} tiles for ${region} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

function dirSize(dir) {
  let total = 0;
  let files = 0;
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else {
        total += st.size;
        files += 1;
      }
    }
  };
  walk(dir);
  return { total, files };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node scripts/build-road-tiles.mjs [--regions tennessee,virginia,north-carolina] [--z 12] [--out public/data/roads] [--download]`);
    return;
  }

  fs.mkdirSync(args.out, { recursive: true });

  const free = (() => {
    try {
      return fs.statfsSync ? undefined : undefined;
    } catch {
      return undefined;
    }
  })();
  void free;

  if (args.download) {
    for (const r of args.regions) await maybeDownload(r);
  }

  const missing = args.manifestOnly ? [] : args.regions.filter((r) => !fs.existsSync(pbfLocalPath(r)));
  if (missing.length) {
    console.error(`Missing PBFs for: ${missing.join(", ")}`);
    console.error(`Place them in ${RAW} or re-run with --download.`);
    for (const r of missing) console.error(`  ${GEO_BASE}/${REGIONS[r]}`);
    process.exit(1);
  }

  console.log(`Building z${args.z} tiles -> ${args.out}`);
  console.log(`Regions: ${args.regions.join(", ")}`);
  if (!args.manifestOnly) {
    for (const region of args.regions) {
      await processRegion(region, args.z, args.out);
      console.log(`REGION_DONE ${region}`);
      if (global.gc) global.gc();
    }
  }
  if (args.noManifest) return;

  const byY = listExistingTiles(args.out, args.z);
  const tiles = {};
  let tileCount = 0;
  for (const [y, xs] of [...byY.entries()].sort((a, b) => a[0] - b[0])) {
    tiles[y] = xs;
    tileCount += xs.length;
  }
  const { total, files } = dirSize(args.out);
  const threeStateBytes = total;
  const usEstimate = threeStateBytes * (AREA_CONUS_KM2 / AREA_TN_VA_NC_KM2);
  const planetEstimate = usEstimate * PLANET_ROAD_FACTOR;
  const manifest = {
    version: 1,
    z: args.z,
    regions: args.regions,
    attribution: "© OpenStreetMap contributors (ODbL)",
    source: "https://download.geofabrik.de/",
    format: {
      type: "quantized-json",
      scale: QUANT_SCALE,
      padDeg: TILE_PAD_DEG,
      skipHighway: ["service"],
    },
    tileCount,
    bytes: total,
    fileCount: files,
    estimate: {
      note: "Area-proportional sketch from this run; road density varies.",
      thisExtractMiB: +(total / 1048576).toFixed(2),
      contiguousUSMiB: +((usEstimate / 1048576).toFixed(0)),
      planetMiB: +((planetEstimate / 1048576).toFixed(0)),
      usAreaFactor: +(AREA_CONUS_KM2 / AREA_TN_VA_NC_KM2).toFixed(2),
      planetVsUSFactor: PLANET_ROAD_FACTOR,
      commandUS: "node scripts/build-road-tiles.mjs --regions us --z 12 --download",
      commandPlanet: "node scripts/build-road-tiles.mjs --regions planet --z 12 --download",
    },
    tiles,
  };
  fs.writeFileSync(path.join(args.out, "manifest.json"), JSON.stringify(manifest));
  console.log(
    `\nDone. ${tileCount.toLocaleString()} tiles, ${(total / 1048576).toFixed(2)} MiB on disk.`,
  );
  console.log(
    `Estimates: contiguous US ~${manifest.estimate.contiguousUSMiB} MiB, planet ~${manifest.estimate.planetMiB} MiB (very rough).`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
