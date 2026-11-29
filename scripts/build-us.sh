#!/usr/bin/env bash
# Download Geofabrik US state extracts and build z12 road tiles for all of them.
# Usage: bash scripts/build-us.sh  (logs in us-build-logs/)
set -u
cd "$(dirname "$0")/.."
STATES=(tennessee georgia kentucky virginia north-carolina california texas florida new-york illinois pennsylvania ohio michigan arizona washington massachusetts new-jersey colorado nevada oregon minnesota missouri indiana wisconsin maryland district-of-columbia south-carolina alabama louisiana oklahoma utah connecticut iowa arkansas mississippi kansas new-mexico nebraska idaho west-virginia hawaii new-hampshire maine montana rhode-island delaware south-dakota north-dakota alaska vermont wyoming)
LOG=us-build-logs
mkdir -p data-raw "$LOG"
download() {
  local s=$1 f=data-raw/$1-latest.osm.pbf
  if [ -f "$f" ]; then touch "$f.ready"; return; fi
  curl -sSfL --retry 3 -o "$f.tmp" "https://download.geofabrik.de/north-america/us/$s-latest.osm.pbf" && mv "$f.tmp" "$f" && touch "$f.ready" || echo "DL_FAIL $s" >> $LOG/downloads.log
}
( for s in "${STATES[@]}"; do
    while [ "$(jobs -rp | wc -l)" -ge 3 ]; do sleep 1; done
    download "$s" &
  done; wait; echo ALL_DL_DONE >> $LOG/downloads.log ) &
worker() {
  local w=$1 i=0
  for s in "${STATES[@]}"; do
    if [ $((i % 2)) -eq "$w" ]; then
      while [ ! -f "data-raw/$s-latest.osm.pbf.ready" ]; do
        grep -q "DL_FAIL $s" $LOG/downloads.log 2>/dev/null && break
        sleep 3
      done
      if [ -f "data-raw/$s-latest.osm.pbf.ready" ]; then
        node --max-old-space-size=5500 scripts/build-road-tiles.mjs --regions "$s" --no-manifest >> $LOG/worker$w.log 2>&1 \
          && echo "$s" >> $LOG/done.txt || echo "$s" >> $LOG/failed.txt
        node scripts/build-road-tiles.mjs --manifest-only --regions all-us-progress >> $LOG/manifest.log 2>&1
      fi
    fi
    i=$((i+1))
  done
}
worker 0 & worker 1 &
wait
node scripts/build-road-tiles.mjs --manifest-only --regions us >> $LOG/manifest.log 2>&1
echo ALL_DONE >> $LOG/done.txt
