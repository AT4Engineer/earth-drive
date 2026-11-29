import { Math as CesiumMath, type Viewer } from "cesium";

const NAMES: Record<number, string> = { 0: "N", 45: "NE", 90: "E", 135: "SE", 180: "S", 225: "SW", 270: "W", 315: "NW" };

/**
 * Heading tape (top-center) in fly/look mode, and a small compass rose in
 * the driving HUD. Redraws only when the heading changes.
 */
export class Compass {
  private readonly tape: HTMLCanvasElement;
  private readonly tctx: CanvasRenderingContext2D;
  private readonly mini: HTMLCanvasElement;
  private readonly mctx: CanvasRenderingContext2D;
  private lastDeg = Number.NaN;
  private lastDriving: boolean | undefined;

  constructor(private readonly viewer: Viewer, private readonly isDriving: () => boolean) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.tape = document.createElement("canvas");
    this.tape.className = "compass-tape";
    this.tape.width = 420 * dpr;
    this.tape.height = 44 * dpr;
    this.tctx = this.tape.getContext("2d")!;
    this.tctx.scale(dpr, dpr);
    this.mini = document.createElement("canvas");
    this.mini.className = "compass-mini";
    this.mini.width = 60 * dpr;
    this.mini.height = 60 * dpr;
    this.mctx = this.mini.getContext("2d")!;
    this.mctx.scale(dpr, dpr);
    document.body.append(this.tape, this.mini);
    viewer.scene.postRender.addEventListener(() => this.update());
  }

  private update(): void {
    const driving = this.isDriving();
    const deg = (CesiumMath.toDegrees(this.viewer.camera.heading) + 360) % 360;
    if (driving === this.lastDriving && Math.abs(deg - this.lastDeg) < 0.2) return;
    if (driving !== this.lastDriving) {
      this.tape.hidden = driving;
      this.mini.hidden = !driving;
      this.lastDriving = driving;
    }
    this.lastDeg = deg;
    if (driving) this.drawMini(deg);
    else this.drawTape(deg);
  }

  private drawTape(deg: number): void {
    const c = this.tctx;
    const W = 420;
    const H = 44;
    const pxPerDeg = W / 120; // ±60° visible
    c.clearRect(0, 0, W, H);
    c.fillStyle = "rgba(14,16,22,0.6)";
    c.beginPath();
    c.roundRect(0, 0, W, H, 8);
    c.fill();
    c.textAlign = "center";
    const start = Math.ceil((deg - 60) / 5) * 5;
    for (let d = start; d <= deg + 60; d += 5) {
      const x = W / 2 + (d - deg) * pxPerDeg;
      const n = ((d % 360) + 360) % 360;
      const name = NAMES[n];
      const major = n % 15 === 0;
      c.strokeStyle = "rgba(255,255,255,0.75)";
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(x, H - 2);
      c.lineTo(x, H - (major ? 12 : 6));
      c.stroke();
      if (name) {
        c.fillStyle = n === 0 ? "#ff5a4f" : "#fff";
        c.font = "700 15px system-ui, -apple-system, sans-serif";
        c.fillText(name, x, 18);
      } else if (n % 15 === 0) {
        c.fillStyle = "rgba(255,255,255,0.7)";
        c.font = "500 11px system-ui, -apple-system, sans-serif";
        c.fillText(String(n), x, 17);
      }
    }
    // Center marker + readout.
    c.fillStyle = "#33d6ff";
    c.beginPath();
    c.moveTo(W / 2 - 6, H);
    c.lineTo(W / 2 + 6, H);
    c.lineTo(W / 2, H - 9);
    c.fill();
    c.font = "600 11px system-ui, -apple-system, sans-serif";
    c.fillText(`${Math.round(deg) % 360}°`, W / 2, 30);
  }

  private drawMini(deg: number): void {
    const c = this.mctx;
    const R = 28;
    c.clearRect(0, 0, 60, 60);
    c.save();
    c.translate(30, 30);
    c.fillStyle = "rgba(14,16,22,0.75)";
    c.beginPath();
    c.arc(0, 0, R, 0, Math.PI * 2);
    c.fill();
    c.rotate(-CesiumMath.toRadians(deg));
    c.textAlign = "center";
    c.textBaseline = "middle";
    for (const [a, t] of [[0, "N"], [90, "E"], [180, "S"], [270, "W"]] as const) {
      const r = CesiumMath.toRadians(a);
      c.fillStyle = t === "N" ? "#ff5a4f" : "#fff";
      c.font = `${t === "N" ? 700 : 500} 11px system-ui, sans-serif`;
      c.fillText(t, Math.sin(r) * (R - 9), -Math.cos(r) * (R - 9));
    }
    c.restore();
    c.fillStyle = "#33d6ff";
    c.beginPath();
    c.moveTo(30, 6);
    c.lineTo(26, 13);
    c.lineTo(34, 13);
    c.fill();
  }
}
