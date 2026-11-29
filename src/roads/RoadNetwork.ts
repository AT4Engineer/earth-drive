import { Credit, type Viewer } from "cesium";
import { RoadGraph, type RoadHit, type RoadQuery } from "./RoadGraph";
import { addRoadOverlay, type RoadOverlayHandle } from "./RoadOverlay";
import {
  ROAD_TILE_Z,
  decodeRoadTile,
  lonLatToTile,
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
  /** In-flight ribbon build, so overlapping setCenter calls never build twice. */
  building?: Promise<void>;
  lastUsed: number;
};

const DEFAULT_RING = 2;
const DEFAULT_CACHE = 48;
const UPDATE_MIN_M = 400;
const MAX_PARALLEL_BUILDS = 2;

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
  private activeBuilds = 0;
  private readonly buildQueue: Array<() => void> = [];
  private loads = 0;
  private failed = 0;
  private lastCenter?: { longitude: number; latitude: number };
  private creditAdded = false;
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

    const center = tilesInRing(longitude, latitude, 0, this.z)[0];
    const present = needed
      .filter((t) => !this.manifest || manifestHasTile(this.manifest, t.x, t.y))
      // Build the car's own tile first, then outward.
      .sort((a, b) =>
        center
          ? Math.max(Math.abs(a.x - center.x), Math.abs(a.y - center.y)) -
            Math.max(Math.abs(b.x - center.x), Math.abs(b.y - center.y))
          : 0,
      );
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

    // Ribbon heights come from the terrain provider at a fixed level, so they
    // no longer depend on what the globe has rendered and need no rebuild.
    const overlays = present.map((t) => this.ensureTile(tileKey(this.z, t.x, t.y), true));
    if (awaitOverlays) {
      // Only block on the car's own tile; the rest of the ring fills in behind.
      await overlays[0];
    }
    void Promise.all(overlays);
  }

  /** Top-of-asphalt height at lon/lat from the loaded ribbons, if any. */
  surfaceHeight(longitude: number, latitude: number, near?: number): number | undefined {
    const key = this.keyFor(longitude, latitude);
    const own = this.cache.get(key)?.overlay?.surfaceHeight(longitude, latitude, near);
    if (own !== undefined) return own;
    for (const entry of this.cache.values()) {
      const h = entry.overlay?.surfaceHeight(longitude, latitude, near);
      if (h !== undefined) return h;
    }
    return undefined;
  }

  /** Deck height of a specific way near lon/lat (bridges stay on their deck). */
  deckHeight(wayId: number, longitude: number, latitude: number): number | undefined {
    const key = this.keyFor(longitude, latitude);
    const own = this.cache.get(key)?.overlay?.deckHeightForWay(wayId, longitude, latitude);
    if (own !== undefined) return own;
    for (const entry of this.cache.values()) {
      const h = entry.overlay?.deckHeightForWay(wayId, longitude, latitude);
      if (h !== undefined) return h;
    }
    return undefined;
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


  destroy(): void {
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
      if (withOverlay) await this.buildOverlay(existing);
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

  /** Graphs for every manifest tile in a lon/lat box (GPS corridor), capped. */
  async graphsForBBox(west: number, south: number, east: number, north: number, maxTiles = 49): Promise<RoadGraph[]> {
    const a = lonLatToTile(west, north, this.z);
    const b = lonLatToTile(east, south, this.z);
    const keys: string[] = [];
    for (let y = a.y; y <= b.y; y += 1) {
      for (let x = a.x; x <= b.x; x += 1) {
        if (this.manifest && !manifestHasTile(this.manifest, x, y)) continue;
        keys.push(tileKey(this.z, x, y));
      }
    }
    if (keys.length > maxTiles) throw new Error(`Route corridor needs ${keys.length} road tiles (max ${maxTiles}); pick a closer destination.`);
    const out: RoadGraph[] = [];
    const queue = [...keys];
    const worker = async () => {
      while (queue.length) {
        const key = queue.shift()!;
        const entry = await this.ensureTile(key, false);
        if (entry) out.push(entry.graph);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return out;
  }

  /** Graphs currently in memory (minimap). */
  loadedGraphs(): RoadGraph[] {
    return [...this.cache.values()].map((e) => e.graph);
  }

  /** Safe mode: drop every road mesh and stop building new ones. */
  disableOverlays(): void {
    this.overlaysEnabled = false;
    for (const entry of this.cache.values()) {
      entry.overlay?.destroy();
      entry.overlay = undefined;
    }
  }

  /** Google 3D Tiles already show real asphalt and paint; skip our meshes. */
  overlaysEnabled = true;

  private buildOverlay(entry: CacheEntry): Promise<void> {
    if (entry.overlay || !this.overlaysEnabled) return Promise.resolve();
    if (!entry.building) {
      entry.building = this.runLimited(() => {
        // Skip work for tiles that left the ring while queued.
        if (this.cache.get(entry.key) !== entry || !this.inRing(entry.key)) return Promise.resolve(undefined);
        return addRoadOverlay(this.viewer, entry.graph);
      })
        .then((overlay) => {
          if (!overlay) return;
          // Tile may have been evicted or left the ring while building.
          if (this.cache.get(entry.key) !== entry || (this.lastCenter && !this.inRing(entry.key))) {
            overlay.destroy();
          } else {
            entry.overlay = overlay;
          }
        })
        .catch((error: unknown) => {
          console.warn(`Road overlay ${entry.key} failed:`, error);
        })
        .finally(() => {
          entry.building = undefined;
        });
    }
    return entry.building;
  }

  /**
   * Ribbon builds sample terrain tiles straight from the provider (unthrottled),
   * so cap how many run at once; 25 parallel builds exhausted Chrome's
   * request slots (net::ERR_INSUFFICIENT_RESOURCES) and dropped heights.
   */
  private runLimited<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.activeBuilds += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            this.activeBuilds -= 1;
            this.buildQueue.shift()?.();
          });
      };
      if (this.activeBuilds < MAX_PARALLEL_BUILDS) start();
      else this.buildQueue.push(start);
    });
  }

  private inRing(key: string): boolean {
    if (!this.lastCenter) return true;
    const { x, y } = parseTileKey(key);
    const c = tilesInRing(this.lastCenter.longitude, this.lastCenter.latitude, 0, this.z)[0];
    return !c || (Math.abs(x - c.x) <= this.ring && Math.abs(y - c.y) <= this.ring);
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
      this.cache.set(key, entry);
      if (withOverlay) await this.buildOverlay(entry);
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
