#!/usr/bin/env node
/**
 * Extract drivable highway ways for the Kingsport bbox from a Geofabrik
 * Tennessee OSM PBF. Output is a compact graph at public/data/kingsport-roads.json.
 *
 * Usage:
 *   node scripts/extract-kingsport-roads.mjs [path/to/tennessee-latest.osm.pbf]
 */
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const parseOSM = require("osm-pbf-parser");

const ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_PBF = path.join(ROOT, "data-raw", "tennessee-latest.osm.pbf");
const OUT = path.join(ROOT, "public", "data", "kingsport-roads.json");

/** about 36.47..36.60 N, -82.65..-82.45 W, plus a small pad so edge ways stay intact */
const BBOX = { south: 36.47, west: -82.65, north: 36.6, east: -82.45 };
const PAD = 0.01;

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
  "service",
]);

/** Sensible US city defaults in mph when OSM has no maxspeed. */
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

function inPaddedBbox(lat, lon) {
  return (
    lat >= BBOX.south - PAD &&
    lat <= BBOX.north + PAD &&
    lon >= BBOX.west - PAD &&
    lon <= BBOX.east + PAD
  );
}

function wayTouchesBbox(coords) {
  return coords.some(
    ([lon, lat]) =>
      lat >= BBOX.south &&
      lat <= BBOX.north &&
      lon >= BBOX.west &&
      lon <= BBOX.east,
  );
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
  if (bare) {
    const n = Number(bare[1]);
    // In the US extract, unadorned values are almost always mph.
    return Math.round(n);
  }
  return undefined;
}

function defaultMaxspeed(highway) {
  return DEFAULT_MAXSPEED_MPH[highway] ?? 25;
}

function parsePbf(pbfPath) {
  const nodes = new Map();
  const rawWays = [];
  let nodeCount = 0;
  let wayCount = 0;

  const collect = new Transform({
    objectMode: true,
    transform(items, _enc, next) {
      for (const item of items) {
        if (item.type === "node") {
          nodeCount += 1;
          if (inPaddedBbox(item.lat, item.lon)) {
            nodes.set(item.id, [item.lon, item.lat]);
          }
        } else if (item.type === "way") {
          wayCount += 1;
          const highway = item.tags?.highway;
          if (!highway || !DRIVABLE.has(highway)) continue;
          rawWays.push({
            id: item.id,
            refs: item.refs,
            tags: item.tags,
          });
        }
      }
      next();
    },
  });

  return pipeline(fs.createReadStream(pbfPath), parseOSM(), collect).then(() => ({
    nodes,
    rawWays,
    nodeCount,
    wayCount,
  }));
}

function compactGraph(nodes, rawWays) {
  const coordIndex = new Map();
  const uniqueCoords = [];
  const ways = [];
  let dropped = 0;
  let defaulted = 0;

  const indexOf = (coord) => {
    const key = `${coord[0].toFixed(6)},${coord[1].toFixed(6)}`;
    let i = coordIndex.get(key);
    if (i === undefined) {
      i = uniqueCoords.length;
      coordIndex.set(key, i);
      uniqueCoords.push([
        Math.round(coord[0] * 1e6) / 1e6,
        Math.round(coord[1] * 1e6) / 1e6,
      ]);
    }
    return i;
  };

  for (const way of rawWays) {
    const coords = [];
    for (const ref of way.refs) {
      const c = nodes.get(ref);
      if (c) coords.push(c);
    }
    if (coords.length < 2 || !wayTouchesBbox(coords)) {
      dropped += 1;
      continue;
    }

    const oneway = parseOneway(way.tags.oneway);
    if (oneway === -1) coords.reverse();
    const parsed = parseMaxspeedMph(way.tags);
    const maxspeed = parsed ?? defaultMaxspeed(way.tags.highway);
    if (parsed === undefined) defaulted += 1;

    const record = {
      id: way.id,
      n: coords.map(indexOf),
      h: way.tags.highway,
      oneway: oneway === -1 ? 1 : oneway,
      lanes: parseLanes(way.tags, oneway !== 0),
      maxspeed,
      maxspeedDefaulted: parsed === undefined,
    };
    if (way.tags.name) record.name = way.tags.name;
    if (way.tags.ref) record.ref = way.tags.ref;
    ways.push(record);
  }

  return { uniqueCoords, ways, dropped, defaulted };
}

async function main() {
  const pbfPath = path.resolve(process.argv[2] ?? DEFAULT_PBF);
  if (!fs.existsSync(pbfPath)) {
    console.error(`PBF not found: ${pbfPath}`);
    console.error("Download https://download.geofabrik.de/north-america/us/tennessee-latest.osm.pbf");
    process.exit(1);
  }

  console.log(`Reading ${pbfPath} ...`);
  const t0 = Date.now();
  const { nodes, rawWays, nodeCount, wayCount } = await parsePbf(pbfPath);
  console.log(
    `Scanned ${nodeCount.toLocaleString()} nodes, ${wayCount.toLocaleString()} ways in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  );
  console.log(`Kept ${nodes.size.toLocaleString()} nodes in padded bbox, ${rawWays.length.toLocaleString()} drivable ways`);

  const { uniqueCoords, ways, dropped, defaulted } = compactGraph(nodes, rawWays);
  const output = {
    attribution: "© OpenStreetMap contributors (ODbL)",
    source: "https://download.geofabrik.de/north-america/us/tennessee-latest.osm.pbf",
    bbox: [BBOX.west, BBOX.south, BBOX.east, BBOX.north],
    nodes: uniqueCoords,
    ways,
    stats: {
      wayCount: ways.length,
      nodeCount: uniqueCoords.length,
      droppedWays: dropped,
      maxspeedDefaulted: defaulted,
    },
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(output));
  const mb = (fs.statSync(OUT).size / (1024 * 1024)).toFixed(2);
  console.log(`Wrote ${OUT} (${mb} MiB, ${ways.length} ways, ${uniqueCoords.length} nodes, ${defaulted} maxspeed defaults)`);

  // Quick name check for screenshot targets.
  const names = new Map();
  for (const way of ways) {
    const label = way.name ?? way.ref;
    if (!label) continue;
    names.set(label, (names.get(label) ?? 0) + 1);
  }
  const interesting = [...names.keys()]
    .filter((n) => /stone|11w|broad|center|church|sullivan|watauga|fort henry|center street/i.test(n))
    .sort();
  console.log("Notable roads:", interesting.join("; ") || "(none)");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
