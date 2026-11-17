import { Cartographic, Credit, type Viewer } from "cesium";
import { RoadGraph, type RoadHit, type RoadQuery } from "./RoadGraph";
import { addRoadOverlay, type RoadOverlayHandle } from "./RoadOverlay";
import {
  ROAD_TILE_Z,
  decodeRoadTile,
  manifestHasTile,
  parseTileKey,
  tileKey,
  tilesInRing,
  roadTilesBaseUrl,
  type RoadManifest,
  type RoadTileJson,
} from "./roadTile";

export type TileStats = {
  loaded: number;
  overlays: number;
  inflight: number;
  ring: number;
  cache: number;
  evictions: number;
  loads: number;
  failed: number;
  lastCenter?: { longitude: number; latitude: number };
  keys: string[];
};

export type TileLoadEvent = {
  type: "load" | "unload" | "evict" | "fail";
  key: string;
  at: number;
};

type CacheEntry = {
  key: string;
  graph: RoadGraph;
  overlay?: RoadOverlayHandle;
  lastUsed: number;
};

const DEFAULT_RING = 2;
const DEFAULT_CACHE = 48;
const UPDATE_MIN_M = 400;

const METERS_PER_DEG_LAT = 110540;

export class RoadNetwork implements RoadQuery {
  private readonly viewer: Viewer;
  private readonly z: number;
  private readonly ring: number;
  private readonly cacheMax: number;
  private readonly baseUrl: string;
  private manifest?: RoadManifest;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<CacheEntry | undefined>>();
  private evictions = 0;
  private loads = 0;
  private failed = 0;
  private lastCenter?: { longitude: number; latitude: number };
  private creditAdded = false;
  private rebuildTimer: ReturnType<typeof setTimeout> | undefined;
  private rebuildGen = 0;
  readonly events: TileLoadEvent[] = [];

  constructor(
    viewer: Viewer,
    options?: {
      z?: number;
      ring?: number;
      cacheMax?: number;
      baseUrl?: string;
    },
  ) {
    this.viewer = viewer;
    this.z = options?.z ?? ROAD_TILE_Z;
    this.ring = options?.ring ?? DEFAULT_RING;
    this.cacheMax = options?.cacheMax ?? DEFAULT_CACHE;
    this.baseUrl = (options?.baseUrl ?? roadTilesBaseUrl()).replace(/\/$/, "");
  }

