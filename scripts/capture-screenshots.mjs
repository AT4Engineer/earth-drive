#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT_DIR = path.join(ROOT, "screenshots");
const URL = process.env.EARTH_DRIVE_URL ?? (process.argv.includes("--m3") || process.env.EARTH_DRIVE_SHOTS === "m3" ? "http://localhost:5173/?debug=1" : "http://localhost:5173/");

const LAUNCH_ARG_SETS = [
  [
    "--use-gl=swiftshader",
    "--use-angle=swiftshader",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--no-sandbox",
    "--disable-dev-shm-usage",
  ],
  [
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--no-sandbox",
    "--disable-dev-shm-usage",
  ],
];

function redactUrl(url) {
  return url.replace(/([?&](?:access_token|token|authorization)=)[^&]+/gi, "$1REDACTED");
}

function attachLogging(page, log) {
  page.on("console", (msg) => {
    log.console.push({ type: msg.type(), text: redactUrl(msg.text()) });
  });
  page.on("pageerror", (error) => {
    log.pageErrors.push(redactUrl(String(error)));
  });
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("api.cesium.com") || url.includes("ion.cesium.com")) {
      log.ionRequests.push(redactUrl(url));
    }
  });
  page.on("response", (response) => {
    const url = response.url();
    if (url.includes("api.cesium.com") || url.includes("ion.cesium.com")) {
      log.ionResponses.push({ url: redactUrl(url), status: response.status() });
    }
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForIonBuildings(page) {
  const present = await page.evaluate(() => Boolean(window.earthDrive?.ionBuildingsLoaded));
  if (!present) {
    process.stdout.write("Cesium OSM Buildings were not loaded\n");
    return false;
  }
  try {
    await page.waitForFunction(() => {
      const prims = window.earthDrive?.viewer?.scene?.primitives;
      if (!prims) return false;
      for (let i = 0; i < prims.length; i++) {
        const p = prims.get(i);
        if (!p || typeof p.tilesLoaded !== "boolean") continue;
        if (p.tilesLoaded) return true;
        const selected = p._selectedTiles?.length ?? 0;
        const ready = p.statistics?.numberOfTilesWithContentReady ?? 0;
        if ((selected > 0 || ready > 0) && p.boundingSphere?.radius > 0) return true;
      }
      return false;
    }, { timeout: 45000 });
    return true;
  } catch (error) {
    process.stdout.write(`buildings wait ended: ${error.message}\n`);
    return false;
  }
}

async function renderingStopped(page) {
  return page.evaluate(() =>
    Boolean(document.body?.innerText?.includes("Rendering has stopped")),
  );
}

async function waitForMap(page) {
  process.stdout.write("waiting for earthDrive...\n");
  await page.waitForFunction(() => Boolean(window.earthDrive), { timeout: 30000 });
  process.stdout.write("waiting for boot ready...\n");
  await Promise.race([
    page.evaluate(() => window.earthDrive.ready),
    sleep(60000).then(() => {
      throw new Error("earthDrive.ready timed out");
    }),
  ]);
  process.stdout.write("waiting for globe tiles...\n");
  try {
    await page.waitForFunction(
      () => window.earthDrive?.viewer?.scene?.globe?.tilesLoaded === true,
      { timeout: 25000 },
    );
  } catch (error) {
    process.stdout.write(`tilesLoaded wait ended: ${error.message}\n`);
  }
  await sleep(2000);
}

async function webglOk(page) {
  return page.evaluate(() => {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!gl) return { ok: false, renderer: "none" };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = ext
      ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    return { ok: true, renderer };
  });
}

async function launchWithWebGL() {
  let lastError;
  for (const args of LAUNCH_ARG_SETS) {
    const browser = await chromium.launch({
      headless: true,
      args,
    });
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
    });
    const gl = await webglOk(page);
    if (gl.ok) {
      return { browser, page, gl, args };
    }
    lastError = new Error(`WebGL unavailable with ${args.join(" ")} (${gl.renderer})`);
    await browser.close();
  }
  throw lastError ?? new Error("Could not launch Chromium with WebGL");
}


