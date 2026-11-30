import {
  Cartesian3,
  Cartographic,
  EllipsoidTerrainProvider,
  Color,
  ShadowMode,
  PolylineGlowMaterialProperty,
  TranslationRotationScale,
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

/** Globe may lift the car above the ribbon by at most this much. */
const ROAD_BUMP_TOLERANCE_M = 2;
const SEDAN_URI = "/models/car-concept.glb";
const WHEEL_RADIUS_M = 0.34;
const BEAM_COLOR = Color.fromCssColorString("#fff1c4").withAlpha(0.32);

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
        minimumPixelSize: 48,
        maximumScale: 2,
        scale: 1.02,
        runAnimations: false,
        incrementallyLoadTextures: false,
        shadows: ShadowMode.ENABLED,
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
    allowNoRoad?: boolean;
  }): Promise<boolean> {
    const fromCam = Cartographic.fromCartesian(this.viewer.camera.positionWC);
    const lon = options?.longitude ?? CesiumMath.toDegrees(fromCam.longitude);
    const lat = options?.latitude ?? CesiumMath.toDegrees(fromCam.latitude);
    const headingHint = options?.heading ?? this.viewer.camera.heading;
    if (this.network) await this.network.setCenter(lon, lat, true);
    let hit = this.graph.nearest(lon, lat, options?.searchRadiusM ?? 400, headingHint);
    this.vehicle.noRoads = false;
    if (!hit) {
      if (!this.tileSurface || !options?.allowNoRoad) {
        console.warn("No road nearby to spawn the car.");
        return false;
      }
      // No road data here (e.g. road tiles not built): drop the car on the
      // 3D-tile surface at the requested point and drive freely.
      console.info("No road data near spawn point; placing car on the tile surface.");
      this.vehicle.noRoads = true;
      hit = {
        longitude: lon,
        latitude: lat,
        heading: headingHint,
        distanceM: 0,
      } as unknown as RoadHit;
    }
    this.slopeF = 0;
    this.slopeR = 0;
    this.vz = 0;
    this.vehicle.grade = 0;

    this.tileHeightInit = false;
    this.height = await this.sampleTerrainHeight(hit.longitude, hit.latitude);
    this.origin.rebase(hit.longitude, hit.latitude, this.height);
    this.originHeight = this.height;
    this.vehicle.reset(0, 0, hit.heading, options?.speedMps ?? 0);
    this.lastLon = hit.longitude;
    this.lastLat = hit.latitude;
    if (this.vehicle.noRoads) this.vehicle.road = undefined;
    else this.attachRoad(hit);
    this.driving = true;
    this.camInitialized = false;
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
    if (event.code === "KeyF" && !event.repeat && !event.shiftKey) {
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

    this.frameDt = dt;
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

  /**
   * Ground under the car: the higher of the rendered globe surface and the
   * asphalt ribbon top. The ribbon is built from terrain sampled at a fixed
   * level, so while the globe is still at a coarse LOD the car rides on the
   * visible road instead of sinking into it (or floating over a dip).
   */
  /** Google Photorealistic 3D Tiles mode: ride the photogrammetry surface. */
  tileSurface = false;
  /** Extra things the tile-height probe must ignore (GPS ribbon, etc.). */
  readonly sampleExclude: object[] = [];
  /** Ground height (ellipsoid m) where the tile probe misses, e.g. inside the
   * Kingsport detail layer's hole in the Google mesh. */
  groundFallback: ((lon: number, lat: number) => number | undefined) | undefined;

  private static readonly PROBES: readonly (readonly [number, number])[] = [
    [0, 0], [1.35, 0.8], [1.35, -0.8], [-1.35, 0.8], [-1.35, -0.8],
  ];
  private readonly probeCarto = new Cartographic();
  private readonly probeHits = new Float64Array(5);
  private readonly excludeList: object[] = [];
  private excludeKey = -1;
  private frameDt = 1 / 60;

  /**
   * Rigid ground on the photogrammetry: probe under all four wheels and the
   * center, take the HIGHEST plausible hit, and snap up to it immediately (the
   * car can never sit below the surface). Descending is rate-limited, and a
   * miss (tiles not loaded) holds the last good height, never below the Ion
   * terrain reference. The car, beams and GPS ribbon are excluded from picks.
   */
  private sampleTileHeight(lon: number, lat: number): number | undefined {
    const scene = this.viewer.scene;
    const h = this.vehicle.heading;
    const sinH = Math.sin(h);
    const cosH = Math.cos(h);
    const mLat = 1 / 110540;
    const mLon = 1 / (111320 * Math.cos((lat * Math.PI) / 180));
    if (this.excludeKey !== this.sampleExclude.length) {
      this.excludeList.length = 0;
      this.excludeList.push(this.car, this.beamLeft, this.beamRight, ...this.sampleExclude);
      this.excludeKey = this.sampleExclude.length;
    }
    this.refreshTerrainRef(lon, lat);
    const ref = this.terrainRef;
    const prev = this.height;
    const init = this.tileHeightInit;
    let top = Number.NEGATIVE_INFINITY;
    let n = 0;
    const hits = this.probeHits;
    for (let i = 0; i < CarController.PROBES.length; i += 1) {
      const [fwd, side] = CarController.PROBES[i]!;
      hits[i] = Number.NaN;
      const e = sinH * fwd + cosH * side;
      const nn = cosH * fwd - sinH * side;
      this.probeCarto.longitude = CesiumMath.toRadians(lon + e * mLon);
      this.probeCarto.latitude = CesiumMath.toRadians(lat + nn * mLat);
      this.probeCarto.height = 0;
      let v: number | undefined;
      try {
        v = scene.sampleHeight(this.probeCarto, this.excludeList as never, 0.2);
      } catch {
        v = undefined;
      }
      if ((v === undefined || !Number.isFinite(v)) && this.groundFallback) {
        v = this.groundFallback(CesiumMath.toDegrees(this.probeCarto.longitude), CesiumMath.toDegrees(this.probeCarto.latitude));
      }
      if (v === undefined || !Number.isFinite(v)) continue;
      // Coarse LODs can be hundreds of meters off: stay near bare earth.
      if (ref !== undefined ? v < ref - 25 || v > ref + 60 : v < -450) continue;
      // Once settled, ignore canopy/vehicles baked into the mesh (sudden jump
      // above the car beyond what a 60% slope over the probe offset allows).
      if (init && Math.abs(v - prev) < 8 && v > prev + 1.2 + 0.6 * Math.abs(fwd)) continue;
      hits[i] = v;
      n += 1;
      if (v > top) top = v;
    }
    const floor = ref !== undefined ? ref - 4 : Number.NEGATIVE_INFINITY;
    if (n === 0) {
      this.vz = 0;
      const fb0 = this.groundFallback?.(lon, lat);
      if (fb0 !== undefined && Number.isFinite(fb0)) return fb0;
      if (!init) return ref;
      return Math.max(prev, floor);
    }
    this.fitGroundPlane();
    // Ground under the chassis center: the fitted plane (mean of the wheels)
    // or the center probe, whichever is higher -> never inside the surface.
    let ground = top;
    const fl = hits[1]!, fr = hits[2]!, rl = hits[3]!, rr = hits[4]!;
    if (Number.isFinite(fl) && Number.isFinite(fr) && Number.isFinite(rl) && Number.isFinite(rr)) {
      ground = (fl + fr + rl + rr) / 4;
      if (Number.isFinite(hits[0]!)) ground = Math.max(ground, hits[0]!);
    }
    ground = Math.max(ground, floor);
    // Inside the Kingsport detail layer's hole the deck is the real surface:
    // never sit below it (a stray hit under the clipped mesh, or a bad spawn).
    const fb = this.groundFallback?.(lon, lat);
    if (fb !== undefined && Number.isFinite(fb) && fb > ground + 0.5) ground = fb;
    if (!init || Math.abs(ground - prev) > 8) {
      this.tileHeightInit = true;
      this.camInitialized = false;
      this.vz = 0;
      return ground;
    }
    // Follow the ground up and down every frame: tyres stay planted on
    // normal slopes; over a crest the car falls with gravity; never below.
    if (ground >= prev || prev - ground < 0.35) {
      this.vz = 0;
      return ground;
    }
    this.vz -= 9.81 * this.frameDt;
    return Math.max(ground, prev + this.vz * this.frameDt);
  }

  private vz = 0;
  /** Smoothed ground slopes (rise/run) along the heading and to the right. */
  private slopeF = 0;
  private slopeR = 0;
  private readonly tiltAxis = new Cartesian3();
  private readonly tiltN = new Cartesian3();
  private readonly tiltUp = new Cartesian3();
  private readonly tiltQ = new Quaternion();
  private readonly enuM = new Matrix4();

  /** Fit the ground plane through the 4 wheel probes (smoothed ~100 ms). */
  private fitGroundPlane(): void {
    const h = this.probeHits;
    const fl = h[1]!, fr = h[2]!, rl = h[3]!, rr = h[4]!;
    if (!(Number.isFinite(fl) && Number.isFinite(fr) && Number.isFinite(rl) && Number.isFinite(rr))) return;
    // Probe offsets: fwd +/-1.35 m (2.7 m apart), side +/-0.8 m (+ = right).
    const sF = CesiumMath.clamp((fl + fr - rl - rr) / 2 / 2.7, -0.6, 0.6);
    // Roads rarely bank more than ~8%; a larger cross-slope means a probe is
    // on the shoulder/embankment (OSM centerline vs. photogrammetry offset).
    const sR = CesiumMath.clamp((fr + rr - fl - rl) / 2 / 1.6, -0.15, 0.15);
    const k = 1 - Math.exp(-this.frameDt / 0.1);
    this.slopeF += (sF - this.slopeF) * k;
    this.slopeR += (sR - this.slopeR) * k;
    this.vehicle.grade = this.slopeF;
  }

  /** Rotate the level body quaternion so the car's up = the ground normal. */
  private applyTilt(ecef: Cartesian3, q: Quaternion): void {
    if (Math.abs(this.slopeF) < 1e-4 && Math.abs(this.slopeR) < 1e-4) return;
    const hd = this.vehicle.heading;
    const sinH = Math.sin(hd), cosH = Math.cos(hd);
    // ENU normal of z = sF*fwd + sR*right: (-sF*f - sR*r + up).
    const nx = -this.slopeF * sinH - this.slopeR * cosH;
    const ny = -this.slopeF * cosH + this.slopeR * sinH;
    Transforms.eastNorthUpToFixedFrame(ecef, undefined, this.enuM);
    this.tiltN.x = nx; this.tiltN.y = ny; this.tiltN.z = 1;
    Cartesian3.normalize(this.tiltN, this.tiltN);
    Matrix4.multiplyByPointAsVector(this.enuM, this.tiltN, this.tiltN);
    this.tiltUp.x = 0; this.tiltUp.y = 0; this.tiltUp.z = 1;
    Matrix4.multiplyByPointAsVector(this.enuM, this.tiltUp, this.tiltUp);
    Cartesian3.cross(this.tiltUp, this.tiltN, this.tiltAxis);
    const sinA = Cartesian3.magnitude(this.tiltAxis);
    if (sinA < 1e-6) return;
    Cartesian3.divideByScalar(this.tiltAxis, sinA, this.tiltAxis);
    const angle = Math.atan2(sinA, Cartesian3.dot(this.tiltUp, this.tiltN));
    Quaternion.fromAxisAngle(this.tiltAxis, angle, this.tiltQ);
    Quaternion.multiply(this.tiltQ, q, q);
  }
  private tileHeightInit = false;
  private terrainRef: number | undefined;
  private terrainRefAt = 0;
  private terrainRefBusy = false;

  /** Bare-earth reference from the terrain provider, refreshed ~1/s in the background. */
  private refreshTerrainRef(lon: number, lat: number, force = false): Promise<void> | undefined {
    const now = performance.now();
    if (this.terrainRefBusy || (!force && now - this.terrainRefAt < 1000)) return undefined;
    if (this.viewer.terrainProvider instanceof EllipsoidTerrainProvider) return undefined;
    this.terrainRefBusy = true;
    this.terrainRefAt = now;
    return sampleTerrainMostDetailed(this.viewer.terrainProvider, [Cartographic.fromDegrees(lon, lat)])
      .then((r) => {
        const h = r[0]?.height;
        if (h !== undefined && Number.isFinite(h)) this.terrainRef = h;
      })
      .catch(() => undefined)
      .finally(() => {
        this.terrainRefBusy = false;
      });
  }

  private sampleHeight(lon: number, lat: number): number | undefined {
    if (this.tileSurface) return this.sampleTileHeight(lon, lat);
    const carto = Cartographic.fromDegrees(lon, lat);
    const g = this.viewer.scene.globe.getHeight(carto);
    const globe = g !== undefined && Number.isFinite(g) ? g : undefined;
    const road = this.network?.surfaceHeight(lon, lat, this.height);
    if (globe === undefined) return road;
    if (road === undefined) return globe;
    // Ride the drawn asphalt. Only step up onto the globe for small bumps;
    // a much higher globe is a coarse LOD that is still refining.
    return globe > road && globe - road < ROAD_BUMP_TOLERANCE_M ? globe : road;
  }

  /**
   * Prefer the globe terrain height (World Terrain or Terrarium), not 3D
   * building tiles, so the car stays on the road instead of rooftops.
   */
  private async sampleTerrainHeight(lon: number, lat: number): Promise<number> {
    if (this.tileSurface) {
      this.tileHeightInit = false;
      this.terrainRefBusy = false;
      await this.refreshTerrainRef(lon, lat, true);
      try {
        const carto = Cartographic.fromDegrees(lon, lat);
        const res = await Promise.race([
          this.viewer.scene.sampleHeightMostDetailed([carto], [this.car] as never, 0.2),
          new Promise<undefined>((r) => setTimeout(() => r(undefined), 6000)),
        ]);
        const v = res?.[0]?.height;
        const ref = this.terrainRef;
        if (v !== undefined && Number.isFinite(v) && (ref === undefined || (v > ref - 25 && v < ref + 60))) {
          this.tileHeightInit = true;
          return v;
        }
      } catch (error) {
        console.warn("Tile height sample failed", error);
      }
      const quick = this.sampleTileHeight(lon, lat);
      return quick ?? this.terrainRef ?? this.height;
    }
    const road = this.network?.surfaceHeight(lon, lat);
    if (road !== undefined) return road;
    const carto = Cartographic.fromDegrees(lon, lat);
    try {
      const [sampled] = await sampleTerrainMostDetailed(this.viewer.terrainProvider, [
        carto,
      ]);
      if (sampled && Number.isFinite(sampled.height)) return sampled.height;
    } catch {
      // Custom heightmap providers (Terrarium) may not support this API.
    }
    return this.sampleHeight(lon, lat) ?? this.height;
  }

  private isNight(): boolean {
    return isLocalNight(JulianDate.toDate(this.viewer.clock.currentTime));
  }

  private makeBeam(name: string): Entity {
    return this.viewer.entities.add({
      name,
      polyline: {
        positions: [this.tmp, this.tmp2],
        width: 70,
        material: new PolylineGlowMaterialProperty({ color: BEAM_COLOR, glowPower: 0.35, taperPower: 0.6 }),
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
    if (this.tileSurface) this.applyTilt(ecef, this.quat);
    this.bodyOrientation.setValue(Quaternion.clone(this.quat));

    const night = this.isNight();
    this.updateHeadlights(night);
  }

  private wheelSpin = 0;
  private lastWheelMs = performance.now();
  private readonly wheelTrs: Record<string, TranslationRotationScale> = {
    wheel_fl: new TranslationRotationScale(),
    wheel_fr: new TranslationRotationScale(),
    wheel_rl: new TranslationRotationScale(),
    wheel_rr: new TranslationRotationScale(),
  };
  get wheelTransforms(): Record<string, TranslationRotationScale> {
    return this.wheelTrs;
  }

  /** Spin wheels with speed and steer the fronts (node-local frames of car.glb). */
  updateWheels(): void {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastWheelMs) / 1000);
    this.lastWheelMs = now;
    this.wheelSpin = (this.wheelSpin - (this.vehicle.speed * dt) / WHEEL_RADIUS_M) % (Math.PI * 2);
    const spin = Quaternion.fromAxisAngle(Cartesian3.UNIT_X, this.wheelSpin, new Quaternion());
    const steerQ = Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, -this.vehicle.steer, new Quaternion());
    const front = Quaternion.multiply(steerQ, spin, new Quaternion());
    Quaternion.clone(front, this.wheelTrs.wheel_fl!.rotation);
    Quaternion.clone(front, this.wheelTrs.wheel_fr!.rotation);
    Quaternion.clone(spin, this.wheelTrs.wheel_rl!.rotation);
    Quaternion.clone(spin, this.wheelTrs.wheel_rr!.rotation);
  }

  private updateHeadlights(night: boolean): void {
    const on = this.driving && night;
    this.beamLeft.show = on;
    this.beamRight.show = on;
    if (!on) return;
    const h = this.vehicle.heading;
    const side = 0.7;
    const startFwd = 2.2;
    const endFwd = 30;
    const startUp = 0.68;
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
      this.vehicle.east + sE * endFwd - cE * side * 1.9,
      this.vehicle.north + cE * endFwd + sE * side * 1.9,
      this.localUp(0.15),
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
    // Rigid chase cam: locked to the car's heading, no yaw lag.
    // Only vertical smoothing (bumps / photogrammetry noise), ~80 ms.
    if (!this.camInitialized || Math.abs(this.camBaseH - this.height) > 6) this.camBaseH = this.height;
    else this.camBaseH += (this.height - this.camBaseH) * Math.min(1, 12 * dt);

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

    // Fixed offset in the car's local frame (behind + up), rebuilt every frame
    // straight from the car pose, so the car stays centered at any speed.
    const speed = Math.abs(this.vehicle.speed);
    const back = CHASE_CAM.backM + Math.min(2.5, speed * CHASE_CAM.speedBackGain);
    const up = CHASE_CAM.upM + Math.min(1.2, speed * CHASE_CAM.speedUpGain);
    const baseUp = this.camBaseH - this.originHeight;
    // Follow ~50% of the car's pitch (heading stays rigidly locked).
    let camUp = baseUp + up - 0.5 * back * this.slopeF;
    if (!this.tileSurface) {
      // Free mode only: cheap globe clearance (no pick, no ray pull-in).
      const c = this.origin.toEcef(
        this.vehicle.east - Math.sin(heading) * back,
        this.vehicle.north - Math.cos(heading) * back,
        camUp,
        this.tmp,
      );
      Cartographic.fromCartesian(c, undefined, this.camCarto);
      const g = this.viewer.scene.globe.getHeight(this.camCarto);
      if (g !== undefined && Number.isFinite(g)) {
        camUp = Math.max(camUp, g + CHASE_CAM.minClearanceM - this.originHeight);
      }
    }
    this.origin.toEcef(
      this.vehicle.east - Math.sin(heading) * back,
      this.vehicle.north - Math.cos(heading) * back,
      camUp,
      this.chasePos,
    );
    const look = this.origin.toEcef(
      this.vehicle.east + Math.sin(heading) * CHASE_CAM.lookAheadM,
      this.vehicle.north + Math.cos(heading) * CHASE_CAM.lookAheadM,
      baseUp + VEHICLE.heightM * 0.55 + 0.5 * CHASE_CAM.lookAheadM * this.slopeF,
      this.tmp2,
    );
    const aim = this.headingPitchFromTo(this.chasePos, look);
    this.camOrient.heading = aim.heading;
    this.camOrient.pitch = aim.pitch;
    this.camOrient.roll = 0;
    this.camView.destination = this.chasePos;
    this.viewer.camera.setView(this.camView);
    this.camInitialized = true;
  }
  private camBaseH = 0;
  private readonly camCarto = new Cartographic();
  private readonly camOrient = { heading: 0, pitch: 0, roll: 0 };
  private readonly camView = { destination: new Cartesian3(), orientation: this.camOrient };

  private smoothTo(dest: Cartesian3, dt: number, snap: boolean): void {
    const easing = !this.camInitialized || snap ? 1 : Math.min(1, CHASE_CAM.lagPerSec * dt);
    if (!this.camInitialized) {
      Cartesian3.clone(dest, this.chasePos);
    } else {
      Cartesian3.lerp(this.chasePos, dest, easing, this.chasePos);
    }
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
