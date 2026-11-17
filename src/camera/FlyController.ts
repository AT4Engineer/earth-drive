import {
  Cartesian3,
  Cartographic,
  Math as CesiumMath,
  type Viewer,
} from "cesium";
import { FLY } from "../config";

const MOVE_CODES = new Set([
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "KeyQ",
  "KeyE",
  "ShiftLeft",
  "ShiftRight",
]);

/**
 * Free-fly camera: WASD move, Q/E down/up, mouse-drag look,
 * Shift for a speed boost, and scroll to change cruise speed.
 */
export class FlyController {
  readonly viewer: Viewer;

  private readonly keys = new Set<string>();
  private cruiseSpeedMps: number = FLY.defaultSpeedMps;
  private looking = false;
  private lastX = 0;
  private lastY = 0;
  private lastTickMs: number | undefined;
  private velocityMps = 0;
  private enabled = true;
  private readonly canvas: HTMLCanvasElement;
  private removeTick: (() => void) | undefined;

  constructor(viewer: Viewer) {
    this.viewer = viewer;
    this.canvas = viewer.scene.canvas;

    const ssc = viewer.scene.screenSpaceCameraController;
    ssc.enableRotate = false;
    ssc.enableTranslate = false;
    ssc.enableZoom = false;
    ssc.enableTilt = false;
    ssc.enableLook = false;
    ssc.enableCollisionDetection = false;

    this.onKeyDown = this.onKeyDown.bind(this);
    this.onKeyUp = this.onKeyUp.bind(this);
    this.onBlur = this.onBlur.bind(this);
    this.onPointerDown = this.onPointerDown.bind(this);
    this.onPointerMove = this.onPointerMove.bind(this);
    this.onPointerUp = this.onPointerUp.bind(this);
    this.onWheel = this.onWheel.bind(this);
    this.onTick = this.onTick.bind(this);

    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerUp);
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });

    this.removeTick = viewer.clock.onTick.addEventListener(this.onTick);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.keys.clear();
      this.stopLooking();
      this.velocityMps = 0;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  destroy(): void {
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerUp);
    this.canvas.removeEventListener("wheel", this.onWheel);
    this.removeTick?.();
    this.removeTick = undefined;
  }

  getCruiseSpeedMps(): number {
    return this.cruiseSpeedMps;
  }

  getSpeedMps(): number {
    return this.velocityMps;
  }

  isBoosting(): boolean {
    return this.keys.has("ShiftLeft") || this.keys.has("ShiftRight");
  }

  getCartographic(): Cartographic {
    return Cartographic.fromCartesian(this.viewer.camera.positionWC);
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (!this.enabled) return;
    if (event.repeat) {
      if (MOVE_CODES.has(event.code)) event.preventDefault();
      return;
    }
    if (!MOVE_CODES.has(event.code)) return;
    event.preventDefault();
    this.keys.add(event.code);
  }

  private onKeyUp(event: KeyboardEvent): void {
    if (MOVE_CODES.has(event.code)) event.preventDefault();
    this.keys.delete(event.code);
  }

  private onBlur(): void {
    this.keys.clear();
    this.stopLooking();
  }

  private onPointerDown(event: PointerEvent): void {
    if (!this.enabled) return;
    if (event.button !== 0) return;
    this.looking = true;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.canvas.setPointerCapture(event.pointerId);
    window.addEventListener("pointermove", this.onPointerMove);
  }

  private onPointerMove(event: PointerEvent): void {
    if (!this.looking) return;
    const dx = event.clientX - this.lastX;
    const dy = event.clientY - this.lastY;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.look(dx, dy);
  }

  private onPointerUp(event: PointerEvent): void {
    if (event.button !== 0 && event.type === "pointerup") return;
    this.stopLooking();
  }

  private stopLooking(): void {
    this.looking = false;
    window.removeEventListener("pointermove", this.onPointerMove);
  }

  private look(dx: number, dy: number): void {
    const camera = this.viewer.camera;
    const heading = camera.heading + dx * FLY.lookSensitivity;
    const pitch = CesiumMath.clamp(
      camera.pitch - dy * FLY.lookSensitivity,
      -CesiumMath.PI_OVER_TWO + 0.05,
      CesiumMath.PI_OVER_TWO - 0.05,
    );
    camera.setView({
      destination: Cartesian3.clone(camera.positionWC),
      orientation: { heading, pitch, roll: 0 },
    });
  }

  private onWheel(event: WheelEvent): void {
    if (!this.enabled) return;
    event.preventDefault();
    const notches =
      event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? event.deltaY
        : event.deltaY / 100;
    const factor = Math.pow(FLY.speedScrollFactor, -Math.sign(notches) * Math.min(Math.abs(notches), 8));
    this.cruiseSpeedMps = CesiumMath.clamp(
      this.cruiseSpeedMps * factor,
      FLY.minSpeedMps,
      FLY.maxSpeedMps,
    );
  }

  private onTick(): void {
    if (!this.enabled) {
      this.lastTickMs = performance.now();
      this.velocityMps = 0;
      return;
    }
    const now = performance.now();
    const dt =
      this.lastTickMs === undefined
        ? 0
        : Math.min((now - this.lastTickMs) / 1000, 0.1);
    this.lastTickMs = now;
    if (dt <= 0) {
      this.velocityMps = 0;
      return;
    }

    const camera = this.viewer.camera;
    const boosting = this.isBoosting();
    const speed = this.cruiseSpeedMps * (boosting ? FLY.boostMultiplier : 1);
    const step = speed * dt;

    let moving = false;
    if (this.keys.has("KeyW")) {
      camera.moveForward(step);
      moving = true;
    }
    if (this.keys.has("KeyS")) {
      camera.moveBackward(step);
      moving = true;
    }
    if (this.keys.has("KeyA")) {
      camera.moveLeft(step);
      moving = true;
    }
    if (this.keys.has("KeyD")) {
      camera.moveRight(step);
      moving = true;
    }
    if (this.keys.has("KeyQ")) {
      camera.moveDown(step);
      moving = true;
    }
    if (this.keys.has("KeyE")) {
      camera.moveUp(step);
      moving = true;
    }

    // If two opposite keys are held, speed is still reported as the command rate
    // while actually netting out. Good enough for a cruise-speed HUD.
    this.velocityMps = moving ? speed : 0;
  }
}
