import {
  Cartographic,
  Color,
  Credit,
  Material,
  PolylineCollection,
  Cartesian3,
  type Viewer,
} from "cesium";
import { START } from "../config";
import { type RoadGraph } from "./RoadGraph";

const OVERLAY_SKIP = new Set(["service"]);
const ABOVE_TERRAIN_M = 1.2;

function colorFor(highway: string): Color {
  if (highway === "motorway" || highway === "motorway_link") {
    return Color.fromCssColorString("#f4c06a").withAlpha(0.55);
  }
  if (
    highway === "trunk" ||
    highway === "trunk_link" ||
    highway.startsWith("primary")
  ) {
    return Color.fromCssColorString("#8ec5ff").withAlpha(0.55);
  }
  if (highway.startsWith("secondary") || highway.startsWith("tertiary")) {
    return Color.fromCssColorString("#9ad7c2").withAlpha(0.45);
  }
  return Color.fromCssColorString("#d9e6f2").withAlpha(0.35);
}

function widthFor(highway: string): number {
  if (highway === "motorway" || highway === "trunk") return 5;
  if (highway.startsWith("primary") || highway.startsWith("secondary")) return 4;
  return 3;
}

function heightAt(viewer: Viewer, lon: number, lat: number): number {
  const carto = Cartographic.fromDegrees(lon, lat);
  const sampled = viewer.scene.globe.getHeight(carto);
  return (sampled !== undefined && Number.isFinite(sampled)
    ? sampled
    : START.groundEllipsoidHeightM) + ABOVE_TERRAIN_M;
}

/**
 * Subtle road overlay as a PolylineCollection (not GroundPolylinePrimitive).
 * Positions are draped to sampled terrain heights so this works with
 * Cesium World Terrain or AWS Terrarium, including under SwiftShader.
 */
export async function addRoadOverlay(viewer: Viewer, graph: RoadGraph): Promise<number> {
  const collection = new PolylineCollection();
  let count = 0;
  for (const way of graph.ways) {
    if (OVERLAY_SKIP.has(way.highway)) continue;
    const positions: Cartesian3[] = [];
    for (const index of way.nodes) {
      const n = graph.nodes[index];
      if (!n) continue;
      const lon = n[0];
      const lat = n[1];
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      positions.push(Cartesian3.fromDegrees(lon, lat, heightAt(viewer, lon, lat)));
    }
    if (positions.length < 2) continue;
    collection.add({
      positions,
      width: widthFor(way.highway),
      material: Material.fromType("Color", { color: colorFor(way.highway) }),
    });
    count += 1;
  }
  viewer.scene.primitives.add(collection);

  viewer.creditDisplay.addStaticCredit(
    new Credit("Road data © OpenStreetMap contributors (ODbL)", true),
  );
  return count;
}
