import {
  Cartesian3,
  ClassificationType,
  Color,
  ColorGeometryInstanceAttribute,
  CornerType,
  CorridorGeometry,
  GroundPrimitive,
  PerInstanceColorAppearance,
  GeometryInstance,
  Material,
  PolylineCollection,
  type Viewer,
} from "cesium";
import { RoadGraph } from "../roads/RoadGraph";
import type { RoadNetwork } from "../roads/RoadNetwork";
import type { CarController } from "../vehicle/CarController";

const M_LAT = 110540;
const mLon = (lat: number) => 111320 * Math.cos((lat * Math.PI) / 180);
const RIBBON = Color.fromCssColorString("#2fb8ff");

type Pt = { lon: number; lat: number };
type Step = { index: number; text: string; arrow: string; name: string };

function dist(a: Pt, b: Pt): number {
  return Math.hypot((b.lon - a.lon) * mLon(a.lat), (b.lat - a.lat) * M_LAT);
}
function bearing(a: Pt, b: Pt): number {
  return Math.atan2((b.lon - a.lon) * mLon(a.lat), (b.lat - a.lat) * M_LAT);
}
function fmtDist(m: number): string {
  const ft = m * 3.28084;
  if (ft < 1000) return `${Math.max(50, Math.round(ft / 50) * 50)} ft`;
  const mi = m / 1609.34;
  return `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
}

/** Binary min-heap keyed by f-score. */
class Heap {
  private ids: number[] = [];
  private keys: number[] = [];
  get size() { return this.ids.length; }
  push(id: number, k: number) {
    const a = this.ids, b = this.keys;
    a.push(id); b.push(k);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (b[p]! <= b[i]!) break;
      [a[p], a[i]] = [a[i]!, a[p]!]; [b[p], b[i]] = [b[i]!, b[p]!]; i = p;
    }
  }
  pop(): number {
    const a = this.ids, b = this.keys;
    const top = a[0]!;
    const lastId = a.pop()!, lastK = b.pop()!;
    if (a.length) {
      a[0] = lastId; b[0] = lastK;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < a.length && b[l]! < b[m]!) m = l;
        if (r < a.length && b[r]! < b[m]!) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i]!, a[m]!]; [b[m], b[i]] = [b[i]!, b[m]!]; i = m;
      }
    }
    return top;
  }
}

/** Global routing graph stitched from road tiles by shared node coordinates. */
class RouteGraph {
  lon: number[] = [];
  lat: number[] = [];
  adj: { to: number; cost: number; name: string }[][] = [];
  private ids = new Map<string, number>();
  node(lon: number, lat: number): number {
    const key = `${Math.round(lon * 1e6)},${Math.round(lat * 1e6)}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.lon.length;
      this.ids.set(key, id);
      this.lon.push(lon); this.lat.push(lat); this.adj.push([]);
    }
    return id;
  }
  static build(graphs: RoadGraph[]): RouteGraph {
    const g = new RouteGraph();
    const seen = new Set<string>();
    for (const tile of graphs) {
      for (const way of tile.ways) {
        const mps = Math.max(5, (way.maxspeed || 25) * 0.447);
        const name = RoadGraph.labelFor(way);
        for (let i = 0; i < way.nodes.length - 1; i += 1) {
          const a = tile.nodes[way.nodes[i]!]; const b = tile.nodes[way.nodes[i + 1]!];
          if (!a || !b) continue;
          const ia = g.node(a[0], a[1]); const ib = g.node(b[0], b[1]);
          if (ia === ib) continue;
          const k = `${ia}>${ib}`;
          if (seen.has(k)) continue;
          seen.add(k);
          const d = dist({ lon: a[0], lat: a[1] }, { lon: b[0], lat: b[1] });
          g.adj[ia]!.push({ to: ib, cost: d / mps, name });
          if (way.oneway !== 1) { g.adj[ib]!.push({ to: ia, cost: d / mps, name }); seen.add(`${ib}>${ia}`); }
        }
      }
    }
    return g;
  }
  nearest(p: Pt): number {
    let best = -1, bd = Infinity;
    for (let i = 0; i < this.lon.length; i += 1) {
      if (this.adj[i]!.length === 0) continue;
      const d = (this.lon[i]! - p.lon) ** 2 * 0.65 + (this.lat[i]! - p.lat) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }
  astar(s: number, t: number): { path: number[]; names: string[]; seconds: number } | undefined {
    const n = this.lon.length;
    const gS = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const prevName: string[] = new Array(n);
    const closed = new Uint8Array(n);
    const tp = { lon: this.lon[t]!, lat: this.lat[t]! };
    const h = (i: number) => dist({ lon: this.lon[i]!, lat: this.lat[i]! }, tp) / 33.5;
    const heap = new Heap();
    gS[s] = 0; heap.push(s, h(s));
    while (heap.size) {
      const u = heap.pop();
      if (closed[u]) continue;
      closed[u] = 1;
      if (u === t) break;
      for (const e of this.adj[u]!) {
        // Small penalty for changing streets discourages zig-zag routes.
        const turn = prevName[u] !== undefined && prevName[u] !== e.name ? 4 : 0;
        const ng = gS[u]! + e.cost + turn;
        if (ng < gS[e.to]!) { gS[e.to] = ng; prev[e.to] = u; prevName[e.to] = e.name; heap.push(e.to, ng + h(e.to)); }
      }
    }
    if (!Number.isFinite(gS[t]!)) return undefined;
    const path: number[] = []; const names: string[] = [];
    for (let v = t; v !== -1; v = prev[v]!) { path.push(v); names.push(prevName[v] ?? ""); }
    path.reverse(); names.reverse();
    return { path, names, seconds: gS[t]! };
  }
}

