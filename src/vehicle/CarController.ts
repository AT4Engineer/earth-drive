import {
  Cartesian3,
  Cartographic,
  Color,
  ColorBlendMode,
  ConstantPositionProperty,
  ConstantProperty,
  HeadingPitchRoll,
  JulianDate,
  Math as CesiumMath,
  Matrix4,
  Quaternion,
  Transforms,
  type Entity,
  sampleTerrainMostDetailed,
  type Viewer,
} from "cesium";
import type { FlyController } from "../camera/FlyController";
import { CHASE_CAM, NIGHT_HOURS, SEDAN_HEADING_OFFSET_RAD, START, TIME_ZONE, VEHICLE } from "../config";
import type { Hud } from "../hud/Hud";
import type { RoadHit, RoadQuery } from "../roads/RoadGraph";
import type { RoadNetwork } from "../roads/RoadNetwork";
import {
  BicycleVehicle,
  normalizeHeading,
  shortestAngle,
  type VehicleInput,
} from "./BicycleVehicle";
import { FloatingOrigin } from "./FloatingOrigin";

export type CameraMode = "chase" | "hood";

export type DriveState = {
  driving: boolean;
  speedMph: number;
  roadName: string;
  speedLimitMph: number | undefined;
  speeding: boolean;
  cameraMode: CameraMode;
  offRoad: boolean;
  longitude: number;
  latitude: number;
  heading: number;
  gear: string;
  rpm: number;
  headlights: boolean;
};

const DRIVE_CODES = new Set([
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Space",
]);

const SEDAN_URI: string = (window as any).__SEDAN_URI ?? "/models/sedan.gltf";
const BEAM_COLOR = Color.fromCssColorString("#ffe9a0").withAlpha(0.82);
const SILHOUETTE = Color.fromCssColorString("#ffe27a");

function powertrain(speedMps: number): { gear: string; rpm: number } {
  const mph = speedMps * 2.236936;
  if (mph < -0.8) {
    return { gear: "R", rpm: Math.min(3500, 900 + Math.abs(mph) * 120) };
  }
  if (Math.abs(mph) < 0.8) return { gear: "N", rpm: 800 };
  const tops = [0, 15, 30, 48, 70, 95, 130];
  let gear = 1;
  for (let i = 1; i < tops.length; i += 1) {
    gear = i;
    if (mph <= tops[i]!) break;
  }
  const lo = tops[gear - 1]!;
  const hi = tops[gear]!;
  const t = (mph - lo) / Math.max(hi - lo, 1);
  return { gear: String(gear), rpm: 900 + t * 4700 };
}

function isLocalNight(date: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 12);
  return hour >= NIGHT_HOURS.from || hour < NIGHT_HOURS.until;
}

/**
 * Enter/exit, input, terrain clamp, road snap, chase/hood cameras, and car mesh.
 */
export class CarController {
  readonly vehicle = new BicycleVehicle();
  readonly origin: FloatingOrigin;
  driving = false;
  cameraMode: CameraMode = "chase";

  private readonly viewer: Viewer;
  private readonly fly: FlyController;
  private readonly hud: Hud;
  private readonly graph: RoadQuery;
  private readonly network?: RoadNetwork;
  private readonly keys = new Set<string>();
  private readonly bodyPosition = new ConstantPositionProperty();
  private readonly bodyOrientation = new ConstantProperty(Quaternion.IDENTITY);
  private readonly car: Entity;
  private readonly beamLeft: Entity;
  private readonly beamRight: Entity;
  private height: number = START.groundEllipsoidHeightM;
  /** Ellipsoid height of the floating origin; ENU 'up' is relative to this. */
  private originHeight: number = START.groundEllipsoidHeightM;
  private lastTickMs: number | undefined;
  private camInitialized = false;
  private chaseHeading = 0;
  private readonly chasePos = new Cartesian3();
  private readonly tmp = new Cartesian3();
  private readonly tmp2 = new Cartesian3();
  private readonly tmp3 = new Cartesian3();
  private readonly tmp4 = new Cartesian3();
  private readonly enu = new Matrix4();
  private readonly invEnu = new Matrix4();
  private readonly hpr = new HeadingPitchRoll();
  private readonly quat = new Quaternion();
  private lastLon: number = START.longitude;
  private lastLat: number = START.latitude;

