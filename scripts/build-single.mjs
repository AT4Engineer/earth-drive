// Builds dist-single/earth-drive.html: one file, Cesium from the jsDelivr CDN,
// Kingsport road graph + sedan model inlined, fetch shim for /data and /models.
import fs from "node:fs";
import { execSync } from "node:child_process";
const CDN = "https://cdn.jsdelivr.net/npm/cesium@1.147.0/Build/Cesium";
const src = execSync("rg -U --no-filename -o 'import \\{[^}]*\\} from \"cesium\"' src", { encoding: "utf8" });
const names = new Set();
for (const m of src.matchAll(/\{([^}]*)\}/g))
  for (let part of m[1].split(",")) {
    part = part.trim(); if (!part || part.startsWith("type ")) continue;
    names.add(part.split(/\s+as\s+/)[0].trim());
  }
fs.writeFileSync("src/cesium-cdn-shim.ts",
  "const C = (window as any).Cesium;\n" + [...names].map(n => `export const ${n} = C.${n};`).join("\n") + "\nexport type Viewer = any;\n");
fs.mkdirSync("single", { recursive: true });
const roads = fs.readFileSync("public/data/kingsport-roads.json", "utf8");
const sedan = fs.readFileSync("public/models/sedan.gltf", "utf8");
const pre = `<script>
window.CESIUM_BASE_URL=${JSON.stringify(CDN + "/")};
(function(){var R=${JSON.stringify(roads)};var S=${JSON.stringify(sedan)};var f=window.fetch.bind(window);
window.fetch=function(u,o){var s=typeof u==="string"?u:(u&&u.url)||"";
if(s.indexOf("kingsport-roads.json")>=0)return Promise.resolve(new Response(R,{headers:{"Content-Type":"application/json"}}));
if(s.indexOf("/data/roads/")>=0||s.indexOf("data/roads/")===0)return Promise.resolve(new Response("",{status:404}));
return f(u,o);};window.__SEDAN_URI="data:model/gltf+json;base64,"+btoa(S);})();
</script>`;
let html = fs.readFileSync("index.html", "utf8")
  .replace("</title>", `</title>\n<link rel="stylesheet" href="${CDN}/Widgets/widgets.css">\n<script src="${CDN}/Cesium.js"></script>\n${pre}`);
fs.writeFileSync("single/index.html", html);
