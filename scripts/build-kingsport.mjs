#!/usr/bin/env node
// Kingsport detail bundle: OSM (Tennessee extract) + Terrarium DEM -> 250 m cells
// in public/data/kingsport/. Usage: node scripts/build-kingsport.mjs
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createRequire } from "node:module";
import { PNG } from "pngjs";
const require = createRequire(import.meta.url);
const parseOSM = require("osm-pbf-parser");

const ROOT = path.resolve(import.meta.dirname, "..");
const PBF = path.join(ROOT, "data-raw/tennessee-latest.osm.pbf");
const OUT = path.join(ROOT, "public/data/kingsport");
const S0 = 36.48, N0 = 36.60, W0 = -82.64, E0 = -82.47;
const PAD = 0.004;
const CELL_M = 250;
const DLAT = CELL_M / 110540;
const MLON = 111320 * Math.cos((36.54 * Math.PI) / 180);
const DLON = CELL_M / MLON;
const NX = Math.ceil((E0 - W0) / DLON);
const NY = Math.ceil((N0 - S0) / DLAT);
const GRID_N = 26; // 25 x 10 m + edge
const GRID_S = 10;
const Q = 1e6;
const DOWNTOWN = { s: 36.5395, n: 36.5565, w: -82.5715, e: -82.5500 };
const inDowntown = (lon, lat) => lat > DOWNTOWN.s && lat < DOWNTOWN.n && lon > DOWNTOWN.w && lon < DOWNTOWN.e;

// ---------------------------------------------------------------- DEM
const Z = 15;
const tiles = new Map();
function tileXY(lon, lat) {
  const n = 2 ** Z;
  const x = ((lon + 180) / 360) * n;
  const r = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  return [x, y];
}
function tileData(tx, ty) {
  const k = `${tx}_${ty}`;
  if (!tiles.has(k)) {
    const f = path.join(ROOT, `data-raw/terrarium/${Z}_${tx}_${ty}.png`);
    tiles.set(k, fs.existsSync(f) ? PNG.sync.read(fs.readFileSync(f)) : null);
  }
  return tiles.get(k);
}
function demPx(px, py) {
  const tx = Math.floor(px / 256), ty = Math.floor(py / 256);
  const t = tileData(tx, ty);
  if (!t) return NaN;
  const ix = Math.min(255, Math.max(0, Math.floor(px - tx * 256)));
  const iy = Math.min(255, Math.max(0, Math.floor(py - ty * 256)));
  const o = (iy * 256 + ix) * 4;
  return t.data[o] * 256 + t.data[o + 1] + t.data[o + 2] / 256 - 32768;
}
function demMsl(lon, lat) {
  const [x, y] = tileXY(lon, lat);
  const px = x * 256 - 0.5, py = y * 256 - 0.5;
  const x0 = Math.floor(px), y0 = Math.floor(py), fx = px - x0, fy = py - y0;
  const a = demPx(x0, y0), b = demPx(x0 + 1, y0), c = demPx(x0, y0 + 1), d = demPx(x0 + 1, y0 + 1);
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}
// Geoid (EGM) offset calibrated against Cesium World Terrain at Stone Dr (347.5 m ellipsoid).
const GEOID = 347.5 - demMsl(-82.54748, 36.55895);
const demH = (lon, lat) => demMsl(lon, lat) + GEOID;
console.log("geoid offset", GEOID.toFixed(2));

// ---------------------------------------------------------------- OSM pass
const nodes = new Map(); // id -> [lon, lat]
const pointNodes = []; // {lon, lat, tags}
const ways = []; // {tags, refs}
const inPad = (lon, lat) => lat > S0 - PAD && lat < N0 + PAD && lon > W0 - PAD && lon < E0 + PAD;
const POINT_KEYS = (t) =>
  t.highway === "traffic_signals" || t.highway === "stop" || t.highway === "street_lamp" || t.highway === "crossing" ||
  t.natural === "tree" || t.power === "pole" || t.highway === "give_way";