  constructor(viewer: Viewer, fly: FlyController, hud: Hud, graph: RoadQuery, network?: RoadNetwork) {
    this.viewer = viewer;
    this.fly = fly;
    this.hud = hud;
    this.graph = graph;
    this.network = network;
    this.origin = new FloatingOrigin(
      START.longitude,
      START.latitude,
      START.groundEllipsoidHeightM,
    );

    this.car = viewer.entities.add({
      name: "Earth Drive car",
      position: this.bodyPosition,
      orientation: this.bodyOrientation,
      model: {
        uri: SEDAN_URI,
        minimumPixelSize: 64,
        maximumScale: 3,
        silhouetteColor: SILHOUETTE,
        silhouetteSize: 2.5,
        color: Color.fromCssColorString("#ff8a3a"),
        colorBlendMode: ColorBlendMode.HIGHLIGHT,
        colorBlendAmount: 0.28,
        runAnimations: false,
        incrementallyLoadTextures: false,
        lightColor: Color.WHITE,
      },
      show: false,
    });
    this.beamLeft = this.makeBeam("headlight-left");
    this.beamRight = this.makeBeam("headlight-right");

    this.onKeyDown = this.onKeyDown.bind(this);
    this.onKeyUp = this.onKeyUp.bind(this);
    this.onBlur = this.onBlur.bind(this);
    this.onTick = this.onTick.bind(this);
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    viewer.clock.onTick.addEventListener(this.onTick);
  }

  async enterCar(options?: {
    longitude?: number;
    latitude?: number;
    heading?: number;
    speedMps?: number;
    searchRadiusM?: number;
  }): Promise<boolean> {
    const fromCam = Cartographic.fromCartesian(this.viewer.camera.positionWC);
    const lon = options?.longitude ?? CesiumMath.toDegrees(fromCam.longitude);
    const lat = options?.latitude ?? CesiumMath.toDegrees(fromCam.latitude);
    const headingHint = options?.heading ?? this.viewer.camera.heading;
    if (this.network) await this.network.setCenter(lon, lat, true);
    const hit = this.graph.nearest(lon, lat, options?.searchRadiusM ?? 400, headingHint);
    if (!hit) {
      console.warn("No road nearby to spawn the car.");
      return false;
    }

    this.height = await this.sampleTerrainHeight(hit.longitude, hit.latitude);
    this.origin.rebase(hit.longitude, hit.latitude, this.height);
    this.originHeight = this.height;
    this.vehicle.reset(0, 0, hit.heading, options?.speedMps ?? 0);
    this.lastLon = hit.longitude;
    this.lastLat = hit.latitude;
    this.attachRoad(hit);
    this.driving = true;
    this.camInitialized = false;
    this.chaseHeading = hit.heading;
    this.fly.setEnabled(false);
    this.car.show = true;
    this.updateVisual();
    this.updateCamera(1);
    this.hud.setDriving(true);
    this.hud.setDriveState(this.getState());
    return true;
  }

  exitCar(): void {
    if (!this.driving) return;
    this.driving = false;
    this.keys.clear();
    this.fly.setEnabled(true);
    const ecef = this.vehicleEcef();
    const carto = Cartographic.fromCartesian(ecef);
    this.viewer.camera.setView({
      destination: Cartesian3.fromRadians(
        carto.longitude,
        carto.latitude,
        carto.height + 25,
      ),
      orientation: {
        heading: this.vehicle.heading,
        pitch: CesiumMath.toRadians(-22),
        roll: 0,
      },
    });
    this.car.show = false;
    this.beamLeft.show = false;
    this.beamRight.show = false;
    this.hud.setDriving(false);
  }

  setCameraMode(mode: CameraMode): void {
    this.cameraMode = mode;
    this.camInitialized = false;
  }

  cycleCamera(): CameraMode {
    this.setCameraMode(this.cameraMode === "chase" ? "hood" : "chase");
    return this.cameraMode;
  }

