import { VEHICLE } from "../config";
import type { RoadHit } from "../roads/RoadGraph";

const AIR_DENSITY = 1.225;
const G = 9.81;

export type VehicleInput = {
  throttle: number;
  brake: number;
  steer: number;
  handbrake: boolean;
};

/**
 * Planar bicycle / Ackermann model in a local ENU frame.
 * Height is applied by the controller from terrain (and road snap).
 */
export class BicycleVehicle {
  east = 0;
  north = 0;
  /** Cesium heading: clockwise from north, radians. */
  heading = 0;
  /** Signed longitudinal speed, m/s. */
  speed = 0;
  steer = 0;
  offRoad = false;
  /** No road data here (e.g. no road tiles): drive freely, no off-road penalty. */
  noRoads = false;
  /** Road grade along the heading (rise/run, + = uphill), set by the controller. */
  grade = 0;
  road?: RoadHit;

  reset(east: number, north: number, heading: number, speed = 0): void {
    this.east = east;
    this.north = north;
    this.heading = heading;
    this.speed = speed;
    this.steer = 0;
    this.offRoad = false;
  }

  shiftOrigin(dEast: number, dNorth: number): void {
    this.east -= dEast;
    this.north -= dNorth;
  }

  step(dt: number, input: VehicleInput): void {
    const dtClamped = Math.min(Math.max(dt, 0), 0.05);
    const v = this.speed;
    const absV = Math.abs(v);
    const movingForward = v >= 0;

    const speedBlend = Math.min(1, absV / 40);
    const maxSteer = VEHICLE.maxSteerRad * (1 - 0.7 * speedBlend);
    const steerTarget = clamp(input.steer, -1, 1) * maxSteer;
    this.steer += (steerTarget - this.steer) * Math.min(1, VEHICLE.steerResponse * dtClamped);

    const drag =
      0.5 * VEHICLE.dragCd * VEHICLE.dragAreaM2 * AIR_DENSITY * v * absV;
    const rolling = VEHICLE.rollingResistance * VEHICLE.massKg * G * Math.sign(v || 1) * (absV > 0.05 ? 1 : 0);

    const cap = movingForward ? VEHICLE.maxSpeedMps : VEHICLE.maxReverseMps;
    const powerForce = VEHICLE.powerW / Math.max(absV, 3);
    const engineForce = Math.min(powerForce, VEHICLE.massKg * VEHICLE.maxAccelMps2);
    // Keep full torque until 96% of redline speed so 0–60 stays in the 8–9 s
    // window and top speed can actually approach ~120 mph.
    const rollOffStart = 0.96;
    const rollOff =
      absV < cap * rollOffStart
        ? 1
        : Math.max(0, (cap - absV) / Math.max(cap * (1 - rollOffStart), 1e-3));
    const throttleForce =
      input.throttle *
      engineForce *
      (movingForward ? rollOff : 1) *
      (this.offRoad ? 0.45 : 1);

    const brakeDecel = input.handbrake ? VEHICLE.handbrakeMps2 : VEHICLE.maxBrakeMps2;
    const brakeForce = input.brake * VEHICLE.massKg * brakeDecel;

    let accel = 0;
    if (movingForward || absV < 0.15) {
      accel = (throttleForce - brakeForce - drag - rolling) / VEHICLE.massKg;
      if (input.throttle === 0 && input.brake === 0 && !input.handbrake && absV < 0.4) {
        // Idle creep-down to a stop so the car doesn't roll forever.
        accel = -Math.sign(v) * Math.min(absV / dtClamped, 2.5);
      }
    } else {
      // Reverse: throttle while moving backward already handled by signed speed;
      // when the driver holds brake/S at a stop we flip into reverse via throttle sign in the controller.
      accel = (-throttleForce + brakeForce - drag - rolling) / VEHICLE.massKg;
    }

    // The controller encodes reverse as negative throttle.
    if (input.throttle < 0) {
      const revForce =
        Math.abs(input.throttle) *
        engineForce *
        Math.max(0, 1 - absV / VEHICLE.maxReverseMps) *
        (this.offRoad ? 0.45 : 1);
      const forwardBrake = v > 0.2 ? VEHICLE.massKg * VEHICLE.maxBrakeMps2 : 0;
      accel = (-revForce - forwardBrake - drag - rolling) / VEHICLE.massKg;
    }

    if (this.offRoad && absV > VEHICLE.offRoadMaxMps && v > 0) {
      accel -= 4;
    }

    // Gravity along the slope: climbing slows, descending speeds up.
    const sinGrade = this.grade / Math.sqrt(1 + this.grade * this.grade);
    accel -= G * sinGrade;
    this.speed += accel * dtClamped;
    if (input.throttle >= 0 && Math.abs(this.grade) < 0.02) {
      this.speed = clamp(this.speed, 0, VEHICLE.maxSpeedMps);
    } else if (input.throttle >= 0) {
      // On a slope the car may roll back (unless braking).
      this.speed = clamp(this.speed, input.brake > 0 ? 0 : -VEHICLE.maxReverseMps, VEHICLE.maxSpeedMps);
    } else {
      this.speed = clamp(this.speed, -VEHICLE.maxReverseMps, VEHICLE.maxSpeedMps);
    }
    if (Math.abs(this.speed) < 0.03 && input.throttle === 0 && input.brake === 0 && Math.abs(this.grade) < 0.04) {
      this.speed = 0;
    }

    const slip = Math.tan(this.steer);
    const yawRate = this.speed * slip / VEHICLE.wheelbaseM;
    this.heading = normalizeHeading(this.heading + yawRate * dtClamped);

    // Cesium heading 0 = north, clockwise. ENU: x=east, y=north.
    this.east += Math.sin(this.heading) * this.speed * dtClamped;
    this.north += Math.cos(this.heading) * this.speed * dtClamped;

    this.applyRoadSnap(dtClamped);
  }

