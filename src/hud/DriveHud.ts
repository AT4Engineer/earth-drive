import type { Gps } from "../gps/Gps";
import type { RoadNetwork } from "../roads/RoadNetwork";
import type { CarController } from "../vehicle/CarController";
import { TIME_ZONE } from "../config";

const M_LAT = 110540;
const mLon = (lat: number) => 111320 * Math.cos((lat * Math.PI) / 180);
const RADIUS_M = 320;

/**
 * Driving HUD in the approved layout: speed/street/clock top-left, turn
 * banner top-center (Gps), speed-limit sign top-right (existing), and a
 * heading-up circular minimap bottom-right (click it to set a destination).
 */
export class DriveHud {
  private readonly panel: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private lastDraw = 0;
  private readonly fmt = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit" });

  constructor(
    private readonly car: CarController,
    private readonly network: RoadNetwork | undefined,
    private readonly gps: Gps | undefined,
    private readonly clock: () => Date,
  ) {
    this.panel = document.createElement("div");
    this.panel.className = "drive-panel";
    this.panel.hidden = true;
    this.panel.innerHTML = `<div class="drive-panel__spd"><span data-d="spd">0</span><small> mph</small></div><div class="drive-panel__road" data-d="road">—</div><div class="drive-panel__clock">◷ <span data-d="clock">—</span></div>`;
    document.body.appendChild(this.panel);
    this.canvas = document.createElement("canvas");
    this.canvas.className = "minimap";
    this.canvas.width = 360;
    this.canvas.height = 360;
    this.canvas.hidden = true;
    this.canvas.title = "Click to set a GPS destination (or press G to search)";
    document.body.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    this.canvas.addEventListener("click", (e) => this.onClick(e));
    const loop = () => {
      this.update();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  private onClick(e: MouseEvent): void {
    if (!this.gps) return;
    const r = this.canvas.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width - 0.5) * 2 * RADIUS_M;
    const y = -((e.clientY - r.top) / r.height - 0.5) * 2 * RADIUS_M;
    const s = this.car.getState();
    const h = s.heading;
    const east = x * Math.cos(h) + y * Math.sin(h);
    const north = -x * Math.sin(h) + y * Math.cos(h);
    void this.gps.setDestination(s.longitude + east / mLon(s.latitude), s.latitude + north / M_LAT);
  }

  private update(): void {
    const s = this.car.getState();
    const on = s.driving;
    document.body.classList.toggle("is-driving", on);
    this.panel.hidden = !on;
    this.canvas.hidden = !on;
    if (!on) return;
    (this.panel.querySelector('[data-d="spd"]') as HTMLElement).textContent = String(Math.round(s.speedMph));
    (this.panel.querySelector('[data-d="road"]') as HTMLElement).textContent = s.roadName;
    (this.panel.querySelector('[data-d="clock"]') as HTMLElement).textContent = this.fmt.format(this.clock());
    const now = performance.now();
    if (now - this.lastDraw < 100) return;
    this.lastDraw = now;
    this.drawMap(s.longitude, s.latitude, s.heading);
  }

  private drawMap(lon: number, lat: number, heading: number): void {
    const c = this.ctx;
    const W = this.canvas.width;
    const k = W / 2 / RADIUS_M;
    const mx = mLon(lat);
    const ch = Math.cos(heading), sh = Math.sin(heading);
    const proj = (plon: number, plat: number): [number, number] => {
      const e = (plon - lon) * mx, n = (plat - lat) * M_LAT;
      const x = e * ch - n * sh, y = e * sh + n * ch;
      return [W / 2 + x * k, W / 2 - y * k];
    };
    c.save();
    c.clearRect(0, 0, W, W);
    c.beginPath(); c.arc(W / 2, W / 2, W / 2 - 4, 0, Math.PI * 2); c.clip();
    c.fillStyle = "rgba(28,32,38,0.92)"; c.fillRect(0, 0, W, W);
    c.lineCap = "round"; c.lineJoin = "round";
    const dLon = (RADIUS_M * 1.5) / mx, dLat = (RADIUS_M * 1.5) / M_LAT;
    for (const g of this.network?.loadedGraphs() ?? []) {
      for (const way of g.ways) {
        const major = /motorway|trunk|primary|secondary/.test(way.highway);
        c.strokeStyle = major ? "#c9ccd2" : "#7d838c";
        c.lineWidth = major ? 9 : 5;
        let started = false;
        c.beginPath();
        for (const ni of way.nodes) {
          const p = g.nodes[ni];
          if (!p) continue;
          if (Math.abs(p[0] - lon) > dLon || Math.abs(p[1] - lat) > dLat) { started = false; continue; }
          const [x, y] = proj(p[0], p[1]);
          if (!started) { c.moveTo(x, y); started = true; } else c.lineTo(x, y);
        }
        c.stroke();
      }
    }
    const route = this.gps?.remainingRoute() ?? [];
    if (route.length > 1) {
      c.strokeStyle = "#2fb8ff"; c.lineWidth = 12; c.beginPath();
      route.slice(0, 600).forEach((p, i) => { const [x, y] = proj(p.lon, p.lat); if (i === 0) c.moveTo(x, y); else c.lineTo(x, y); });
      c.stroke();
    }
    // Car arrow (heading-up).
    c.fillStyle = "#ffffff"; c.strokeStyle = "#1b6fd6"; c.lineWidth = 3;
    c.beginPath(); c.moveTo(W / 2, W / 2 - 22); c.lineTo(W / 2 + 14, W / 2 + 16); c.lineTo(W / 2, W / 2 + 8); c.lineTo(W / 2 - 14, W / 2 + 16); c.closePath();
    c.fill(); c.stroke();
    c.restore();
    c.strokeStyle = "rgba(255,255,255,0.85)"; c.lineWidth = 6;
    c.beginPath(); c.arc(W / 2, W / 2, W / 2 - 4, 0, Math.PI * 2); c.stroke();
    c.fillStyle = "#fff"; c.font = "bold 26px system-ui"; c.textAlign = "center";
    const nx = W / 2 - Math.sin(-heading) * (W / 2 - 24), ny = W / 2 - Math.cos(-heading) * (W / 2 - 24);
    c.fillText("N", nx, ny + 9);
  }
}
