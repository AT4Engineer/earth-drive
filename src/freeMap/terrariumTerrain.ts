import {
  Credit,
  CustomHeightmapTerrainProvider,
  WebMercatorTilingScheme,
} from "cesium";

/** AWS Open Data Terrain Tiles (Mapzen Terrarium encoding), zoom 0–15. */
export const TERRARIUM_URL =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

export const TERRARIUM_MAX_ZOOM = 15;
/** Cesium heightmap resolution (resampled from the 256² source tile). */
const HEIGHTMAP_SIZE = 65;

/**
 * Short on-screen credit. Full AWS Terrain Tiles attribution is in the README
 * (USGS 3DEP/SRTM, ArcticDEM, EU-DEM, and other open-data contributors).
 */
export const TERRARIUM_CREDIT =
  "Terrain: AWS Terrain Tiles (USGS and other open-data contributors)";

type DecodedTile = {
  width: number;
  height: number;
  heights: Float32Array;
};

const tileCache = new Map<string, Promise<DecodedTile | undefined>>();

function cacheKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

async function loadTile(
  z: number,
  x: number,
  y: number,
): Promise<DecodedTile | undefined> {
  const key = cacheKey(z, x, y);
  let pending = tileCache.get(key);
  if (!pending) {
    pending = decodeTile(z, x, y);
    tileCache.set(key, pending);
  }
  return pending;
}

async function decodeTile(
  z: number,
  x: number,
  y: number,
): Promise<DecodedTile | undefined> {
  const url = TERRARIUM_URL.replace("{z}", String(z))
    .replace("{x}", String(x))
    .replace("{y}", String(y));
  try {
    const response = await fetch(url);
    if (!response.ok) return undefined;
    const bitmap = await createImageBitmap(await response.blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) {
      bitmap.close();
      return undefined;
    }
    context.drawImage(bitmap, 0, 0);
    const image = context.getImageData(0, 0, bitmap.width, bitmap.height);
    bitmap.close();

    const { data, width, height } = image;
    const heights = new Float32Array(width * height);
    for (let i = 0, p = 0; i < heights.length; i += 1, p += 4) {
      // Terrarium: height = R * 256 + G + B / 256 - 32768
      heights[i] = data[p] * 256 + data[p + 1] + data[p + 2] / 256 - 32768;
    }
    return { width, height, heights };
  } catch (error) {
    console.warn(`Terrarium tile failed (${z}/${x}/${y}):`, error);
    return undefined;
  }
}

/**
 * Bilinear sample a sub-rectangle of a decoded tile into a size×size heightmap.
 * u/v are in [0, 1] across the source tile; v = 0 is north (top of the image).
 */
function sampleHeightmap(
  tile: DecodedTile,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  size: number,
): Float32Array {
  const out = new Float32Array(size * size);
  const { width, height, heights } = tile;
  const last = size - 1;
  for (let row = 0; row < size; row += 1) {
    const v = v0 + ((v1 - v0) * row) / last;
    const fy = Math.min(height - 1, Math.max(0, v * (height - 1)));
    const y0 = Math.floor(fy);
    const y1 = Math.min(height - 1, y0 + 1);
    const ty = fy - y0;
    for (let col = 0; col < size; col += 1) {
      const u = u0 + ((u1 - u0) * col) / last;
      const fx = Math.min(width - 1, Math.max(0, u * (width - 1)));
      const x0 = Math.floor(fx);
      const x1 = Math.min(width - 1, x0 + 1);
      const tx = fx - x0;
      const h00 = heights[y0 * width + x0];
      const h10 = heights[y0 * width + x1];
      const h01 = heights[y1 * width + x0];
      const h11 = heights[y1 * width + x1];
      out[row * size + col] =
        h00 * (1 - tx) * (1 - ty) +
        h10 * tx * (1 - ty) +
        h01 * (1 - tx) * ty +
        h11 * tx * ty;
    }
  }
  return out;
}

async function requestHeights(
  x: number,
  y: number,
  level: number,
): Promise<Float32Array> {
  const empty = new Float32Array(HEIGHTMAP_SIZE * HEIGHTMAP_SIZE);
  const z = Math.min(level, TERRARIUM_MAX_ZOOM);
  const scale = 1 << (level - z);
  const tx = Math.floor(x / scale);
  const ty = Math.floor(y / scale);
  const tile = await loadTile(z, tx, ty);
  if (!tile) return empty;
  const u0 = x / scale - tx;
  const v0 = y / scale - ty;
  const span = 1 / scale;
  return sampleHeightmap(tile, u0, v0, u0 + span, v0 + span, HEIGHTMAP_SIZE);
}

/** Probe a world-coverage tile so we can fall back to the ellipsoid if needed. */
export async function probeTerrarium(): Promise<boolean> {
  const tile = await loadTile(0, 0, 0);
  return tile !== undefined;
}

export function createTerrariumTerrainProvider(): CustomHeightmapTerrainProvider {
  return new CustomHeightmapTerrainProvider({
    width: HEIGHTMAP_SIZE,
    height: HEIGHTMAP_SIZE,
    tilingScheme: new WebMercatorTilingScheme(),
    credit: new Credit(TERRARIUM_CREDIT, true),
    callback: requestHeights,
  });
}
