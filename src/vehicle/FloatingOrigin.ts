import {
  Cartesian3,
  Cartographic,
  Ellipsoid,
  Matrix4,
  Transforms,
} from "cesium";

/**
 * Local east-north-up frame around a floating origin. Car physics run in this
 * frame; the origin is rebased when the vehicle is more than ~2 km away.
 * Geographic / ECEF positions stay in double precision.
 */
export class FloatingOrigin {
  private originEcef = new Cartesian3();
  private readonly enuToFixed = new Matrix4();
  private readonly fixedToEnu = new Matrix4();
  private readonly scratch = new Cartesian3();

  constructor(longitude: number, latitude: number, height = 0) {
    this.rebase(longitude, latitude, height);
  }

  rebase(longitude: number, latitude: number, height = 0): void {
    Cartesian3.fromDegrees(longitude, latitude, height, Ellipsoid.WGS84, this.originEcef);
    Transforms.eastNorthUpToFixedFrame(this.originEcef, Ellipsoid.WGS84, this.enuToFixed);
    Matrix4.inverse(this.enuToFixed, this.fixedToEnu);
  }

  rebaseToEcef(ecef: Cartesian3): void {
    Cartesian3.clone(ecef, this.originEcef);
    Transforms.eastNorthUpToFixedFrame(this.originEcef, Ellipsoid.WGS84, this.enuToFixed);
    Matrix4.inverse(this.enuToFixed, this.fixedToEnu);
  }

  toEnu(ecef: Cartesian3, result = new Cartesian3()): Cartesian3 {
    return Matrix4.multiplyByPoint(this.fixedToEnu, ecef, result);
  }

  toEcef(east: number, north: number, up: number, result = new Cartesian3()): Cartesian3 {
    this.scratch.x = east;
    this.scratch.y = north;
    this.scratch.z = up;
    return Matrix4.multiplyByPoint(this.enuToFixed, this.scratch, result);
  }

  horizontalRange(east: number, north: number): number {
    return Math.hypot(east, north);
  }

  originCartographic(): Cartographic {
    return Cartographic.fromCartesian(this.originEcef);
  }
}