/**
 * GPS: destination by place search (Nominatim, 1 req/s max) or minimap click,
 * A* over the streamed OSM road tiles weighted by speed limits, a glowing
 * cyan ribbon on the road, turn-by-turn banner, auto-reroute.
 */
export class Gps {
  route: Pt[] = [];
  private names: string[] = [];
  private steps: Step[] = [];
  private cum: number[] = [];
  private dest?: Pt & { label: string };
  private ribbon?: GroundPrimitive;
  private ribbonFree?: PolylineCollection;
  private offSince = 0;
  private lastReroute = 0;
  private lastSearch = 0;
  private routing = false;
  private progressIdx = 0;
  private readonly banner: HTMLElement;
  private readonly box: HTMLElement;
  private readonly input: HTMLInputElement;
  status = "";

  constructor(
    private readonly viewer: Viewer,
    private readonly network: RoadNetwork,
    private readonly car: CarController,
    private readonly googleMode: () => boolean,
  ) {
    this.banner = document.createElement("div");
    this.banner.className = "gps-banner";
    this.banner.hidden = true;
    document.body.appendChild(this.banner);
    this.box = document.createElement("form");
    this.box.className = "gps-search";
    this.box.hidden = true;
    this.box.innerHTML = `<input type="text" placeholder="Where to? (place, address, or city) — Enter to route, Esc to close" autocomplete="off" /><div class="gps-search__msg"></div>`;
    document.body.appendChild(this.box);
    this.input = this.box.querySelector("input")!;
    this.box.addEventListener("submit", (e) => { e.preventDefault(); void this.search(this.input.value); });
    this.input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") this.closeSearch();
    });
    this.input.addEventListener("keyup", (e) => e.stopPropagation());
    window.addEventListener("keydown", (e) => {
      if (e.code === "KeyG" && !e.repeat && !e.ctrlKey && !e.metaKey && document.activeElement !== this.input) {
        e.preventDefault();
        this.openSearch();
      }
    });
    viewer.clock.onTick.addEventListener(() => this.tick());
  }

  openSearch(): void {
    this.box.hidden = false;
    this.input.value = "";
    this.input.focus();
  }
  closeSearch(): void {
    this.box.hidden = true;
    this.input.blur();
  }
  private msg(text: string): void {
    this.status = text;
    const el = this.box.querySelector(".gps-search__msg");
    if (el) el.textContent = text;
  }

  async search(query: string): Promise<boolean> {
    const q = query.trim();
    if (!q) return false;
    const wait = 1100 - (Date.now() - this.lastSearch);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastSearch = Date.now();
    this.msg("Searching OpenStreetMap…");
    const s = this.car.getState();
    const vb = [s.longitude - 0.6, s.latitude + 0.5, s.longitude + 0.6, s.latitude - 0.5].join(",");
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=us&viewbox=${vb}&q=${encodeURIComponent(q)}`;
    try {
      const res = await fetch(url, { headers: { Accept: "application/json" }, referrerPolicy: "strict-origin-when-cross-origin" });
      const json = (await res.json()) as { lat: string; lon: string; display_name: string }[];
      if (!json.length) { this.msg(`No match for “${q}”.`); return false; }
      const hit = json[0]!;
      const ok = await this.setDestination(Number(hit.lon), Number(hit.lat), hit.display_name.split(",").slice(0, 2).join(","));
      if (ok) this.closeSearch();
      return ok;
    } catch (error) {
      this.msg(`Search failed: ${String(error)}`);
      return false;
    }
  }

  async setDestination(lon: number, lat: number, label = "Dropped pin"): Promise<boolean> {
    this.dest = { lon, lat, label };
    return this.reroute();
  }

  clear(): void {
    this.dest = undefined;
    this.route = [];
    this.steps = [];
    this.removeRibbon();
    this.banner.hidden = true;
  }

  async reroute(): Promise<boolean> {
    if (!this.dest || this.routing) return false;
    this.routing = true;
    this.lastReroute = performance.now();
    const s = this.car.getState();
    const from = { lon: s.longitude, lat: s.latitude };
    const to = this.dest;
    try {
      this.msg("Loading roads along the way…");
      const pad = 0.03;
      const graphs = await this.network.graphsForBBox(
        Math.min(from.lon, to.lon) - pad, Math.min(from.lat, to.lat) - pad,
        Math.max(from.lon, to.lon) + pad, Math.max(from.lat, to.lat) + pad, 64,
      );
      this.msg("Routing…");
      const g = RouteGraph.build(graphs);
      const a = g.nearest(from); const b = g.nearest(to);
      if (a < 0 || b < 0) { this.msg("No roads near there."); return false; }
      const r = g.astar(a, b);
      if (!r) { this.msg("No drivable route found."); return false; }
      this.route = [from, ...r.path.map((i) => ({ lon: g.lon[i]!, lat: g.lat[i]! }))];
      this.names = [r.names[0] ?? "", ...r.names];
      this.cum = [0];
      for (let i = 1; i < this.route.length; i += 1) this.cum.push(this.cum[i - 1]! + dist(this.route[i - 1]!, this.route[i]!));
      this.buildSteps();
      this.progressIdx = 0;
      this.drawRibbon();
      this.msg(`Route: ${fmtDist(this.cum[this.cum.length - 1]!)}, ~${Math.max(1, Math.round(r.seconds / 60))} min`);
      return true;
    } catch (error) {
      this.msg(String(error instanceof Error ? error.message : error));
      return false;
    } finally {
      this.routing = false;
    }
  }

  private buildSteps(): void {
    const steps: Step[] = [];
    const n = this.route.length;
    for (let i = 1; i < n - 1; i += 1) {
      const name = this.names[i + 1] ?? "";
      if (name === this.names[i]) continue;
      // Bearing change over ~25 m on each side of the node.
      let j = i; while (j > 0 && this.cum[i]! - this.cum[j]! < 25) j -= 1;
      let k = i; while (k < n - 1 && this.cum[k]! - this.cum[i]! < 25) k += 1;
      let d = bearing(this.route[i]!, this.route[k]!) - bearing(this.route[j]!, this.route[i]!);
      d = Math.atan2(Math.sin(d), Math.cos(d));
      const deg = (d * 180) / Math.PI;
      const onto = name && name !== "—" ? name : "the road";
      if (Math.abs(deg) < 20) { steps.push({ index: i, text: `Continue onto ${onto}`, arrow: "↑", name: onto }); continue; }
      const dir = deg > 0 ? "right" : "left";
      const sharp = Math.abs(deg) > 120 ? "Sharp " : Math.abs(deg) < 45 ? "Slight " : "";
      const verb = sharp ? `${sharp}${dir}` : `Turn ${dir}`;
      steps.push({ index: i, text: `${verb} on ${onto}`, arrow: deg > 0 ? "↱" : "↰", name: onto });
    }
    steps.push({ index: n - 1, text: `Arrive at ${this.dest?.label ?? "destination"}`, arrow: "⚑", name: "" });
    this.steps = steps;
  }

  private removeRibbon(): void {
    if (this.ribbon) { this.viewer.scene.groundPrimitives.remove(this.ribbon); this.ribbon = undefined; }
    if (this.ribbonFree) { this.viewer.scene.primitives.remove(this.ribbonFree); this.ribbonFree = undefined; }
  }

  private drawRibbon(): void {
    this.removeRibbon();
    if (this.route.length < 2) return;
    const positions = this.route.map((p) => Cartesian3.fromDegrees(p.lon, p.lat));
    if (this.googleMode()) {
      // Classified onto the photorealistic tiles (draped on the actual road).
      // Lane-wide (3.2 m) corridor classified onto the photorealistic tiles.
      this.ribbon = new GroundPrimitive({
        geometryInstances: new GeometryInstance({
          geometry: new CorridorGeometry({ positions, width: 3.2, cornerType: CornerType.ROUNDED, granularity: 0.00002 }),
          attributes: { color: ColorGeometryInstanceAttribute.fromColor(RIBBON.withAlpha(0.85)) },
        }),
        appearance: new PerInstanceColorAppearance({ flat: true, translucent: true }),
        classificationType: ClassificationType.CESIUM_3D_TILE,
        asynchronous: true,
        allowPicking: false,
      });
      this.viewer.scene.groundPrimitives.add(this.ribbon);
      this.car.sampleExclude.length = 0;
      this.car.sampleExclude.push(this.ribbon);
    } else {
      // Free mode: float just above our raised road decks.
      const coll = new PolylineCollection();
      const lifted = this.route.map((p) => {
        const h = this.network.surfaceHeight(p.lon, p.lat) ?? this.viewer.scene.globe.getHeight(
          { longitude: (p.lon * Math.PI) / 180, latitude: (p.lat * Math.PI) / 180, height: 0 } as never) ?? 0;
        return Cartesian3.fromDegrees(p.lon, p.lat, h + 0.25);
      });
      coll.add({ positions: lifted, width: 14, material: Material.fromType("PolylineGlow", { color: RIBBON, glowPower: 0.25, taperPower: 1 }) });
      this.ribbonFree = coll;
      this.viewer.scene.primitives.add(coll);
    }
  }

  /** Projected position along the route (meters) and lateral distance. */
  private locate(p: Pt): { along: number; off: number; idx: number } {
    let best = { along: 0, off: Infinity, idx: 0 };
    const start = Math.max(0, this.progressIdx - 20);
    const end = Math.min(this.route.length - 1, this.progressIdx + 400);
    for (let i = start; i < end; i += 1) {
      const a = this.route[i]!, b = this.route[i + 1]!;
      const mx = mLon(a.lat);
      const bx = (b.lon - a.lon) * mx, by = (b.lat - a.lat) * M_LAT;
      const px = (p.lon - a.lon) * mx, py = (p.lat - a.lat) * M_LAT;
      const L2 = bx * bx + by * by || 1;
      const t = Math.max(0, Math.min(1, (px * bx + py * by) / L2));
      const d = Math.hypot(px - bx * t, py - by * t);
      if (d < best.off) best = { along: this.cum[i]! + Math.sqrt(L2) * t, off: d, idx: i };
    }
    return best;
  }

  private tick(): void {
    if (!this.dest || this.route.length < 2 || !this.car.driving) {
      this.banner.hidden = true;
      return;
    }
    const s = this.car.getState();
    const loc = this.locate({ lon: s.longitude, lat: s.latitude });
    this.progressIdx = loc.idx;
    const now = performance.now();
    if (loc.off > 35) {
      if (!this.offSince) this.offSince = now;
      if (now - this.offSince > 2500 && now - this.lastReroute > 6000) { this.offSince = 0; void this.reroute(); }
    } else this.offSince = 0;
    const next = this.steps.find((st) => this.cum[st.index]! > loc.along + 5);
    if (!next) return;
    const d = this.cum[next.index]! - loc.along;
    if (next.arrow === "⚑" && d < 25) {
      this.banner.innerHTML = `<span class="gps-banner__arrow">⚑</span> You have arrived`;
    } else {
      const [verb, rest] = splitVerb(next.text);
      this.banner.innerHTML = `<span class="gps-banner__arrow">${next.arrow}</span> <b>${verb}</b>${rest} in ${fmtDist(d)}`;
    }
    this.banner.hidden = false;
  }

  remainingRoute(): Pt[] {
    return this.route.slice(Math.max(0, this.progressIdx));
  }
}

function splitVerb(text: string): [string, string] {
  const m = /^(Turn left|Turn right|Slight left|Slight right|Sharp left|Sharp right|Continue|Arrive)(.*)$/.exec(text);
  return m ? [m[1]!, m[2]!] : [text, ""];
}
