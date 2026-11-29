// Usage: node scripts/tp-test.mjs "<query>" — teleport + slope checks, screenshots to screenshots/
import { chromium } from "playwright";
const q = process.argv[2] ?? "";
const tag = process.argv[3] ?? "t";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await chromium.launch({ headless: true, args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--no-sandbox"] });
const p = await b.newPage({ viewport: { width: 1024, height: 576 } });
const errs = []; p.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
p.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 200)); });
await p.goto(`http://localhost:5173/${q}`, { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => window.earthDrive);
const t0 = Date.now();
await p.evaluate(() => window.earthDrive.ready);
const st = () => p.evaluate(() => { const E = window.earthDrive; const c = E.car; return { s: E.getDriveState(), h: c && c.height, sF: c && c.slopeF, sR: c && c.slopeR, menu: !document.querySelector(".tp-menu").hidden, overlay: !document.querySelector(".tp-loading").hidden }; });
console.log("ready", Date.now() - t0, "ms", JSON.stringify(await st()));
for (const step of JSON.parse(process.argv[4] ?? "[]")) {
  if (step.key) { await p.keyboard.press(step.key); }
  if (step.type) { await p.keyboard.type(step.type, { delay: 30 }); }
  if (step.enter) { await p.keyboard.press("Enter"); }
  if (step.js) { console.log("js", JSON.stringify(await p.evaluate(step.js))?.slice(0, 300)); }
  if (step.hold) { await p.keyboard.down(step.hold); }
  if (step.release) { await p.keyboard.up(step.release); }
  if (step.wait) await sleep(step.wait);
  if (step.waitOverlay) { const t = Date.now(); await p.waitForFunction(() => document.querySelector(".tp-loading").hidden, { timeout: 120000, polling: 500 }).catch(() => console.log("overlay still up")); console.log("overlay gone after", Date.now() - t, "ms"); }
  console.log(step.label ?? "step", JSON.stringify(await st()));
  if (step.shot) await p.screenshot({ path: `screenshots/${step.shot}`, timeout: 120000 });
}
console.log("errs", [...new Set(errs)].join(" | ").slice(0, 800));
await b.close();