  async initialize(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/manifest.json`);
      if (!response.ok) return false;
      this.manifest = (await response.json()) as RoadManifest;
      this.addCredit();
      console.info(
        `Road tiles: z${this.manifest.z}, ${this.manifest.tileCount} tiles in manifest.`,
      );
      return true;
    } catch (error) {
      console.warn("Road tile manifest not available.", error);
      return false;
    }
  }

  get ready(): boolean {
    return Boolean(this.manifest);
  }

  getStats(): TileStats {
    let overlays = 0;
    const keys: string[] = [];
    for (const e of this.cache.values()) {
      keys.push(e.key);
      if (e.overlay) overlays += 1;
    }
    return {
      loaded: this.cache.size,
      overlays,
      inflight: this.inflight.size,
      ring: this.ring,
      cache: this.cacheMax,
      evictions: this.evictions,
      loads: this.loads,
      failed: this.failed,
      lastCenter: this.lastCenter,
      keys,
    };
  }

  /**
   * Load the ring around lon/lat and dispose overlays that left the ring.
   * Graphs stay in the LRU until the cache max is exceeded.
   */
  async setCenter(
    longitude: number,
    latitude: number,
    forceOrOpts: boolean | { force?: boolean; awaitOverlays?: boolean } = false,
  ): Promise<void> {
    if (!this.manifest) return;
    const force = typeof forceOrOpts === "boolean" ? forceOrOpts : Boolean(forceOrOpts.force);
    const awaitOverlays = typeof forceOrOpts === "boolean" ? forceOrOpts : forceOrOpts.awaitOverlays !== false;
    if (!force && this.lastCenter && this.movedMeters(this.lastCenter, { longitude, latitude }) < UPDATE_MIN_M) {
      return;
    }
    this.lastCenter = { longitude, latitude };
    const needed = tilesInRing(longitude, latitude, this.ring, this.z);
    const neededKeys = new Set(needed.map((t) => tileKey(this.z, t.x, t.y)));

    const present = needed.filter((t) => !this.manifest || manifestHasTile(this.manifest, t.x, t.y));
    // Fetch graphs first so nearest() works even if ribbons are still building.
    await Promise.all(present.map((t) => this.ensureTile(tileKey(this.z, t.x, t.y), false)));

    for (const [key, entry] of this.cache) {
      if (neededKeys.has(key)) continue;
      if (entry.overlay) {
        entry.overlay.destroy();
        entry.overlay = undefined;
        this.note("unload", key);
      }
    }
    this.evict(neededKeys);

    if (awaitOverlays) await this.waitForTerrain(longitude, latitude);
    const overlays = present.map((t) => this.ensureTile(tileKey(this.z, t.x, t.y), true));
    if (awaitOverlays) await Promise.all(overlays);
    else void Promise.all(overlays);
    this.scheduleOverlayRebuild(neededKeys);
  }

  nearest(
    longitude: number,
    latitude: number,
    maxDistanceM = 30,
    preferredHeading?: number,
  ): RoadHit | undefined {
    let best: RoadHit | undefined;
    for (const entry of this.cache.values()) {
      const hit = entry.graph.nearest(longitude, latitude, maxDistanceM, preferredHeading);
      if (!hit) continue;
      if (!best || hit.distanceM < best.distanceM) best = hit;
    }
    if (best) {
      const key = this.keyFor(best.longitude, best.latitude);
      const entry = this.cache.get(key);
      if (entry) entry.lastUsed = performance.now();
    }
    return best;
  }


  async rebuildVisibleOverlays(keys?: Set<string>): Promise<void> {
    const targets = [...this.cache.values()].filter((e) => e.overlay && (!keys || keys.has(e.key)));
    for (const entry of targets) {
      // Build the replacement first so the road is never missing a ribbon.
      const next = await addRoadOverlay(this.viewer, entry.graph);
      entry.overlay?.destroy();
      entry.overlay = next;
    }
  }

  private scheduleOverlayRebuild(keys: Set<string>): void {
    if (this.rebuildTimer !== undefined) clearTimeout(this.rebuildTimer);
    const gen = ++this.rebuildGen;
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = undefined;
      if (gen !== this.rebuildGen) return;
      void this.rebuildVisibleOverlays(keys);
    }, 2500);
  }

  private async waitForTerrain(longitude: number, latitude: number, ms = 4000): Promise<void> {
    const carto = Cartographic.fromDegrees(longitude, latitude);
    const start = performance.now();
    let last: number | undefined;
    let stable = 0;
    while (performance.now() - start < ms) {
      const h = this.viewer.scene.globe.getHeight(carto);
      if (h !== undefined && Number.isFinite(h)) {
        if (last !== undefined && Math.abs(h - last) < 0.25) {
          stable += 1;
          if (stable >= 2) return;
        } else {
          stable = 0;
        }
        last = h;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });
    }
  }

  destroy(): void {
    if (this.rebuildTimer !== undefined) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = undefined;
    for (const entry of this.cache.values()) {
      entry.overlay?.destroy();
    }
    this.cache.clear();
    this.inflight.clear();
  }

  private keyFor(lon: number, lat: number): string {
    const tiles = tilesInRing(lon, lat, 0, this.z);
    const t = tiles[0];
    return t ? tileKey(this.z, t.x, t.y) : "";
  }

  private async ensureTile(key: string, withOverlay: boolean): Promise<CacheEntry | undefined> {
    const existing = this.cache.get(key);
    if (existing) {
      existing.lastUsed = performance.now();
      if (withOverlay && !existing.overlay) {
        existing.overlay = await addRoadOverlay(this.viewer, existing.graph);
      }
      return existing;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const work = this.fetchTile(key, withOverlay);
    this.inflight.set(key, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async fetchTile(key: string, withOverlay: boolean): Promise<CacheEntry | undefined> {
    const { z, x, y } = parseTileKey(key);
    try {
      const response = await fetch(`${this.baseUrl}/${z}/${x}/${y}.json`);
      if (!response.ok) {
        this.failed += 1;
        this.note("fail", key);
        return undefined;
      }
      const json = (await response.json()) as RoadTileJson;
      const graph = new RoadGraph(decodeRoadTile(json));
      const entry: CacheEntry = {
        key,
        graph,
        lastUsed: performance.now(),
      };
      if (withOverlay) {
        entry.overlay = await addRoadOverlay(this.viewer, graph);
      }
      this.cache.set(key, entry);
      this.loads += 1;
      this.note("load", key);
      return entry;
    } catch (error) {
      this.failed += 1;
      this.note("fail", key);
      console.warn(`Road tile ${key} failed:`, error);
      return undefined;
    }
  }

  private evict(keep: Set<string>): void {
    if (this.cache.size <= this.cacheMax) return;
    const victims = [...this.cache.values()]
      .filter((e) => !keep.has(e.key))
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const entry of victims) {
      if (this.cache.size <= this.cacheMax) break;
      entry.overlay?.destroy();
      this.cache.delete(entry.key);
      this.evictions += 1;
      this.note("evict", entry.key);
    }
  }

  private addCredit(): void {
    if (this.creditAdded) return;
    this.viewer.creditDisplay.addStaticCredit(
      new Credit("Road data © OpenStreetMap contributors (ODbL)", true),
    );
    this.creditAdded = true;
  }

  private movedMeters(
    a: { longitude: number; latitude: number },
    b: { longitude: number; latitude: number },
  ): number {
    const mx = 111320 * Math.cos((a.latitude * Math.PI) / 180);
    return Math.hypot((b.longitude - a.longitude) * mx, (b.latitude - a.latitude) * METERS_PER_DEG_LAT);
  }

  private note(type: TileLoadEvent["type"], key: string): void {
    this.events.push({ type, key, at: performance.now() });
    if (this.events.length > 4000) this.events.splice(0, this.events.length - 2000);
  }
}
