// Kingsport detail layer before/after captures (Google mode, localhost).
// Usage: node scripts/kpt-shots.mjs [spot...]
import { chromium } from "playwright";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SPOTS = {
  broad: { js: "E.setLocalTime('2026-11-30T14:30:00-05:00'); return E.enterDowntownIntersection(0);" },
  stone: { js: "E.setLocalTime('2026-11-30T14:30:00-05:00'); return E.enterCar({longitude:-82.54748,latitude:36.55895,searchRadiusM:80});" },
  resid: { js: "E.setLocalTime('2026-11-30T14:30:00-05:00'); return E.enterCar({longitude:-82.54587,latitude:36.53815,searchRadiusM:80});" },
  night: { js: "E.setLocalTime('2026-11-30T19:30:00-05:00'); return E.enterDowntownIntersection(0);" },
};
const want = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SPOTS);
const b = await chromium.launch({ headless: true, args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--no-sandbox"] });
const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
const errs = [];
p.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
p.on("console", (m) => { if (m.type() === "error" || /Kingsport/.test(m.text())) errs.push(m.text().slice(0, 300)); });
await p.goto("http://localhost:5173/", { waitUntil: "domcontentloaded" });
await p.waitForFunction(() => window.earthDrive);
await p.evaluate(() => window.earthDrive.ready);
for (const name of want) {
  const t0 = Date.now();
  const ok = await p.evaluate(`(async () => { const E = window.earthDrive; E.kingsport.setEnabled(true); ${SPOTS[name].js} })()`);
  // Handbrake: the car otherwise rolls downhill while tiles stream.
  await p.mouse.click(640, 200);
  await p.keyboard.up("Space");
  await p.keyboard.down("Space");
  // Wait for Google tiles + detail cells (bounded).
  let last = -1, stable = 0;
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    const s = await p.evaluate(() => ({ k: window.earthDrive.kingsport.stats(), t: window.earthDrive.googleTileset.tilesLoaded }));
    if (s.k.ready === last && s.t && s.k.ready >= s.k.cells) stable++; else stable = 0;
    last = s.k.ready;
    if (stable >= 3) break;
  }
  await sleep(2500);
  const st = await p.evaluate(() => ({ k: window.earthDrive.kingsport.stats(), d: window.earthDrive.getDriveState() }));
  console.log(name, ok, JSON.stringify(st).slice(0, 300), Date.now() - t0, "ms");
  await p.screenshot({ path: `screenshots/kpt-${name}.png`, timeout: 120000 });
  await p.evaluate(() => window.earthDrive.kingsport.setEnabled(false));
  await sleep(4000);
  await p.screenshot({ path: `screenshots/kpt-${name}-off.png`, timeout: 120000 });
}
console.log("errs", [...new Set(errs)].join(" | ").slice(0, 1200));
await b.close();
