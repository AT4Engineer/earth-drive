#!/usr/bin/env node
// Usage: node scripts/shot.mjs <scenario.json>  — scenario: {url, shots:[{name, js, waitMs}]}
import fs from "node:fs";
import { chromium } from "playwright";
const sc = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ headless: true, args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--enable-webgl", "--ignore-gpu-blocklist", "--no-sandbox", "--disable-dev-shm-usage"] });
const page = await browser.newPage({ viewport: { width: sc.w ?? 1280, height: sc.h ?? 720 } });
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") errs.push(`${m.type()}: ${m.text().replace(/(access_token|key)=[^&\s]+/g, "$1=R").slice(0, 300)}`); });
const gstat = {};
page.on("response", (r) => { const u = r.url(); if (u.includes("googleapis.com")) { const k = r.status(); gstat[k] = (gstat[k] ?? 0) + 1; } });
await page.goto(sc.url ?? "http://127.0.0.1:5173/", { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForFunction(() => Boolean(window.earthDrive), { timeout: 60000 });
await Promise.race([page.evaluate(() => window.earthDrive.ready), sleep(90000)]);
for (const s of sc.shots) {
  const t0 = Date.now();
  try {
    const r = await Promise.race([page.evaluate(s.js), sleep(s.jsTimeout ?? 60000).then(() => "js-timeout")]);
    console.log(s.name, "js:", JSON.stringify(r)?.slice(0, 400));
  } catch (e) { console.log(s.name, "js error", String(e).slice(0, 300)); }
  try { await page.waitForFunction(() => { const E = window.earthDrive; const t = E.googleTileset; return t ? t.tilesLoaded : E.viewer.scene.globe.tilesLoaded; }, { timeout: s.tilesTimeout ?? 30000 }); } catch {}
  await sleep(s.waitMs ?? 4000);
  if (s.after) { try { console.log(s.name, "after:", JSON.stringify(await page.evaluate(s.after))?.slice(0, 600)); } catch (e) { console.log("after err", String(e).slice(0,200)); } }
  if (s.out) { try { await page.screenshot({ path: s.out, timeout: 120000 }); } catch (e) { console.log(s.name, 'screenshot failed', String(e).slice(0, 120)); } }
  console.log(s.name, "done", Date.now() - t0, "ms");
}
console.log("GOOGLE responses:", JSON.stringify(gstat));
console.log("ERRORS:", [...new Set(errs)].slice(0, 25).join("\n"));
await browser.close();