let wayCount = 0;
const t0 = Date.now();
await pipeline(
  fs.createReadStream(PBF),
  parseOSM(),
  new Transform({
    objectMode: true,
    transform(items, _e, cb) {
      for (const it of items) {
        if (it.type === "node") {
          if (!inPad(it.lon, it.lat)) continue;
          nodes.set(it.id, [it.lon, it.lat]);
          if (it.tags && POINT_KEYS(it.tags)) pointNodes.push({ id: it.id, lon: it.lon, lat: it.lat, tags: it.tags });
        } else if (it.type === "way") {
          const t = it.tags || {};
          if (!(t.highway || t.building || t.amenity === "parking" || t.natural === "tree_row")) continue;
          let any = false;
          for (const r of it.refs) if (nodes.has(r)) { any = true; break; }
          if (!any) continue;
          ways.push({ id: it.id, tags: t, refs: it.refs });
          wayCount += 1;
        }
      }
      cb();
    },
  }),
);
console.log(`parsed: ${nodes.size} nodes, ${wayCount} ways, ${pointNodes.length} points in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

// ---------------------------------------------------------------- helpers
const cellOf = (lon, lat) => [Math.floor((lon - W0) / DLON), Math.floor((lat - S0) / DLAT)];
const cells = new Map();
function cell(cx, cy) {
  if (cx < 0 || cy < 0 || cx >= NX || cy >= NY) return null;
  const k = `${cx}_${cy}`;
  if (!cells.has(k)) {
    const o = [W0 + cx * DLON, S0 + cy * DLAT];
    cells.set(k, { cx, cy, o, r: [], j: [], x: [], b: [], p: [], k: [] });
  }
  return cells.get(k);
}
const qx = (c, lon) => Math.round((lon - c.o[0]) * Q);
const qy = (c, lat) => Math.round((lat - c.o[1]) * Q);
const ROAD_CLASSES = {
  motorway: 1, trunk: 2, primary: 3, secondary: 4, tertiary: 5, unclassified: 6, residential: 7, living_street: 8, service: 9,
  motorway_link: 11, trunk_link: 12, primary_link: 13, secondary_link: 14, tertiary_link: 15,
};
function laneDefault(h) {
  if (h === "motorway") return 4;
  if (h === "trunk" || h === "primary") return 4;
  if (h.endsWith("_link") || h === "service" || h === "living_street") return 1;
  return 2;
}
function widthFor(h, lanes, t) {
  const w = parseFloat(t.width);
  if (Number.isFinite(w) && w > 2 && w < 40) return w;
  if (h === "service") return t.service === "parking_aisle" || t.service === "driveway" ? 3.2 : 4.5;
  if (h === "residential" || h === "unclassified" || h === "living_street") return Math.max(6.0, lanes * 3.1);
  return lanes * 3.5 + 0.7;
}
const mps = (v) => {
  if (!v) return 0;
  const m = /(\d+)/.exec(v);
  return m ? parseInt(m[1], 10) : 0;
};

// ---------------------------------------------------------------- roads
const roadWays = [];
const arms = new Map(); // node id -> {n, wmax, ways:Set}
for (const w of ways) {
  const h = w.tags.highway;
  if (!h || !(h in ROAD_CLASSES) || w.tags.area === "yes") continue;
  if (h === "service" && (w.tags.service === "driveway" || w.tags.access === "private")) continue;
  const lanes = Math.max(1, Math.min(8, parseInt(w.tags.lanes, 10) || laneDefault(h)));
  const width = widthFor(h, lanes, w.tags);
  const pts = [];
  for (const r of w.refs) { const n = nodes.get(r); if (n) pts.push({ id: r, lon: n[0], lat: n[1] }); }
  if (pts.length < 2) continue;
  const rw = { w, h, lanes, width, pts, oneway: w.tags.oneway === "yes" || h === "motorway" || h.endsWith("_link") && w.tags.oneway !== "no" };
  roadWays.push(rw);
  pts.forEach((p, i) => {
    const a = arms.get(p.id) || { n: 0, wmax: 0, side: false };
    a.n += i === 0 || i === pts.length - 1 ? 1 : 2;
    a.wmax = Math.max(a.wmax, width);
    arms.set(p.id, a);
  });
}
const isJunction = (id) => (arms.get(id)?.n ?? 0) >= 3;
const crossingIds = new Map(pointNodes.filter((p) => p.tags.highway === "crossing" || p.tags.crossing).map((p) => [p.id, p]));
const stopIds = new Map(pointNodes.filter((p) => p.tags.highway === "stop").map((p) => [p.id, p]));
const signalIds = new Map(pointNodes.filter((p) => p.tags.highway === "traffic_signals").map((p) => [p.id, p]));

// Road segment index for street-tree placement.
const segGrid = new Map();
const SG = 0.0005;
function segAdd(a, b, half) {
  const minx = Math.floor(Math.min(a.lon, b.lon) / SG), maxx = Math.floor(Math.max(a.lon, b.lon) / SG);
  const miny = Math.floor(Math.min(a.lat, b.lat) / SG), maxy = Math.floor(Math.max(a.lat, b.lat) / SG);
  for (let x = minx; x <= maxx; x++) for (let y = miny; y <= maxy; y++) {
    const k = x * 100000 + y;
    if (!segGrid.has(k)) segGrid.set(k, []);
    segGrid.get(k).push([a.lon, a.lat, b.lon, b.lat, half]);
  }
}
function nearRoad(lon, lat, margin) {
  const k = Math.floor(lon / SG) * 100000 + Math.floor(lat / SG);
  for (const dx of [-100000, 0, 100000]) for (const dy of [-1, 0, 1]) {
    for (const s of segGrid.get(k + dx + dy) || []) {
      const ax = (s[0] - lon) * MLON, ay = (s[1] - lat) * 110540, bx = (s[2] - lon) * MLON, by = (s[3] - lat) * 110540;
      const vx = bx - ax, vy = by - ay, L = vx * vx + vy * vy || 1;
      const t = Math.max(0, Math.min(1, -(ax * vx + ay * vy) / L));
      const d = Math.hypot(ax + vx * t, ay + vy * t);
      if (d < s[4] + margin) return true;
    }
  }
  return false;
}

for (const rw of roadWays) {
  const { w, h, lanes, width, pts } = rw;
  const t = w.tags;
  const urban = h !== "motorway" && h !== "trunk" && !h.endsWith("_link") && h !== "service";
  let swL = false, swR = false;
  const sw = t.sidewalk;
  if (sw === "both") swL = swR = true;
  else if (sw === "left") swL = true;
  else if (sw === "right") swR = true;
  else if (sw === "no" || sw === "none" || sw === "separate") { /* none */ }
  else if (urban) {
    const mid = pts[Math.floor(pts.length / 2)];
    const dt = inDowntown(mid.lon, mid.lat);
    if (dt && h !== "service") swL = swR = true;
    else if (h === "primary" || h === "secondary") swL = swR = true;
  }
  const bridge = t.bridge && t.bridge !== "no";
  const tunnel = t.tunnel && t.tunnel !== "no";
  const flags = (rw.oneway ? 1 : 0) | (bridge ? 2 : 0) | (tunnel ? 4 : 0) | (swL ? 8 : 0) | (swR ? 16 : 0);
  const half = width / 2 + (swL || swR ? 2.2 : 0.3);
  for (let i = 1; i < pts.length; i++) segAdd(pts[i - 1], pts[i], half);
  // Bridge deck: straight line between abutments (terrain at the ends).
  let deck = null;
  if (bridge) {
    const hA = demH(pts[0].lon, pts[0].lat), hB = demH(pts[pts.length - 1].lon, pts[pts.length - 1].lat);
    let total = 0; const acc = [0];
    for (let i = 1; i < pts.length; i++) { total += Math.hypot((pts[i].lon - pts[i - 1].lon) * MLON, (pts[i].lat - pts[i - 1].lat) * 110540); acc.push(total); }
    deck = acc.map((s) => hA + (hB - hA) * (total ? s / total : 0));
  }
  // Split into runs per cell (by segment midpoint).
  let run = null, runCell;
  const flush = () => {
    if (run && run.length >= 2 && runCell) {
      const c = runCell;
      const coords = [];
      for (const p of run) coords.push(qx(c, p.lon), qy(c, p.lat));
      const rec = [ROAD_CLASSES[h], lanes, Math.round(width * 10), flags, mps(t.maxspeed), coords,
        run.map((p) => (isJunction(p.id) ? 1 : 0)).join(""), deck ? run.map((p) => Math.round(p.z * 10)) : 0];
      c.r.push(rec);
    }
  };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (deck) { a.z = deck[i - 1]; b.z = deck[i]; }
    const [cx, cy] = cellOf((a.lon + b.lon) / 2, (a.lat + b.lat) / 2);
    const c = cell(cx, cy);
    if (c !== runCell) { flush(); run = [a]; runCell = c; }
    run.push(b);
  }
  flush();
  // Crossings / stops on this way: heading from neighbours.
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const isX = crossingIds.has(p.id), isStop = stopIds.has(p.id);
    if (!isX && !isStop) continue;
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const hd = Math.atan2((b.lon - a.lon) * MLON, (b.lat - a.lat) * 110540);
    const c = cell(...cellOf(p.lon, p.lat));
    if (!c) continue;
    if (isX && h !== "footway") c.x.push([qx(c, p.lon), qy(c, p.lat), Math.round(hd * 1000), Math.round(width * 10)]);
    if (isStop) {
      // Stop sign on the right side of the approach (OSM direction=forward/backward).
      const back = (stopIds.get(p.id).tags.direction || "forward") === "backward";
      const dir = back ? hd + Math.PI : hd;
      c.p.push([3, qx(c, p.lon), qy(c, p.lat), Math.round(dir * 1000), Math.round(width * 10)]);
    }
  }
  // Speed-limit signs: start of the way and every ~400 m.
  const ms = mps(t.maxspeed);
  if (ms && urban) {
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const d = Math.hypot((b.lon - a.lon) * MLON, (b.lat - a.lat) * 110540);
      if (i === 1 || acc > 400) {
        const hd = Math.atan2((b.lon - a.lon) * MLON, (b.lat - a.lat) * 110540);
        const c = cell(...cellOf(a.lon, a.lat));
        if (c) c.p.push([7, qx(c, a.lon), qy(c, a.lat), Math.round(hd * 1000), Math.round(width * 10), ms]);
        acc = 0;
      }
      acc += d;
    }
  }
}
// Junction discs.
for (const [id, a] of arms) {
  if (a.n < 3) continue;
  const n = nodes.get(id);
  const c = n && cell(...cellOf(n[0], n[1]));
  if (!c) continue;
  c.j.push([qx(c, n[0]), qy(c, n[1]), Math.round((a.wmax / 2 + 0.6) * 10)]);
}

// ---------------------------------------------------------------- buildings / parking
const bGrid = new Map();
function bAdd(minx, miny, maxx, maxy) {
  for (let x = Math.floor(minx / SG); x <= Math.floor(maxx / SG); x++)
    for (let y = Math.floor(miny / SG); y <= Math.floor(maxy / SG); y++) {
      const k = x * 100000 + y;
      if (!bGrid.has(k)) bGrid.set(k, []);
      bGrid.get(k).push([minx, miny, maxx, maxy]);
    }
}
function inBuilding(lon, lat, m) {
  const dx = m / MLON, dy = m / 110540;
  for (const b of bGrid.get(Math.floor(lon / SG) * 100000 + Math.floor(lat / SG)) || [])
    if (lon > b[0] - dx && lon < b[2] + dx && lat > b[1] - dy && lat < b[3] + dy) return true;
  return false;
}
let nb = 0;
for (const w of ways) {
  const t = w.tags;
  const isB = t.building && t.building !== "no";
  const isP = t.amenity === "parking" && t.parking !== "underground" && t.parking !== "multi-storey";
  if (!isB && !isP) continue;
  const ring = [];
  for (const r of w.refs) { const n = nodes.get(r); if (n) ring.push(n); }
  if (ring.length < 4 || w.refs[0] !== w.refs[w.refs.length - 1]) continue;
  ring.pop();
  let cxs = 0, cys = 0, minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9, area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x, y] = ring[i]; cxs += x; cys += y;
    minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y);
    const [x2, y2] = ring[(i + 1) % ring.length];
    area += (x * MLON) * (y2 * 110540) - (x2 * MLON) * (y * 110540);
  }
  area = Math.abs(area) / 2;
  const clon = cxs / ring.length, clat = cys / ring.length;
  const c = cell(...cellOf(clon, clat));
  if (!c) continue;
  const coords = [];
  for (const [x, y] of ring) coords.push(qx(c, x), qy(c, y));
  if (isP) { if (area > 150) c.k.push(coords); continue; }
  const b = t.building;
  const dt = inDowntown(clon, clat);
  let kind;
  if (["house", "detached", "semidetached_house", "bungalow", "cabin", "farm"].includes(b)) kind = 1;
  else if (["garage", "garages", "shed", "carport", "roof"].includes(b)) kind = 6;
  else if (["church", "chapel", "cathedral", "civic", "government", "public", "school", "university", "hospital"].includes(b)) kind = 7;
  else if (["industrial", "warehouse", "manufacture", "factory"].includes(b)) kind = 4;
  else if (["apartments", "dormitory", "hotel"].includes(b)) kind = 5;
  else if (["commercial", "retail", "office", "supermarket"].includes(b)) kind = dt ? 2 : 3;
  else if (b === "residential") kind = area < 300 ? 1 : 5;
  else kind = dt ? 2 : area < 260 ? 1 : 3; // building=yes
  let hgt = parseFloat(t.height);
  const lv = parseFloat(t["building:levels"]);
  if (!Number.isFinite(hgt)) {
    if (Number.isFinite(lv)) hgt = lv * 3.3 + (kind === 1 ? 2.2 : 0.8);
    else hgt = { 1: 6.8, 2: 11, 3: 6.5, 4: 8.5, 5: 11, 6: 3.2, 7: 11 }[kind];
    if (kind === 3 && area > 3000) hgt = 8;
  }
  hgt = Math.max(2.5, Math.min(hgt, 120));
  c.b.push([kind, Math.round(hgt * 10), coords]);
  bAdd(minx, miny, maxx, maxy);
  nb += 1;
}
console.log("buildings", nb);

// ---------------------------------------------------------------- props
let rnd = 12345;
const rand = () => ((rnd = (rnd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
for (const p of pointNodes) {
  const c = cell(...cellOf(p.lon, p.lat));
  if (!c) continue;
  const t = p.tags;
  if (t.highway === "street_lamp") c.p.push([1, qx(c, p.lon), qy(c, p.lat), 0, 0]);
  else if (t.highway === "traffic_signals") c.p.push([2, qx(c, p.lon), qy(c, p.lat), 0, Math.round((arms.get(p.id)?.wmax ?? 8) * 10)]);
  else if (t.natural === "tree") c.p.push([/(needle|conifer)/.test(t.leaf_type || "") ? 5 : 4, qx(c, p.lon), qy(c, p.lat), Math.round(rand() * 6283), 0]);
  else if (t.power === "pole") c.p.push([6, qx(c, p.lon), qy(c, p.lat), 0, 0]);
}
// Tree rows.
for (const w of ways) {
  if (w.tags.natural !== "tree_row") continue;
  const pts = w.refs.map((r) => nodes.get(r)).filter(Boolean);
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot((pts[i][0] - pts[i - 1][0]) * MLON, (pts[i][1] - pts[i - 1][1]) * 110540);
    for (let s = 0; s < d; s += 9) {
      const f = s / d, lon = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, lat = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f;
      const c = cell(...cellOf(lon, lat));
      if (c) c.p.push([4, qx(c, lon), qy(c, lat), Math.round(rand() * 6283), 0]);
    }
  }
}
// Procedural street trees + streetlights along residential/tertiary streets, and lights downtown.
let nTrees = 0, nLamps = 0;
for (const rw of roadWays) {
  const { h, width, pts } = rw;
  const resid = h === "residential" || h === "tertiary" || h === "unclassified";
  const lightsToo = resid || h === "secondary" || h === "primary";
  if (!lightsToo) continue;
  let acc = 0, accL = rand() * 40;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const dx = (b.lon - a.lon) * MLON, dy = (b.lat - a.lat) * 110540, d = Math.hypot(dx, dy);
    if (d < 1) continue;
    const ux = dx / d, uy = dy / d; // along; right normal = (uy, -ux)
    for (let s = 0; s < d; s += 2) {
      acc += 2; accL += 2;
      const lon0 = a.lon + (b.lon - a.lon) * (s / d), lat0 = a.lat + (b.lat - a.lat) * (s / d);
      if (resid && acc > 20 + rand() * 10) {
        acc = 0;
        for (const side of [1, -1]) {
          if (rand() < 0.45) continue;
          const off = width / 2 + 3.2 + rand() * 3.5;
          const lon = lon0 + (uy * side * off) / MLON, lat = lat0 + (-ux * side * off) / 110540;
          if (inDowntown(lon, lat) || inBuilding(lon, lat, 2.5) || nearRoad(lon, lat, 1.5)) continue;
          const c = cell(...cellOf(lon, lat));
          if (!c) continue;
          c.p.push([rand() < 0.22 ? 5 : 4, qx(c, lon), qy(c, lat), Math.round(rand() * 6283), Math.round((0.75 + rand() * 0.6) * 100)]);
          nTrees += 1;
        }
      }
      const lampEvery = inDowntown(lon0, lat0) ? 28 : h === "primary" || h === "secondary" ? 45 : 70;
      if (accL > lampEvery) {
        accL = 0;
        const side = inDowntown(lon0, lat0) ? (rand() < 0.5 ? 1 : -1) : 1;
        const off = width / 2 + (inDowntown(lon0, lat0) ? 1.9 : 1.2);
        const lon = lon0 + (uy * side * off) / MLON, lat = lat0 + (-ux * side * off) / 110540;
        if (inBuilding(lon, lat, 0.5)) continue;
        const c = cell(...cellOf(lon, lat));
        if (!c) continue;
        // heading: arm points toward the road (left of +normal side)
        const hd = Math.atan2(-uy * side, ux * side);
        c.p.push([1, qx(c, lon), qy(c, lat), Math.round(hd * 1000), 0]);
        nLamps += 1;
      }
    }
  }
}
console.log("procedural trees", nTrees, "lamps", nLamps);

// ---------------------------------------------------------------- heights + write
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
let bytes = 0;
const index = [];
for (const c of cells.values()) {
  if (!c.r.length && !c.b.length && !c.p.length) continue;
  const g = new Int16Array(GRID_N * GRID_N);
  for (let iy = 0; iy < GRID_N; iy++)
    for (let ix = 0; ix < GRID_N; ix++) {
      const lon = c.o[0] + (ix * GRID_S) / MLON, lat = c.o[1] + (iy * GRID_S) / 110540;
      g[iy * GRID_N + ix] = Math.round(demH(lon, lat) * 10);
    }
  const out = { o: c.o, g: Buffer.from(g.buffer).toString("base64"), r: c.r, j: c.j, x: c.x, b: c.b, p: c.p, k: c.k };
  const s = JSON.stringify(out);
  fs.writeFileSync(path.join(OUT, `${c.cx}_${c.cy}.json`), s);
  bytes += s.length;
  index.push([c.cx, c.cy]);
}
fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify({
  version: 1, s: S0, w: W0, n: N0, e: E0, dLat: DLAT, dLon: DLON, mLon: MLON, cellM: CELL_M, gridN: GRID_N, gridS: GRID_S, q: Q,
  geoid: GEOID, cells: index, attribution: "© OpenStreetMap contributors (ODbL); elevation: Mapzen/AWS Terrain Tiles (USGS 3DEP)",
}));
console.log(`cells ${index.length}, ${(bytes / 1e6).toFixed(1)} MB`);
