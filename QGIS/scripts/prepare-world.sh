#!/usr/bin/env bash
set -euo pipefail

/usr/bin/python3 /io/scripts/prepare-world.py

# Regional topography is optional: keep the local Crete starter area when
# configured, while production prepares requested areas on demand.
if [[ -n "${TERRAIN_BBOX:-}" ]]; then
  if ! /usr/bin/python3 /io/scripts/prepare-terrain.py; then
    echo "WARNING: terrain preparation failed; Natural Earth remains available." >&2
  fi
else
  echo "No default regional terrain extent configured; regional terrain remains available on demand."
fi

# The global 60-second model is optional too; OSM and the local map remain
# available if NOAA is temporarily unreachable.
if ! /usr/bin/python3 /io/scripts/prepare-global-terrain.py; then
  echo "WARNING: ETOPO preparation failed; remaining map layers stay available." >&2
fi
