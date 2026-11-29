import {
  BoundingSphere,
  CameraEventType,
  HeadingPitchRange,
  KeyboardEventModifier,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  Cartesian2,
  PerspectiveFrustum,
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
  "AltLeft",
  "AltRight",
  "Equal",
  "Minus",
  "NumpadAdd",
  "NumpadSubtract",
  "KeyZ",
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
    if (this.globeNav) {
      // Google-Earth style: left-drag grabs/spins the earth (inertia),
      // right-drag or Ctrl-drag tilts/rotates around the picked point,
      // wheel/pinch zooms toward the cursor with momentum.
      ssc.enableRotate = true;
      ssc.enableTranslate = true;
      ssc.enableZoom = true;
      ssc.enableTilt = true;
      ssc.enableLook = false;
      ssc.enableCollisionDetection = true;
      ssc.minimumZoomDistance = 5;
      ssc.zoomEventTypes = [CameraEventType.WHEEL, CameraEventType.PINCH];
      ssc.tiltEventTypes = [
        CameraEventType.RIGHT_DRAG,
        CameraEventType.MIDDLE_DRAG,
        CameraEventType.PINCH,
        { eventType: CameraEventType.LEFT_DRAG, modifier: KeyboardEventModifier.CTRL },
        { eventType: CameraEventType.RIGHT_DRAG, modifier: KeyboardEventModifier.CTRL },
      ];
      ssc.inertiaSpin = 0.9;
      ssc.inertiaTranslate = 0.9;
      ssc.inertiaZoom = 0.8;
      // Double-click flies to the point (replace the viewer's entity-tracking default).
      viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
      this.clickHandler = new ScreenSpaceEventHandler(viewer.scene.canvas);
      this.clickHandler.setInputAction((e: { position: Cartesian2 }) => {
        if (!this.enabled) return;
        this.flyToPixel(e.position);
      }, ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
    } else {
      ssc.enableRotate = false;
      ssc.enableTranslate = false;
      ssc.enableZoom = false;
      ssc.enableTilt = false;
      ssc.enableLook = false;
      ssc.enableCollisionDetection = false;
    }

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

  /** Google-Earth globe navigation (default); `?freefly` restores drag-look + wheel zoom. */
  readonly globeNav = !new URLSearchParams(location.search).has("freefly");
  private clickHandler: ScreenSpaceEventHandler | undefined;

  private flyToPixel(px: Cartesian2): void {
    this.setZoomTarget(px.x, px.y);
    const cam = this.viewer.camera;
    const dist = Cartesian3.distance(cam.positionWC, this.zoomTarget);
    this.viewer.camera.flyToBoundingSphere(new BoundingSphere(Cartesian3.clone(this.zoomTarget), 0), {
      offset: new HeadingPitchRange(cam.heading, CesiumMath.toRadians(-35), Math.max(120, dist * 0.35)),
      duration: 1.2,
    });
  }

  /** N = north up, R = reset tilt (top-down), both keep the camera position. */
  private resetView(north: boolean): void {
    const cam = this.viewer.camera;
    cam.flyTo({
      destination: Cartesian3.clone(cam.positionWC),
      orientation: {
        heading: north ? 0 : cam.heading,
        pitch: north ? cam.pitch : -CesiumMath.PI_OVER_TWO,
        roll: 0,
      },
      duration: 0.6,
    });
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.viewer.scene.screenSpaceCameraController.enableInputs = enabled;
    if (!enabled) {
      this.keys.clear();
      this.stopLooking();
      this.velocityMps = 0;
      this.zoomPending = 0;
      this.restoreFov();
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

  private groundCache = Number.NaN;
  private groundFrame = 0;
  /** Camera height above the globe or (Google mode) the 3D tiles, sampled ~4x/s. */
  private heightAboveGround(): number {
    const c = this.viewer.camera.positionCartographic;
    const g = this.viewer.scene.globe.show ? this.viewer.scene.globe.getHeight(c) : undefined;
    if (g !== undefined && Number.isFinite(g)) return Math.max(0, c.height - g);
    this.groundFrame += 1;
    if (this.groundFrame % 15 === 0 || !Number.isFinite(this.groundCache)) {
      try {
        const h = this.viewer.scene.sampleHeight(c);
        if (h !== undefined && Number.isFinite(h)) this.groundCache = h;
      } catch {
        // pick unavailable
      }
    }
    return Math.max(0, c.height - (Number.isFinite(this.groundCache) ? this.groundCache : 0));
  }

  isBoosting(): boolean {
    return this.keys.has("ShiftLeft") || this.keys.has("ShiftRight");
  }

  getCartographic(): Cartographic {
    return Cartographic.fromCartesian(this.viewer.camera.positionWC);
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (!this.enabled) return;
    const t = document.activeElement;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
    if ((event.code === "KeyN" || event.code === "KeyR") && !event.repeat && !event.ctrlKey && !event.metaKey) {
      this.resetView(event.code === "KeyN");
      return;
    }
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
    if (!this.enabled || this.globeNav) return;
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
    if (this.globeNav && !event.altKey) return; // Cesium's controller zooms (with momentum)
    event.preventDefault();
    const notches =
      event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? event.deltaY
        : event.deltaY / 100;
    if (event.altKey) {
      // Option/Alt + wheel: cruise speed factor.
      const factor = Math.pow(FLY.speedScrollFactor, -Math.sign(notches) * Math.min(Math.abs(notches), 8));
      this.cruiseSpeedMps = CesiumMath.clamp(this.cruiseSpeedMps * factor, FLY.minSpeedMps, FLY.maxSpeedMps);
      return;
    }
    // Wheel / trackpad pinch (ctrlKey wheel on macOS): zoom toward the point
    // under the cursor. Exponential in distance, so it scales with height.
    const rect = this.canvas.getBoundingClientRect();
    this.setZoomTarget(event.clientX - rect.left, event.clientY - rect.top);
    const gain = event.ctrlKey ? 0.6 : 0.2; // pinch deltas are small
    this.zoomPending += CesiumMath.clamp(-notches * gain, -1.2, 1.2);
  }

  // ---- Zoom -------------------------------------------------------------
  private zoomPending = 0; // ln(distance) to remove; >0 = zoom in
  private readonly zoomTarget = new Cartesian3();
  private readonly zoomScratch = new Cartesian3();
  private readonly zoomPx = new Cartesian2();
  private defaultFov: number | undefined;

  /** Pick the tiles/globe under the pixel; fall back to the screen center, then a point ahead. */
  private setZoomTarget(x: number, y: number): void {
    const scene = this.viewer.scene;
    const camera = this.viewer.camera;
    const tryPick = (px: number, py: number): boolean => {
      this.zoomPx.x = px;
      this.zoomPx.y = py;
      try {
        if (scene.pickPositionSupported) {
          const p = scene.pickPosition(this.zoomPx, this.zoomScratch);
          if (p && Number.isFinite(p.x) && Cartesian3.distance(p, camera.positionWC) > 0.5) {
            Cartesian3.clone(p, this.zoomTarget);
            return true;
          }
        }
        if (scene.globe.show) {
          const ray = camera.getPickRay(this.zoomPx);
          const g = ray && scene.globe.pick(ray, scene, this.zoomScratch);
          if (g) {
            Cartesian3.clone(g, this.zoomTarget);
            return true;
          }
        }
      } catch {
        // pick unavailable this frame
      }
      return false;
    };
    if (tryPick(x, y)) return;
    if (tryPick(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2)) return;
    const d = Math.max(50, this.heightAboveGround() * 2);
    Cartesian3.add(
      camera.positionWC,
      Cartesian3.multiplyByScalar(camera.directionWC, d, this.zoomScratch),
      this.zoomTarget,
    );
  }

  private applyZoom(dt: number): void {
    const plus = this.keys.has("Equal") || this.keys.has("NumpadAdd");
    const minus = this.keys.has("Minus") || this.keys.has("NumpadSubtract");
    if (plus !== minus) {
      if (Math.abs(this.zoomPending) < 1e-3) {
        this.setZoomTarget(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2);
      }
      this.zoomPending += (plus ? 1 : -1) * 1.4 * dt;
    }
    if (Math.abs(this.zoomPending) < 1e-4) {
      this.zoomPending = 0;
      return;
    }
    const step = this.zoomPending * (1 - Math.exp(-14 * dt));
    this.zoomPending -= step;
    const camera = this.viewer.camera;
    const offset = Cartesian3.subtract(camera.positionWC, this.zoomTarget, this.zoomScratch);
    const dist = Cartesian3.magnitude(offset);
    if (dist < 1e-3) {
      this.zoomPending = 0;
      return;
    }
    // Never closer than 3 m to the target, never farther than ~20,000 km.
    const newDist = CesiumMath.clamp(dist * Math.exp(-step), 3, 2.0e7);
    if (newDist === 3 && step > 0) this.zoomPending = 0;
    Cartesian3.multiplyByScalar(offset, newDist / dist, offset);
    const dest = Cartesian3.add(this.zoomTarget, offset, offset);
    const heading = camera.heading;
    const pitch = camera.pitch;
    camera.setView({ destination: dest, orientation: { heading, pitch, roll: 0 } });
    // Don't zoom through the ground: keep >= 2 m above the surface.
    this.groundFrame = 14; // force a fresh ground sample
    const agl = this.heightAboveGround();
    if (agl < 2) {
      const c = camera.positionCartographic;
      camera.setView({
        destination: Cartesian3.fromRadians(c.longitude, c.latitude, c.height + (2 - agl), undefined, this.zoomScratch),
        orientation: { heading, pitch, roll: 0 },
      });
      if (step > 0) this.zoomPending = 0;
    }
  }

  /** Never below the tiles/globe (the controller's own collision only knows the globe). */
  private clampAboveGround(): void {
    const agl = this.heightAboveGround();
    if (agl >= 2) return;
    const camera = this.viewer.camera;
    const c = camera.positionCartographic;
    camera.setView({
      destination: Cartesian3.fromRadians(c.longitude, c.latitude, c.height + (2 - agl), undefined, this.zoomScratch),
      orientation: { heading: camera.heading, pitch: camera.pitch, roll: 0 },
    });
    this.groundFrame = 14;
  }

  /** Hold Z: binocular zoom (narrow FOV), eased back on release. */
  private applyFov(dt: number): void {
    const f = this.viewer.camera.frustum;
    if (!(f instanceof PerspectiveFrustum) || f.fov === undefined) return;
    if (this.defaultFov === undefined) this.defaultFov = f.fov;
    const target = this.keys.has("KeyZ") ? this.defaultFov * 0.22 : this.defaultFov;
    if (Math.abs(f.fov - target) < 1e-4) return;
    f.fov += (target - f.fov) * (1 - Math.exp(-12 * dt));
  }

  private restoreFov(): void {
    const f = this.viewer.camera.frustum;
    if (f instanceof PerspectiveFrustum && this.defaultFov !== undefined) f.fov = this.defaultFov;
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

    this.applyZoom(dt);
    this.applyFov(dt);
    this.clampAboveGround();
    const camera = this.viewer.camera;
    const boosting = this.isBoosting();
    // Speed scales with height above ground: max(20, 0.5 * AGL) m/s, times
    // the scroll cruise factor. Shift = 10x, Shift+Alt/Option = 50x (crossing
    // states). Capped near the ground so it stays controllable.
    const agl = this.heightAboveGround();
    const base = Math.max(20, 0.5 * agl) * (this.cruiseSpeedMps / FLY.defaultSpeedMps);
    const hyper = boosting && (this.keys.has("AltLeft") || this.keys.has("AltRight"));
    const mult = hyper ? 50 : boosting ? 10 : 1;
    const cap = Math.max(60, agl * 3);
    const speed = Math.min(base * mult, cap);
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
