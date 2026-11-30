import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

// Official Cesium + Vite asset layout (cesium-vite-example).
// vite-plugin-static-copy v4 preserves the src directory structure, so
// stripBase: 4 removes "node_modules/cesium/Build/Cesium" and leaves
// Assets/Workers/Widgets/ThirdParty under /cesiumStatic.
const cesiumSource = "node_modules/cesium/Build/Cesium";
const cesiumBaseUrl = "cesiumStatic";
const stripCesiumPrefix = { stripBase: 4 as const };

export default defineConfig({
  define: {
    CESIUM_BASE_URL: JSON.stringify(`/${cesiumBaseUrl}`),
  },
  plugins: [
    viteStaticCopy({
      targets: [
        { src: `${cesiumSource}/ThirdParty/**`, dest: cesiumBaseUrl, rename: stripCesiumPrefix },
        { src: `${cesiumSource}/Workers/**`, dest: cesiumBaseUrl, rename: stripCesiumPrefix },
        { src: `${cesiumSource}/Assets/**`, dest: cesiumBaseUrl, rename: stripCesiumPrefix },
        { src: `${cesiumSource}/Widgets/**`, dest: cesiumBaseUrl, rename: stripCesiumPrefix },
      ],
    }),
  ],
  server: {
    host: true,
    // The US road tiles are ~135k files; watching them exhausts inotify and
    // silently stops HMR from seeing new source files.
    watch: {
      ignored: ["**/public/data/roads/**", "**/public/data/kingsport/**", "**/node_modules/**", "**/pbf/**", "**/us-build-logs/**", "**/screenshots/**"],
    },
  },
});
