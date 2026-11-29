import {
  Cartesian2,
  type Label,
  Cartesian3,
  Color,
  DistanceDisplayCondition,
  HorizontalOrigin,
  LabelCollection,
  LabelStyle,
  NearFarScalar,
  VerticalOrigin,
  type Viewer,
} from "cesium";
import { CITIES } from "./cities";

/**
 * Big city-name labels for fly/look mode. The city list is roughly ordered
 * by population (largest first, capitals after), so rank sets how far away
 * a label stays visible: only the biggest cities show from high up.
 */
export class CityLabels {
  private readonly labels: LabelCollection;
  private readonly items: Label[] = [];
  private frame = 0;

  constructor(private readonly viewer: Viewer) {
    this.labels = viewer.scene.primitives.add(new LabelCollection({ scene: viewer.scene })) as LabelCollection;
    CITIES.forEach((c, i) => {
      const tier = i < 12 ? 0 : i < 35 ? 1 : i < 66 ? 2 : 3;
      const maxKm = [6000, 2500, 900, 450][tier]!;
      const label = this.labels.add({
        position: Cartesian3.fromDegrees(c.lon, c.lat, 300),
        text: c.name,
        font: `${tier <= 1 ? 700 : 600} ${[34, 30, 26, 24][tier]}px system-ui, -apple-system, "Helvetica Neue", sans-serif`,
        fillColor: Color.WHITE,
        outlineColor: Color.fromBytes(10, 12, 18, 230),
        outlineWidth: 4,
        style: LabelStyle.FILL_AND_OUTLINE,
        horizontalOrigin: HorizontalOrigin.CENTER,
        verticalOrigin: VerticalOrigin.BOTTOM,
        pixelOffset: new Cartesian2(0, -6),
        // Hidden up close (you're in the city) and beyond the tier range.
        distanceDisplayCondition: new DistanceDisplayCondition(1500, maxKm * 1000),
        scaleByDistance: new NearFarScalar(5.0e3, 1.0, 4.0e6, 0.55),
        translucencyByDistance: new NearFarScalar(maxKm * 600, 1.0, maxKm * 1000, 0.0),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
      this.items.push(label);
    });
    // Depth test is off (no fighting with tiles), so hide labels that are
    // behind the Earth's horizon ourselves (~4x/s, no allocations).
    // (Driven from setVisible(), which the app calls every preRender.)
  }

  private cullHorizon(): void {
    if (!this.labels.show) return;
    this.frame += 1;
    if (this.frame % 15 !== 1) return;
    const cam = this.viewer.camera;
    const R = 6371000;
    const h = Math.max(1, cam.positionCartographic.height);
    // Camera horizon + label horizon (label lifted ~1 km so ridgelines don't clip it).
    const horizon = Math.sqrt(h * (2 * R + h)) + Math.sqrt(1000 * (2 * R + 1000));
    for (const l of this.items) l.show = Cartesian3.distance(cam.positionWC, l.position) < horizon;
  }

  setVisible(visible: boolean): void {
    this.labels.show = visible;
    this.cullHorizon();
  }
}
