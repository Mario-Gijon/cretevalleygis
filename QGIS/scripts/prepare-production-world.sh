#!/usr/bin/env bash
set -euo pipefail

# Reuse the local initializer for Natural Earth and global terrain, then install
# the pinned public PVGIS products into the same persistent cartographic volume.
/bin/bash /io/scripts/prepare-world.sh
/usr/bin/python3 /io/scripts/acquire_solar_products.py --product all
