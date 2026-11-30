import { Math as CesiumMath } from "cesium";
import type { FlyController } from "../camera/FlyController";
import { FLY, TIME_ZONE } from "../config";
import type { DriveState } from "../vehicle/CarController";

const CARDINALS = [
  "N", "NNE", "NE", "ENE",
  "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW",
  "W", "WNW", "NW", "NNW",
];

export function compassLabel(headingRad: number): string {
  const deg = ((CesiumMath.toDegrees(headingRad) % 360) + 360) % 360;
  const idx = Math.round(deg / 22.5) % 16;
  return `${CARDINALS[idx]} ${deg.toFixed(0).padStart(3, "0")}°`;
}

/**
 * On-screen flight and drive readouts. Fly spd/cruise are hidden while driving.
 */
export class Hud {
  private readonly root: HTMLElement;
  private readonly fly: FlyController;
  private readonly timeZone: string;
  private getTime: () => Date = () => new Date();
  private rafId = 0;
  private lastClockText = "";

  private readonly latEl: HTMLElement;
  private readonly lonEl: HTMLElement;
  private readonly altEl: HTMLElement;
  private readonly spdEl: HTMLElement;
  private readonly cruiseEl: HTMLElement;
  private readonly clockEl: HTMLElement;
  private readonly hintEl: HTMLElement;
  private readonly roadEl: HTMLElement;
  private readonly driveSpdEl: HTMLElement;
  private readonly headingEl: HTMLElement;
  private readonly gearEl: HTMLElement;
  private readonly limitEl: HTMLElement;
  private readonly signEl: HTMLElement;
  private readonly speedingEl: HTMLElement;
  private driving = false;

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
        <div data-hud="spd-row"><dt>spd</dt><dd data-hud="spd">—</dd></div>
        <div data-hud="cruise-row"><dt>cruise</dt><dd data-hud="cruise">—</dd></div>
        <div class="hud__drive-row" data-hud="drive-spd-row"><dt>spd</dt><dd data-hud="drive-spd">—</dd></div>
        <div class="hud__drive-row" data-hud="road-row"><dt>road</dt><dd data-hud="road">—</dd></div>
        <div class="hud__drive-row" data-hud="heading-row"><dt>hdg</dt><dd data-hud="heading">—</dd></div>
        <div class="hud__drive-row" data-hud="gear-row"><dt>gear</dt><dd data-hud="gear">—</dd></div>
        <div><dt>time</dt><dd data-hud="clock">—</dd></div>
      </dl>
      <p class="hud__hint" data-hud="hint">
        drag spin · right-drag tilt · dbl-click fly · N north · R top-down · WASD fly<br />
        Shift 10× · Shift+Option 50× · scroll/pinch zoom · hold Z binoculars · F car · T teleport · O graphics · K Kingsport detail
      </p>
      <div class="speed-sign" data-hud="sign" hidden>
        <div class="speed-sign__label">SPEED LIMIT</div>
        <div class="speed-sign__value" data-hud="limit">—</div>
      </div>
      <div class="speeding" data-hud="speeding" hidden>SPEEDING</div>
    `;

    this.latEl = this.must("lat");
    this.lonEl = this.must("lon");
    this.altEl = this.must("alt");
    this.spdEl = this.must("spd");
    this.cruiseEl = this.must("cruise");
    this.clockEl = this.must("clock");
    this.hintEl = this.must("hint");
    this.roadEl = this.must("road");
    this.driveSpdEl = this.must("drive-spd");
    this.headingEl = this.must("heading");
    this.gearEl = this.must("gear");
    this.limitEl = this.must("limit");
    this.signEl = this.must("sign");
    this.speedingEl = this.must("speeding");
    // Keep these out of the HUD panel: backdrop-filter would otherwise
    // turn position:fixed into a panel-local containing block.
    document.body.append(this.signEl, this.speedingEl);

    this.tick = this.tick.bind(this);
    this.rafId = requestAnimationFrame(this.tick);
  }

  setClockSource(getTime: () => Date): void {
    this.getTime = getTime;
  }

  setFreeMapHints(enabled: boolean): void {
    this.hintEl.innerHTML = this.driving
      ? "WASD / arrows drive · Space handbrake<br />C camera · F exit car · M imagery"
      : enabled
        ? "drag spin · right-drag tilt · dbl-click fly · N north · R top-down · WASD fly<br />Shift 10× · Shift+Option 50× · scroll/pinch zoom · hold Z binoculars · F car · T teleport · O graphics · K Kingsport detail · M imagery"
        : "drag spin · right-drag tilt · dbl-click fly · N north · R top-down · WASD fly<br />Shift 10× · Shift+Option 50× · scroll/pinch zoom · hold Z binoculars · F car · T teleport · O graphics · K Kingsport detail";
  }

  setDriving(driving: boolean): void {
    this.driving = driving;
    this.root.classList.toggle("hud--driving", driving);
    this.signEl.hidden = !driving;
    if (!driving) this.speedingEl.hidden = true;
    this.setFreeMapHints(true);
  }

  setDriveState(state: DriveState): void {
    if (!state.driving) return;
    this.driveSpdEl.textContent = `${state.speedMph.toFixed(0)} mph`;
    this.roadEl.textContent = state.roadName;
    this.headingEl.textContent = compassLabel(state.heading);
    const gear = state.gear ?? "N";
    const rpm = state.rpm ?? 800;
    this.gearEl.textContent = `${gear}  ${Math.round(rpm / 50) * 50} rpm`;
    if (state.speedLimitMph !== undefined) {
      this.signEl.hidden = false;
      this.limitEl.textContent = String(state.speedLimitMph);
    } else {
      this.signEl.hidden = true;
    }
    this.speedingEl.hidden = !state.speeding;
    this.signEl.classList.toggle("speed-sign--over", state.speeding);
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

    const clockText = this.getTime().toLocaleString("en-US", {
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
