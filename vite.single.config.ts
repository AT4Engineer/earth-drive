import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { fileURLToPath } from "node:url";
const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export default defineConfig({
  define: { CESIUM_BASE_URL: "window.CESIUM_BASE_URL" },
  resolve: {
    alias: [
      { find: /^cesium$/, replacement: r("./src/cesium-cdn-shim.ts") },
      { find: /^cesium\/Build\/Cesium\/Widgets\/widgets\.css$/, replacement: r("./src/empty.css") },
    ],
  },
  publicDir: false,
  plugins: [viteSingleFile()],
  build: { outDir: "dist-single", emptyOutDir: true, rollupOptions: { input: r("./single/index.html") } },
});
