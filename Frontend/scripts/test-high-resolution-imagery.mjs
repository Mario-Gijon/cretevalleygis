import assert from "node:assert/strict";
import { highResolutionImageryLoadStatus, resolveHighResolutionImagery } from "../src/lib/cartographic-layers.ts";

assert.equal(resolveHighResolutionImagery("pnoa", 25.13, 35.24, 8), "sentinel2024", "PNOA selection falls back to global imagery outside its coverage");
assert.equal(resolveHighResolutionImagery("pnoa", -3.70, 40.42, 8), "pnoa", "explicit PNOA works at smaller scales within Spain");
assert.equal(resolveHighResolutionImagery("pnoa", -3.70, 40.42, 14), "pnoa", "explicit PNOA works at detailed scales within Spain");
assert.equal(resolveHighResolutionImagery("automatic", 25.13, 35.24, 14), "sentinel2024", "automatic selection keeps global imagery outside Spain");
assert.equal(resolveHighResolutionImagery("automatic", -3.70, 40.42, 14), "pnoa", "automatic selection uses PNOA at detailed Spanish zooms");
assert.equal(resolveHighResolutionImagery("automatic", -3.70, 40.42, 10), "sentinel2024", "automatic selection uses Sentinel at smaller scales");
assert.equal(highResolutionImageryLoadStatus(true, false), "available", "a successful full coverage remains available");
assert.equal(highResolutionImageryLoadStatus(true, true), "partial", "a successful tile plus failed tiles is partial coverage");
assert.equal(highResolutionImageryLoadStatus(false, true), "error", "all failed tiles report an error");

console.log("High-resolution imagery regressions passed.");
