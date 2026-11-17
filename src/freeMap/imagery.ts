import {
  Credit,
  OpenStreetMapImageryProvider,
  UrlTemplateImageryProvider,
  type ImageryLayer,
  type Viewer,
} from "cesium";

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
  destroy: () => void;
};

/**
 * OSM streets as the default free basemap, with a keyless Esri World Imagery
 * satellite layer toggled by M. Credits stay on-screen via Cesium's credit display.
 */
export function addFreeImagery(
  viewer: Viewer,
  onChange?: (mode: ImageryMode) => void,
): ImageryToggle {
  const osmProvider = new OpenStreetMapImageryProvider({
    url: "https://tile.openstreetmap.org/",
    credit: new Credit(OSM_CREDIT, true),
    maximumLevel: 19,
  });

  const satelliteProvider = new UrlTemplateImageryProvider({
    url: ESRI_WORLD_IMAGERY_URL,
    credit: new Credit(ESRI_CREDIT, true),
    maximumLevel: 19,
  });

  const osmLayer: ImageryLayer = viewer.imageryLayers.addImageryProvider(osmProvider);
  const satelliteLayer: ImageryLayer =
    viewer.imageryLayers.addImageryProvider(satelliteProvider);

  let mode: ImageryMode = "osm";
  osmLayer.show = true;
  satelliteLayer.show = false;

  const apply = (next: ImageryMode): void => {
    mode = next;
    osmLayer.show = mode === "osm";
    satelliteLayer.show = mode === "satellite";
    onChange?.(mode);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || event.code !== "KeyM") return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    apply(mode === "osm" ? "satellite" : "osm");
  };
  window.addEventListener("keydown", onKeyDown);

  return {
    getMode: () => mode,
    setMode: apply,
    toggle: () => {
      const next: ImageryMode = mode === "osm" ? "satellite" : "osm";
      apply(next);
      return next;
    },
    destroy: () => {
      window.removeEventListener("keydown", onKeyDown);
    },
  };
}
