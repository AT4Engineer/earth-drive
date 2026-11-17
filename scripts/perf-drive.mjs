#!/usr/bin/env node
/**
 * Headless long-drive sim along I-26: stream tiles for 20+ km, log loads,
 * frame time, and JS heap to screenshots/perf-drive.json.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "screenshots", "perf-drive.json");
const URL = process.env.EARTH_DRIVE_URL ?? "http://localhost:5173/?debug=1";
const DISTANCE_M = Number(process.env.PERF_DRIVE_M ?? 20000);
const STEP_M = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function summarizeFrames(frames) {
  if (!frames.length) return { count: 0 };
  const sorted = [...frames].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  return {
    count: sorted.length,
    avgMs: +(sum / sorted.length).toFixed(2),
    p50Ms: +pct(50).toFixed(2),
    p95Ms: +pct(95).toFixed(2),
    maxMs: +sorted[sorted.length - 1].toFixed(2),
  };
}

async function main() {
  await mkdir(path.dirname(OUT), { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--use-gl=swiftshader",
      "--use-angle=swiftshader",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      "--no-sandbox",
      "--disable-dev-shm-usage",
    ],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const consoleLines = [];
  page.on("console", (msg) => {
    if (msg.type() !== "warning") consoleLines.push({ type: msg.type(), text: msg.text() });
  });
  page.on("pageerror", (err) => consoleLines.push({ type: "pageerror", text: String(err) }));

  try {
    process.stdout.write(`opening ${URL}\n`);
    await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.earthDrive), { timeout: 30000 });
    await Promise.race([
      page.evaluate(() => window.earthDrive.ready),
      sleep(120000).then(() => {
        throw new Error("ready timed out");
      }),
    ]);
    process.stdout.write("teleporting to I-26\n");
    const entered = await page.evaluate(async () => {
      window.earthDrive.setCameraMode("chase");
      return window.earthDrive.teleportTo("i26");
    });
    if (!entered) throw new Error("Failed to teleport onto I-26");
    await sleep(2000);

    await page.evaluate(() => {
      window.__perfFrames = [];
      let last = performance.now();
      window.earthDrive.viewer.scene.postRender.addEventListener(() => {
        const now = performance.now();
        window.__perfFrames.push(now - last);
        last = now;
        if (window.__perfFrames.length > 8000) window.__perfFrames.splice(0, 4000);
      });
    });

    const start = await page.evaluate(() => ({
      drive: window.earthDrive.getDriveState(),
      tiles: window.earthDrive.getTileStats(),
      heap: performance.memory ? performance.memory.usedJSHeapSize : null,
    }));
    process.stdout.write(
      `start ${start.drive?.latitude?.toFixed(4)}, ${start.drive?.longitude?.toFixed(4)}  tiles=${start.tiles?.loaded}\n`,
    );

    const samples = [];
    let travelled = 0;
    let stoppedEarly = false;
    while (travelled < DISTANCE_M) {
      const ok = await page.evaluate(async (step) => window.earthDrive.advanceAlongRoad(step), STEP_M);
      travelled += STEP_M;
      const sample = await page.evaluate((km) => {
        const heap = performance.memory ? performance.memory.usedJSHeapSize : null;
        return {
          km,
          heap,
          tiles: window.earthDrive.getTileStats(),
          drive: window.earthDrive.getDriveState(),
        };
      }, travelled / 1000);
      samples.push(sample);
      process.stdout.write(
        `  ${sample.km.toFixed(1)} km  heap=${sample.heap ? (sample.heap / 1048576).toFixed(1) + " MiB" : "n/a"}  tiles=${sample.tiles?.loaded} overlays=${sample.tiles?.overlays} evict=${sample.tiles?.evictions}  ${sample.drive?.roadName ?? "?"}\n`,
      );
      if (!ok) {
        stoppedEarly = true;
        process.stdout.write("stopped: no road ahead\n");
        break;
      }
    }

    // Let a few real frames render for frame-time stats.
    await sleep(2500);
    const finish = await page.evaluate(() => ({
      frames: window.__perfFrames ?? [],
      heap: performance.memory ? performance.memory.usedJSHeapSize : null,
      tiles: window.earthDrive.getTileStats(),
      events: window.earthDrive.getTileEvents(),
      drive: window.earthDrive.getDriveState(),
    }));

    const heaps = samples.map((s) => s.heap).filter((h) => typeof h === "number");
    const leakHint =
      heaps.length >= 4
        ? {
            firstMiB: +(heaps[0] / 1048576).toFixed(1),
            midMiB: +(heaps[Math.floor(heaps.length / 2)] / 1048576).toFixed(1),
            lastMiB: +(heaps[heaps.length - 1] / 1048576).toFixed(1),
            // Unbounded growth if last is much larger than mid after the ring is warm.
            grewAfterWarmupPct:
              heaps[Math.floor(heaps.length / 2)] > 0
                ? +(((heaps[heaps.length - 1] - heaps[Math.floor(heaps.length / 2)]) /
                    heaps[Math.floor(heaps.length / 2)]) *
                    100).toFixed(1)
                : null,
          }
        : null;

    const report = {
      url: URL,
      distanceRequestedM: DISTANCE_M,
      distanceTravelledM: travelled,
      stoppedEarly,
      start,
      samples: samples.map((s) => ({
        km: s.km,
        heapMiB: s.heap != null ? +(s.heap / 1048576).toFixed(2) : null,
        tiles: s.tiles,
        road: s.drive?.roadName,
        lon: s.drive?.longitude,
        lat: s.drive?.latitude,
      })),
      finish: {
        heapMiB: finish.heap != null ? +(finish.heap / 1048576).toFixed(2) : null,
        tiles: finish.tiles,
        drive: finish.drive,
      },
      frames: summarizeFrames(finish.frames),
      leakHint,
      eventCounts: finish.events.reduce((acc, e) => {
        acc[e.type] = (acc[e.type] ?? 0) + 1;
        return acc;
      }, {}),
      console: consoleLines.filter((c) => c.type === "pageerror" || c.type === "error"),
    };
    await writeFile(OUT, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    process.stdout.write(`wrote ${OUT}\n`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
