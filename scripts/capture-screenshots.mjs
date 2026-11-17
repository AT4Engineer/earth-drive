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

function attachLogging(page, log) {
  page.on("console", (msg) => {
    log.console.push({ type: msg.type(), text: msg.text() });
  });
  page.on("pageerror", (error) => {
    log.pageErrors.push(String(error));
  });
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("api.cesium.com") || url.includes("ion.cesium.com")) {
      log.ionRequests.push(url);
    }
  });
  page.on("response", (response) => {
    const url = response.url();
    if (url.includes("api.cesium.com") || url.includes("ion.cesium.com")) {
      log.ionResponses.push({ url, status: response.status() });
    }
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    process.stdout.write("map ready, capturing start\n");

    const state = await page.evaluate(() => ({
      mode: window.earthDrive.mode,
      imagery: window.earthDrive.imagery,
      terrain: window.earthDrive.terrain,
      badge: document.getElementById("mode-badge")?.textContent ?? "",
      globeShow: window.earthDrive.viewer.scene.globe.show,
    }));

    const startPath = path.join(OUT_DIR, "kingsport-start.png");
    await page.screenshot({ path: startPath, type: "png" });

    await page.evaluate(() => window.earthDrive.setDowntownLowView());
    await sleep(500);
    await page.waitForFunction(
      () => window.earthDrive?.viewer?.scene?.globe?.tilesLoaded === true,
      { timeout: 45000 },
    );
    await sleep(2000);

    const downtownPath = path.join(OUT_DIR, "kingsport-downtown.png");
    await page.screenshot({ path: downtownPath, type: "png" });

    const report = {
      url: URL,
      webgl: gl,
      launchArgs: args,
      state,
      screenshots: [startPath, downtownPath],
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
