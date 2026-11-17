import {
  Credit,
  OpenStreetMapImageryProvider,
  UrlTemplateImageryProvider,
  type ImageryLayer,
  type Viewer,
} from "cesium";
import { STREET_LEVEL_AGL_M } from "../config";

export const OSM_CREDIT = "© OpenStreetMap contributors";

export const ESRI_CREDIT =
  "Sources: Esri, Maxar, Earthstar Geographics, and the GIS User Community";

export const ESRI_WORLD_IMAGERY_URL =
  "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

export type ImageryMode = "osm" | "satellite";

export type ImageryToggle = {
  getMode: () => ImageryMode;
  setMode: (mode: ImageryMode) => void;
  toggle: () => ImageryMode;
  /**
   * Auto-select satellite (with OSM labels) when driving or below STREET_LEVEL_AGL_M,
   * unless the user has locked a mode with M.
   */
  updateAuto: (aglM: number, driving: boolean) => void;
  destroy: () => void;
};

/** Stop requesting zooms that overmagnify into blank/white texels at street level. */
const OSM_MAX_LEVEL = 18;
const ESRI_MAX_LEVEL = 18;
const LABEL_ALPHA = 0.42;

/**
 * Esri World Imagery as the street-level default, with OSM raster as a
 * high-altitude / toggle basemap and a low-alpha label overlay on satellite.
 * M locks a manual mode; auto resumes after a later altitude-band change
 * only if the user has not locked. Locked modes stay until M is pressed again.
 */
export function addFreeImagery(
  viewer: Viewer,
  onChange?: (mode: ImageryMode) => void,
): ImageryToggle {
  const osmProvider = new OpenStreetMapImageryProvider({
    url: "https://tile.openstreetmap.org/",
    credit: new Credit(OSM_CREDIT, true),
    maximumLevel: OSM_MAX_LEVEL,
  });

  const satelliteProvider = new UrlTemplateImageryProvider({
    url: ESRI_WORLD_IMAGERY_URL,
    credit: new Credit(ESRI_CREDIT, true),
    maximumLevel: ESRI_MAX_LEVEL,
  });

  // Satellite under OSM so labels can blend on top.
  const satelliteLayer: ImageryLayer =
    viewer.imageryLayers.addImageryProvider(satelliteProvider);
  const osmLayer: ImageryLayer = viewer.imageryLayers.addImageryProvider(osmProvider);

  let mode: ImageryMode = "satellite";
  let locked = false;

  const apply = (next: ImageryMode): void => {
    mode = next;
    if (mode === "satellite") {
      satelliteLayer.show = true;
      satelliteLayer.alpha = 1;
      osmLayer.show = true;
      osmLayer.alpha = LABEL_ALPHA;
    } else {
      satelliteLayer.show = false;
      osmLayer.show = true;
      osmLayer.alpha = 1;
    }
    onChange?.(mode);
  };

  apply("satellite");

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || event.code !== "KeyM") return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    locked = true;
    apply(mode === "osm" ? "satellite" : "osm");
  };
  window.addEventListener("keydown", onKeyDown);

  return {
    getMode: () => mode,
    setMode: (next) => {
      locked = true;
      apply(next);
    },
    toggle: () => {
      locked = true;
      const next: ImageryMode = mode === "osm" ? "satellite" : "osm";
      apply(next);
      return next;
    },
    updateAuto: (aglM: number, driving: boolean) => {
      if (locked) return;
      const street = driving || aglM < STREET_LEVEL_AGL_M;
      const next: ImageryMode = street ? "satellite" : "osm";
      if (next !== mode) apply(next);
    },
    destroy: () => {
      window.removeEventListener("keydown", onKeyDown);
    },
  };
}