  getState(): DriveState {
    const speedMph = Math.abs(this.vehicle.speed) * 2.236936;
    const limit = this.vehicle.road?.way.maxspeed;
    const { gear, rpm } = powertrain(this.vehicle.speed);
    return {
      driving: this.driving,
      speedMph,
      roadName: this.vehicle.offRoad ? "Off-road" : (this.vehicle.road?.label ?? "—"),
      speedLimitMph: this.vehicle.offRoad ? undefined : limit,
      speeding: !this.vehicle.offRoad && limit !== undefined && speedMph > limit + 0.5,
      cameraMode: this.cameraMode,
      offRoad: this.vehicle.offRoad,
      longitude: this.lastLon,
      latitude: this.lastLat,
      heading: this.vehicle.heading,
      gear,
      rpm,
      headlights: this.isNight(),
    };
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.code === "KeyF" && !event.repeat) {
      event.preventDefault();
      if (this.driving) this.exitCar();
      else void this.enterCar();
      return;
    }
    if (!this.driving) return;
    if (event.code === "KeyC" && !event.repeat) {
      event.preventDefault();
      this.cycleCamera();
      return;
    }
    if (DRIVE_CODES.has(event.code)) {
      event.preventDefault();
      this.keys.add(event.code);
    }
  }

  private onKeyUp(event: KeyboardEvent): void {
    this.keys.delete(event.code);
  }

  private onBlur(): void {
    this.keys.clear();
  }

  private onTick(): void {
    const now = performance.now();
    const dt =
      this.lastTickMs === undefined ? 0 : Math.min((now - this.lastTickMs) / 1000, 0.05);
    this.lastTickMs = now;
    if (!this.driving || dt <= 0) {
      if (this.car.show) this.updateVisual();
      this.hud.setDriveState(this.getState());
      return;
    }

    this.vehicle.step(dt, this.readInput());
    this.maybeRebase();
    this.followTerrainAndRoad();
    this.maybeLoadRoadTiles();
    this.updateVisual();
    this.updateCamera(dt);
    this.hud.setDriveState(this.getState());
  }

  private readInput(): VehicleInput {
    const up = this.keys.has("KeyW") || this.keys.has("ArrowUp");
    const down = this.keys.has("KeyS") || this.keys.has("ArrowDown");
    const left = this.keys.has("KeyA") || this.keys.has("ArrowLeft");
    const right = this.keys.has("KeyD") || this.keys.has("ArrowRight");
    const handbrake = this.keys.has("Space");
    let throttle = 0;
    let brake = 0;
    if (up && !down) {
      if (this.vehicle.speed < -0.6) brake = 1;
      else throttle = 1;
    } else if (down && !up) {
      if (this.vehicle.speed > 0.6) brake = 1;
      else throttle = -1;
    }
    if (handbrake) brake = Math.max(brake, 1);
    let steer = 0;
    if (left) steer -= 1;
    if (right) steer += 1;
    return { throttle, brake, steer, handbrake };
  }

  private followTerrainAndRoad(): void {
    const ecef = this.vehicleEcef();
    const carto = Cartographic.fromCartesian(ecef);
    this.lastLon = CesiumMath.toDegrees(carto.longitude);
    this.lastLat = CesiumMath.toDegrees(carto.latitude);
    const sampled = this.sampleHeight(this.lastLon, this.lastLat);
    if (sampled !== undefined) this.height = sampled;

    const hit = this.graph.nearest(
      this.lastLon,
      this.lastLat,
      VEHICLE.offRoadRadiusM + 8,
      this.vehicle.heading,
    );
    if (hit) this.attachRoad(hit);
    else this.vehicle.road = undefined;
  }

  private attachRoad(hit: RoadHit): void {
    const ecef = Cartesian3.fromDegrees(hit.longitude, hit.latitude, this.height);
    const enu = this.origin.toEnu(ecef, this.tmp);
    hit.east = enu.x;
    hit.north = enu.y;
    this.vehicle.road = hit;
  }

  /**
   * Rebase the local ENU origin when the car has moved ~2 km. Camera and car
   * positions are computed in ECEF (float64) every frame, so this does not
   * pop the camera. Lon/lat and ECEF stay in double precision out past 100 km.
   */
  private maybeRebase(): void {
    if (this.origin.horizontalRange(this.vehicle.east, this.vehicle.north) < VEHICLE.originRebaseM) {
      return;
    }
    const ecef = this.vehicleEcef();
    const carto = Cartographic.fromCartesian(ecef);
    this.origin.rebase(
      CesiumMath.toDegrees(carto.longitude),
      CesiumMath.toDegrees(carto.latitude),
      carto.height,
    );
    this.originHeight = carto.height;
    this.vehicle.shiftOrigin(this.vehicle.east, this.vehicle.north);
  }

  private vehicleEcef(): Cartesian3 {
    return this.origin.toEcef(this.vehicle.east, this.vehicle.north, this.localUp(), this.tmp);
  }

  /** Local ENU up: ellipsoid height minus the floating-origin height. */
  private localUp(extra = 0): number {
    return this.height - this.originHeight + extra;
  }

  private sampleHeight(lon: number, lat: number): number | undefined {
    const carto = Cartographic.fromDegrees(lon, lat);
    const h = this.viewer.scene.globe.getHeight(carto);
    return h !== undefined && Number.isFinite(h) ? h : undefined;
  }

  /**
   * Prefer the globe terrain height (World Terrain or Terrarium), not 3D
   * building tiles, so the car stays on the road instead of rooftops.
   */
  private async sampleTerrainHeight(lon: number, lat: number): Promise<number> {
    const sync = this.sampleHeight(lon, lat);
    if (sync !== undefined) return sync;
    const carto = Cartographic.fromDegrees(lon, lat);
    try {
      const [sampled] = await sampleTerrainMostDetailed(this.viewer.terrainProvider, [
        carto,
      ]);
      if (sampled && Number.isFinite(sampled.height)) return sampled.height;
    } catch {
      // Custom heightmap providers (Terrarium) may not support this API.
    }
    return this.height;
  }

  private isNight(): boolean {
    return isLocalNight(JulianDate.toDate(this.viewer.clock.currentTime));
  }

  private makeBeam(name: string): Entity {
    return this.viewer.entities.add({
      name,
      polyline: {
        positions: [this.tmp, this.tmp2],
        width: 24,
        material: BEAM_COLOR,
        clampToGround: false,
      },
      show: false,
    });
  }

  private updateVisual(): void {
    const ecef = this.origin.toEcef(
      this.vehicle.east,
      this.vehicle.north,
      this.localUp(),
      this.tmp,
    );
    this.bodyPosition.setValue(ecef);
    this.hpr.heading = this.vehicle.heading + SEDAN_HEADING_OFFSET_RAD;
    this.hpr.pitch = 0;
    this.hpr.roll = 0;
    Transforms.headingPitchRollQuaternion(ecef, this.hpr, undefined, undefined, this.quat);
    this.bodyOrientation.setValue(Quaternion.clone(this.quat));

    const night = this.isNight();
    if (this.car.model) {
      this.car.model.lightColor = new ConstantProperty(
        night ? Color.fromCssColorString("#fff1c8") : Color.WHITE,
      );
      this.car.model.silhouetteSize = new ConstantProperty(night ? 3.2 : 2.5);
    }
    this.updateHeadlights(night);
  }

  private updateHeadlights(night: boolean): void {
    const on = this.driving && night;
    this.beamLeft.show = on;
    this.beamRight.show = on;
    if (!on) return;
    const h = this.vehicle.heading;
    const side = 0.58;
    const startFwd = 2.25;
    const endFwd = 22;
    const startUp = 1.2;
    this.setBeam(
      this.beamLeft,
      -side,
      h,
      startFwd,
      endFwd,
      startUp,
    );
    this.setBeam(
      this.beamRight,
      side,
      h,
      startFwd,
      endFwd,
      startUp,
    );
  }

  private setBeam(
    entity: Entity,
    side: number,
    heading: number,
    startFwd: number,
    endFwd: number,
    startUp: number,
  ): void {
    const sE = Math.sin(heading);
    const cE = Math.cos(heading);
    const start = this.origin.toEcef(
      this.vehicle.east + sE * startFwd - cE * side,
      this.vehicle.north + cE * startFwd + sE * side,
      this.localUp(startUp),
      this.tmp3,
    );
    const end = this.origin.toEcef(
      this.vehicle.east + sE * endFwd - cE * side * 0.6,
      this.vehicle.north + cE * endFwd + sE * side * 0.6,
      this.localUp(0.95),
      this.tmp4,
    );
    if (entity.polyline) {
      entity.polyline.positions = new ConstantProperty([
        Cartesian3.clone(start),
        Cartesian3.clone(end),
      ]) as never;
    }
  }

  private updateCamera(dt: number): void {
    const heading = this.vehicle.heading;
    if (!this.camInitialized) {
      this.chaseHeading = heading;
    } else {
      const delta = shortestAngle(this.chaseHeading, heading);
      this.chaseHeading = normalizeHeading(
        this.chaseHeading + delta * Math.min(1, CHASE_CAM.headingLagPerSec * dt),
      );
    }

    if (this.cameraMode === "hood") {
      const dest = this.origin.toEcef(
        this.vehicle.east + Math.sin(heading) * 0.9,
        this.vehicle.north + Math.cos(heading) * 0.9,
        this.localUp(1.35),
        this.tmp,
      );
      this.smoothTo(dest, dt, true);
      this.viewer.camera.setView({
        destination: this.chasePos,
        orientation: {
          heading,
          pitch: CesiumMath.toRadians(-5),
          roll: 0,
        },
      });
      this.camInitialized = true;
      return;
    }

    const speed = Math.abs(this.vehicle.speed);
    const back = CHASE_CAM.backM + Math.min(8, speed * CHASE_CAM.speedBackGain);
    const up = CHASE_CAM.upM + Math.min(4, speed * CHASE_CAM.speedUpGain);
    const dest = this.origin.toEcef(
      this.vehicle.east - Math.sin(this.chaseHeading) * back,
      this.vehicle.north - Math.cos(this.chaseHeading) * back,
      this.localUp(up),
      this.tmp,
    );
    const lifted = this.avoidTerrainAndBuildings(dest);
    this.smoothTo(lifted, dt, false);

    const look = this.origin.toEcef(
      this.vehicle.east + Math.sin(heading) * CHASE_CAM.lookAheadM,
      this.vehicle.north + Math.cos(heading) * CHASE_CAM.lookAheadM,
      this.localUp(VEHICLE.heightM * 0.55),
      this.tmp2,
    );
    const aim = this.headingPitchFromTo(this.chasePos, look);
    this.viewer.camera.setView({
      destination: this.chasePos,
      orientation: {
        heading: aim.heading,
        pitch: aim.pitch,
        roll: 0,
      },
    });
    this.camInitialized = true;
  }

  private smoothTo(dest: Cartesian3, dt: number, snap: boolean): void {
    const easing = !this.camInitialized || snap ? 1 : Math.min(1, CHASE_CAM.lagPerSec * dt);
    if (!this.camInitialized) {
      Cartesian3.clone(dest, this.chasePos);
    } else {
      Cartesian3.lerp(this.chasePos, dest, easing, this.chasePos);
    }
  }

  private avoidTerrainAndBuildings(dest: Cartesian3): Cartesian3 {
    const carto = Cartographic.fromCartesian(dest);
    const globeH = this.viewer.scene.globe.getHeight(carto);
    let minH =
      (globeH !== undefined && Number.isFinite(globeH) ? globeH : this.height) +
      CHASE_CAM.minClearanceM;
    try {
      const sampled = this.viewer.scene.sampleHeight(carto);
      const globeBase = globeH !== undefined && Number.isFinite(globeH) ? globeH : this.height;
      // Ignore spikes from road ribbons or streaming tiles (they can lift the
      // chase cam tens of meters and look straight down at a dark sheet).
      if (
        sampled !== undefined &&
        Number.isFinite(sampled) &&
        sampled < globeBase + 25
      ) {
        minH = Math.max(minH, sampled + CHASE_CAM.minClearanceM);
      }
    } catch {
      // sampleHeight may fail while 3D tiles are still streaming.
    }
    if (carto.height >= minH) return dest;
    carto.height = minH;
    return Cartesian3.fromRadians(carto.longitude, carto.latitude, carto.height, undefined, this.tmp3);
  }

  private headingPitchFromTo(
    from: Cartesian3,
    to: Cartesian3,
  ): { heading: number; pitch: number } {
    Transforms.eastNorthUpToFixedFrame(from, undefined, this.enu);
    Matrix4.inverse(this.enu, this.invEnu);
    const local = Matrix4.multiplyByPoint(this.invEnu, to, this.tmp4);
    const heading = Math.atan2(local.x, local.y);
    const horiz = Math.hypot(local.x, local.y);
    const pitch = Math.atan2(local.z, horiz);
    return { heading, pitch };
  }

  private maybeLoadRoadTiles(): void {
    if (!this.network) return;
    void this.network.setCenter(this.lastLon, this.lastLat);
  }

  /**
   * Walk along the nearest road by `meters` (headless long-drive sim).
   * Returns false if no road is nearby at the start.
   */
  async advanceAlongRoad(meters: number): Promise<boolean> {
    const stepM = 40;
    let remaining = meters;
    let heading = this.vehicle.heading;
    let moved = false;
    while (remaining > 0) {
      const step = Math.min(stepM, remaining);
      const hit = this.graph.nearest(this.lastLon, this.lastLat, 80, heading);
      if (!hit) return moved;
      heading = hit.heading;
      const mx = 111320 * Math.cos((hit.latitude * Math.PI) / 180);
      const lon = hit.longitude + (Math.sin(heading) * step) / mx;
      const lat = hit.latitude + (Math.cos(heading) * step) / 110540;
      this.height = this.sampleHeight(lon, lat) ?? this.height;
      this.origin.rebase(lon, lat, this.height);
      this.originHeight = this.height;
      this.vehicle.reset(0, 0, heading, this.vehicle.speed);
      this.lastLon = lon;
      this.lastLat = lat;
      this.attachRoad(hit);
      this.camInitialized = true;
      if (this.network) await this.network.setCenter(lon, lat);
      this.updateVisual();
      this.updateCamera(1);
      remaining -= step;
      moved = true;
    }
    this.hud.setDriveState(this.getState());
    return moved;
  }
}