async function captureMilestone3(page, log, gl, args) {
  if (await renderingStopped(page)) {
    throw new Error("Cesium rendering stopped before captures");
  }
  const buildingsReady = await waitForIonBuildings(page);
  process.stdout.write(`OSM Buildings ready: ${buildingsReady}\n`);

  await page.evaluate(() => {
    window.earthDrive.setLocalTime("2026-11-17T14:00:00-05:00", true);
  });

  async function teleportAndWait(id) {
    const ok = await page.evaluate(async (spot) => {
      window.earthDrive.setCameraMode("chase");
      try {
        return await window.earthDrive.teleportTo(spot);
      } catch (error) {
        return `error: ${error?.message ?? error} ${String(error?.stack ?? "").slice(0, 600)}`;
      }
    }, id);
    process.stdout.write(`${id} teleport: ${ok}\n`);
    try {
      await page.waitForFunction(
        () => window.earthDrive?.viewer?.scene?.globe?.tilesLoaded === true,
        { timeout: 8000 },
      );
    } catch {
      // tilesLoaded often stays false while streaming; a short wait is enough.
    }
    await sleep(8000);
    return ok;
  }

  const i26 = await teleportAndWait("i26");
  const i26Path = path.join(OUT_DIR, "drive-i26-johnson-city.png");
  await page.screenshot({ path: i26Path, type: "png" });

  const i81 = await teleportAndWait("i81");
  const i81Path = path.join(OUT_DIR, "drive-i81-virginia.png");
  await page.screenshot({ path: i81Path, type: "png" });

  const downtown = await page.evaluate(async () => {
    window.earthDrive.setCameraMode("chase");
    return window.earthDrive.enterDowntownIntersection(28);
  });
  process.stdout.write(`downtown enter: ${downtown}\n`);
  try {
    await page.waitForFunction(
      () => window.earthDrive?.viewer?.scene?.globe?.tilesLoaded === true,
      { timeout: 8000 },
    );
  } catch {
    // streaming
  }
  await sleep(6000);
  const downtownPath = path.join(OUT_DIR, "drive-downtown.png");
  await page.screenshot({ path: downtownPath, type: "png" });

  if (await renderingStopped(page)) {
    throw new Error("Cesium rendering stopped during captures");
  }

  const state = await page.evaluate(() => ({
    mode: window.earthDrive.mode,
    imagery: window.earthDrive.imagery,
    terrain: window.earthDrive.terrain,
    badge: document.getElementById("mode-badge")?.textContent ?? "",
    drive: window.earthDrive.getDriveState(),
    tiles: window.earthDrive.getTileStats(),
  }));
  state.entered = { i26, i81, downtown };
  state.buildingsReady = buildingsReady;

  const report = {
    url: URL,
    webgl: gl,
    launchArgs: args,
    state,
    screenshots: [i26Path, i81Path, downtownPath],
    ionRequestCount: log.ionRequests.length,
    ionResponseCount: log.ionResponses.length,
    pageErrors: log.pageErrors,
    console: log.console.filter((c) => c.type !== "warning"),
  };
  await writeFile(path.join(OUT_DIR, "capture-log.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const log = { console: [], pageErrors: [], ionRequests: [], ionResponses: [] };

  const { browser, page, gl, args } = await launchWithWebGL();
  attachLogging(page, log);

  try {
    process.stdout.write(`opening ${URL}\n`);
    await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await waitForMap(page);
    const m3 = process.argv.includes("--m3") || process.env.EARTH_DRIVE_SHOTS === "m3";
    process.stdout.write(`map ready, capturing ${m3 ? "streaming (m3)" : "street-level"} shots\n`);
    if (m3) {
      await captureMilestone3(page, log, gl, args);
      return;
    }
    if (await renderingStopped(page)) {
      throw new Error("Cesium rendering stopped before captures");
    }

    const buildingsReady = await waitForIonBuildings(page);
    process.stdout.write(`OSM Buildings ready: ${buildingsReady}\n`);

    const stoneOk = await page.evaluate(async () => {
      window.earthDrive.setCameraMode("chase");
      return window.earthDrive.enterStoneDrive(48);
    });
    process.stdout.write(`Stone Drive enter: ${stoneOk}\n`);
    await sleep(2500);
    const stonePath = path.join(OUT_DIR, "drive-stone-drive.png");
    await page.screenshot({ path: stonePath, type: "png" });

    const downtownOk = await page.evaluate(async () => {
      window.earthDrive.setCameraMode("chase");
      return window.earthDrive.enterDowntownIntersection(28);
    });
    process.stdout.write(`Downtown enter: ${downtownOk}\n`);
    await sleep(2500);
    const downtownPath = path.join(OUT_DIR, "drive-downtown.png");
    await page.screenshot({ path: downtownPath, type: "png" });

    process.stdout.write("switching to night for headlights\n");
    const nightOk = await page.evaluate(async () => {
      window.earthDrive.setLocalTime("2026-11-17T20:30:00-05:00", true);
      window.earthDrive.setCameraMode("chase");
      return window.earthDrive.enterStoneDrive(40);
    });
    process.stdout.write(`Night enter: ${nightOk}\n`);
    await sleep(3000);
    const nightPath = path.join(OUT_DIR, "drive-night-headlights.png");
    await page.screenshot({ path: nightPath, type: "png" });

    if (await renderingStopped(page)) {
      throw new Error("Cesium rendering stopped during captures");
    }

    const state = await page.evaluate(() => ({
      mode: window.earthDrive.mode,
      imagery: window.earthDrive.imagery,
      terrain: window.earthDrive.terrain,
      badge: document.getElementById("mode-badge")?.textContent ?? "",
      globeShow: window.earthDrive.viewer.scene.globe.show,
      ionBuildingsLoaded: window.earthDrive.ionBuildingsLoaded,
      drive: window.earthDrive.getDriveState(),
    }));
    state.entered = { stone: stoneOk, downtown: downtownOk, night: nightOk };
    state.buildingsReady = buildingsReady;

    const report = {
      url: URL,
      webgl: gl,
      launchArgs: args,
      state,
      screenshots: [stonePath, downtownPath, nightPath],
      ionRequestCount: log.ionRequests.length,
      ionResponseCount: log.ionResponses.length,
      ionEndpointSamples: log.ionRequests.filter((u) =>
        u.includes("api.cesium.com") || u.includes("tileset.json") || u.includes("layer.json"),
      ).slice(0, 6),
      pageErrors: log.pageErrors,
      console: log.console.filter((c) => c.type !== "warning"),
    };
    await writeFile(
      path.join(OUT_DIR, "capture-log.json"),
      JSON.stringify(report, null, 2),
    );
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
