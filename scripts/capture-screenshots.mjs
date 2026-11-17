#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT_DIR = path.join(ROOT, "screenshots");
const URL = process.env.EARTH_DRIVE_URL ?? "http://localhost:5173/";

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

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const log = { console: [], pageErrors: [], ionRequests: [], ionResponses: [] };

  const { browser, page, gl, args } = await launchWithWebGL();
  attachLogging(page, log);

  try {
    process.stdout.write(`opening ${URL}\n`);
    await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await waitForMap(page);
    process.stdout.write("map ready, capturing buildings then drive shots\n");
    if (await renderingStopped(page)) {
      throw new Error("Cesium rendering stopped before captures");
    }

    process.stdout.write("moving to downtown buildings view\n");
    let downtownViewSettled = false;
    await Promise.race([
      page.evaluate(async () => {
        await window.earthDrive.setDowntownLowView();
      }).then(() => {
        downtownViewSettled = true;
      }),
      sleep(20000),
    ]);
    if (!downtownViewSettled) {
      process.stdout.write("setDowntownLowView timed out, continuing\n");
    }
    const buildingsReady = await waitForIonBuildings(page);
    process.stdout.write(`OSM Buildings ready: ${buildingsReady}\n`);
    await sleep(3500);
    const buildingsPath = path.join(OUT_DIR, "kingsport-buildings.png");
    await page.screenshot({ path: buildingsPath, type: "png" });

    const stoneOk = await page.evaluate(async () => {
      window.earthDrive.setCameraMode("chase");
      return window.earthDrive.enterStoneDrive(48);
    });
    process.stdout.write(`Stone Drive enter: ${stoneOk}\n`);
    await sleep(1500);
    const stonePath = path.join(OUT_DIR, "drive-stone-drive.png");
    await page.screenshot({ path: stonePath, type: "png" });

    const downtownOk = await page.evaluate(async () => {
      window.earthDrive.setCameraMode("chase");
      return window.earthDrive.enterDowntownIntersection(28);
    });
    process.stdout.write(`Downtown enter: ${downtownOk}\n`);
    await sleep(1200);
    const downtownPath = path.join(OUT_DIR, "drive-downtown.png");
    await page.screenshot({ path: downtownPath, type: "png" });

    const limitOk = await page.evaluate(async () => {
      window.earthDrive.setCameraMode("hood");
      return window.earthDrive.enterDowntownIntersection(42);
    });
    process.stdout.write(`Speed-limit enter: ${limitOk}\n`);
    await sleep(900);
    const limitPath = path.join(OUT_DIR, "drive-speed-limit.png");
    await page.screenshot({ path: limitPath, type: "png" });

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
    state.entered = { stone: stoneOk, downtown: downtownOk, speedLimit: limitOk };
    state.buildingsReady = buildingsReady;

    const report = {
      url: URL,
      webgl: gl,
      launchArgs: args,
      state,
      screenshots: [buildingsPath, stonePath, downtownPath, limitPath],
      ionRequests: log.ionRequests,
      ionResponses: log.ionResponses,
      pageErrors: log.pageErrors,
      console: log.console,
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