  /**
   * Gentle lateral spring toward the nearest road centerline. Never teleports.
   * Also nudges heading toward the road when roughly aligned and moving.
   */
  applyRoadSnap(dt: number): void {
    const hit = this.road;
    if (!hit) {
      this.offRoad = !this.noRoads;
      return;
    }
    this.offRoad = hit.distanceM > VEHICLE.offRoadRadiusM;
    if (hit.distanceM > VEHICLE.snapRadiusM) return;

    const originLon = hit.longitude; // used only as a hint; correction is in ENU via heading
    void originLon;
    const roadEast = Math.sin(hit.heading);
    const roadNorth = Math.cos(hit.heading);
    // Vector from car to projection, in a local metric frame around the car.
    // Controller stores the projected ENU in the hit via optional fields if present.
    const snap = hit as RoadHit & { east?: number; north?: number };
    if (snap.east === undefined || snap.north === undefined) return;

    let dE = snap.east - this.east;
    let dN = snap.north - this.north;
    const along = dE * roadEast + dN * roadNorth;
    dE -= roadEast * along;
    dN -= roadNorth * along;
    const lateral = Math.hypot(dE, dN);
    if (lateral < 0.02) return;
    const gain = Math.min(1, VEHICLE.lateralCorrectPerSec * dt);
    this.east += dE * gain;
    this.north += dN * gain;

    if (Math.abs(this.speed) > 2) {
      const delta = shortestAngle(this.heading, hit.heading);
      if (Math.abs(delta) < (40 * Math.PI) / 180) {
        this.heading = normalizeHeading(
          this.heading + delta * Math.min(1, VEHICLE.headingAssistPerSec * dt),
        );
      }
    }
  }
}

export function normalizeHeading(radians: number): number {
  const twoPi = Math.PI * 2;
  return ((radians % twoPi) + twoPi) % twoPi;
}

export function shortestAngle(from: number, to: number): number {
  const twoPi = Math.PI * 2;
  return ((((to - from) % twoPi) + Math.PI * 3) % twoPi) - Math.PI;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
