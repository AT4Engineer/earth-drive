import { Math as CesiumMath } from "cesium";
import type { FlyController } from "../camera/FlyController";
import { FLY, TIME_ZONE } from "../config";

/**
 * On-screen flight readouts: lat/lon, altitude (m, WGS84 ellipsoid),
 * speed, cruise speed, and the local Kingsport clock.
 */
export class Hud {
  private readonly root: HTMLElement;
  private readonly fly: FlyController;
  private readonly timeZone: string;
  private rafId = 0;
  private lastClockText = "";

  private readonly latEl: HTMLElement;
  private readonly lonEl: HTMLElement;
  private readonly altEl: HTMLElement;
  private readonly spdEl: HTMLElement;
  private readonly cruiseEl: HTMLElement;
  private readonly clockEl: HTMLElement;
  private readonly hintEl: HTMLElement;

  constructor(root: HTMLElement, fly: FlyController, timeZone = TIME_ZONE) {
    this.root = root;
    this.fly = fly;
    this.timeZone = timeZone;

    this.root.classList.add("hud");
    this.root.innerHTML = `
      <div class="hud__title">Earth Drive</div>
      <dl class="hud__stats">
        <div><dt>lat</dt><dd data-hud="lat">—</dd></div>
        <div><dt>lon</dt><dd data-hud="lon">—</dd></div>
        <div><dt>alt</dt><dd data-hud="alt">—</dd></div>
        <div><dt>spd</dt><dd data-hud="spd">—</dd></div>
        <div><dt>cruise</dt><dd data-hud="cruise">—</dd></div>
        <div><dt>time</dt><dd data-hud="clock">—</dd></div>
      </dl>
      <p class="hud__hint" data-hud="hint">
        WASD move · Q/E down/up · drag look<br />
        Shift boost · scroll speed
      </p>
    `;

    this.latEl = this.must("lat");
    this.lonEl = this.must("lon");
    this.altEl = this.must("alt");
    this.spdEl = this.must("spd");
    this.cruiseEl = this.must("cruise");
    this.clockEl = this.must("clock");
    this.hintEl = this.must("hint");

    this.tick = this.tick.bind(this);
    this.rafId = requestAnimationFrame(this.tick);
  }

  setFreeMapHints(enabled: boolean): void {
    this.hintEl.innerHTML = enabled
      ? "WASD move · Q/E down/up · drag look<br />Shift boost · scroll speed · M imagery"
      : "WASD move · Q/E down/up · drag look<br />Shift boost · scroll speed";
  }

  destroy(): void {
    cancelAnimationFrame(this.rafId);
  }

  private must(name: string): HTMLElement {
    const el = this.root.querySelector(`[data-hud="${name}"]`);
    if (!(el instanceof HTMLElement)) {
      throw new Error(`HUD element missing: ${name}`);
    }
    return el;
  }

  private tick(): void {
    const c = this.fly.getCartographic();
    const lat = CesiumMath.toDegrees(c.latitude);
    const lon = CesiumMath.toDegrees(c.longitude);
    const alt = c.height;
    const speed = this.fly.getSpeedMps();
    const cruise = this.fly.getCruiseSpeedMps();
    const boosting = this.fly.isBoosting();

    this.latEl.textContent = `${lat.toFixed(5)}°`;
    this.lonEl.textContent = `${lon.toFixed(5)}°`;
    this.altEl.textContent = `${alt.toFixed(0)} m`;
    this.spdEl.textContent = `${speed.toFixed(1)} m/s`;
    this.cruiseEl.textContent = boosting
      ? `${cruise.toFixed(1)} × ${FLY.boostMultiplier}`
      : `${cruise.toFixed(1)} m/s`;

    const clockText = new Date().toLocaleString("en-US", {
      timeZone: this.timeZone,
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
    });
    if (clockText !== this.lastClockText) {
      this.clockEl.textContent = clockText;
      this.lastClockText = clockText;
    }

    this.rafId = requestAnimationFrame(this.tick);
  }
}
