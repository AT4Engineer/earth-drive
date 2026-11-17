/**
 * Stub for a future Google Roads / Routes snap-to-road path.
 * Milestone 2 always uses the local OSM graph. When a Maps API key is
 * present this module is the hook for switching over later — it does not
 * call Google today.
 */
export function isGoogleRoadsEnabled(): boolean {
  return Boolean(import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim());
}

export async function snapToGoogleRoads(
  _longitude: number,
  _latitude: number,
): Promise<never> {
  throw new Error(
    "Google Roads/Routes snapping is stubbed until a Maps API key is provided.",
  );
}

export async function fetchGoogleRoute(
  _from: { longitude: number; latitude: number },
  _to: { longitude: number; latitude: number },
): Promise<never> {
  throw new Error(
    "Google Routes is stubbed until a Maps API key is provided.",
  );
}
