import assert from "node:assert/strict";
import { CartographicLoadPresentationController, CartographicLoadRegistry, trackCartographicSourceLoads } from "../src/lib/cartographic-loading.ts";

class FakeScheduler {
  time = 0;
  nextId = 0;
  jobs = new Map();

  now = () => this.time;
  setTimeout = (callback, delay) => {
    const id = ++this.nextId;
    this.jobs.set(id, { at: this.time + delay, callback });
    return id;
  };
  clearTimeout = (id) => this.jobs.delete(id);

  advance(milliseconds) {
    const end = this.time + milliseconds;
    while (true) {
      const next = [...this.jobs.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      this.jobs.delete(next[0]);
      this.time = next[1].at;
      next[1].callback();
    }
    this.time = end;
  }
}

const scheduler = new FakeScheduler();
const states = [];
const controller = new CartographicLoadPresentationController((state) => states.push({ at: scheduler.now(), state }), scheduler);
controller.update([{ id: "solar-irradiation", label: "energía solar" }]);
scheduler.advance(299);
assert.equal(states.length, 0, "loads shorter than 300 ms stay quiet");
controller.update([]);
scheduler.advance(1);
assert.equal(states.some(({ state }) => state?.visible), false, "a canceled quick load never flashes");

controller.update([{ id: "solar-irradiation", label: "energía solar" }]);
scheduler.advance(300);
assert.equal(states.at(-1)?.state?.message, "Cargando energía solar…");
scheduler.advance(100);
controller.update([]);
scheduler.advance(299);
assert.equal(states.at(-1)?.state?.visible, true, "shown feedback stays visible for at least 400 ms");
scheduler.advance(1);
assert.equal(states.at(-1)?.state, null);

controller.update([{ id: "solar-irradiation", label: "energía solar" }]);
scheduler.advance(300);
controller.update([]);
scheduler.advance(100);
controller.update([{ id: "solar-irradiation", label: "energía solar" }]);
scheduler.advance(200);
assert.equal(states.at(-1)?.state?.visible, true, "a related request during the completion grace does not flash the indicator off");
controller.update([]);
scheduler.advance(400);
assert.equal(states.at(-1)?.state, null);

controller.update([
  { id: "solar-irradiation", label: "energía solar" },
  { id: "geographic:boundaries", label: "límites" },
]);
scheduler.advance(300);
assert.equal(states.at(-1)?.state?.message, "Actualizando mapa · 2 capas");
controller.update([{ id: "geographic:boundaries", label: "límites" }]);
assert.equal(states.at(-1)?.state?.message, "Cargando límites…", "finishing one of several layers updates the summary in place");
scheduler.advance(4_700);
assert.equal(states.at(-1)?.state?.message, "La carga de límites continúa…");
controller.dispose();
assert.equal(states.at(-1)?.state, null, "disposing clears visible state and timers");
assert.equal(scheduler.jobs.size, 0);

const registryUpdates = [];
const registry = new CartographicLoadRegistry((ids) => registryUpdates.push(ids));
const groupedRequest = {};
registry.begin("geographic:boundaries", groupedRequest);
registry.begin("geographic:localities", groupedRequest);
registry.begin("geographic:boundaries", groupedRequest);
assert.deepEqual(registry.snapshot(), ["geographic:boundaries", "geographic:localities"], "one grouped WMS image maps to logical layers and duplicate starts dedupe");
const obsoleteRequest = {};
const currentRequest = {};
registry.begin("solar-irradiation", obsoleteRequest);
registry.clear("solar-irradiation");
registry.begin("solar-irradiation", currentRequest);
registry.finish("solar-irradiation", obsoleteRequest);
assert.deepEqual(registry.snapshot(), ["geographic:boundaries", "geographic:localities", "solar-irradiation"], "an obsolete completion cannot finish a newer source request");
registry.finish("geographic:boundaries", groupedRequest);
registry.finish("geographic:localities", groupedRequest);
registry.finish("solar-irradiation", currentRequest);
assert.deepEqual(registry.snapshot(), [], "success, error, and cancellation all release request tokens through finish or clear");

class FakeSource {
  listeners = new Map();
  on(eventName, listener) {
    const listeners = this.listeners.get(eventName) ?? new Set();
    listeners.add(listener);
    this.listeners.set(eventName, listeners);
  }
  un(eventName, listener) { this.listeners.get(eventName)?.delete(listener); }
  emit(eventName, event) { this.listeners.get(eventName)?.forEach((listener) => listener(event)); }
}

const sourceUpdates = [];
const sourceRegistry = new CartographicLoadRegistry((ids) => sourceUpdates.push(ids));
const groupedWms = new FakeSource();
const groupedBinding = trackCartographicSourceLoads(groupedWms, "image", sourceRegistry,
  () => ["geographic:boundaries", "geographic:localities"], 2_000);
const groupedImage = {};
groupedWms.emit("imageloadstart", { image: groupedImage });
assert.deepEqual(new Set(sourceRegistry.snapshot()), new Set(["geographic:boundaries", "geographic:localities"]), "one composite WMS image tracks each logical overlay");

const fallbackSource = new FakeSource();
const fallbackBinding = trackCartographicSourceLoads(fallbackSource, "tile", sourceRegistry, () => ["geographic:boundaries"], 2_000);
groupedBinding.clearPending();
const fallbackTile = {};
fallbackSource.emit("tileloadstart", { tile: fallbackTile });
groupedWms.emit("imageloaderror", { image: groupedImage });
assert.deepEqual(sourceRegistry.snapshot(), ["geographic:boundaries"], "a late failed grouped request cannot finish the individual fallback request");
fallbackSource.emit("tileloadend", { tile: fallbackTile });
assert.deepEqual(sourceRegistry.snapshot(), [], "individual fallback tile completion clears its own logical layer");

const concurrentSource = new FakeSource();
const concurrentBinding = trackCartographicSourceLoads(concurrentSource, "tile", sourceRegistry, () => ["solar-irradiation"], 2_000);
const tileA = {};
const tileB = {};
concurrentSource.emit("tileloadstart", { tile: tileA });
concurrentSource.emit("tileloadstart", { tile: tileB });
concurrentSource.emit("tileloadend", { tile: tileA });
assert.deepEqual(sourceRegistry.snapshot(), ["solar-irradiation"], "one tile finishing does not hide another pending tile in the same layer");
concurrentSource.emit("tileloaderror", { tile: tileB });
assert.deepEqual(sourceRegistry.snapshot(), [], "real source errors release their request tokens");
concurrentBinding.cleanup();
fallbackBinding.cleanup();
groupedBinding.cleanup();

const canceledSource = new FakeSource();
const canceledBinding = trackCartographicSourceLoads(canceledSource, "image", sourceRegistry, () => ["nasa-observation"], 2_000);
const canceledImage = {};
canceledSource.emit("imageloadstart", { image: canceledImage });
canceledBinding.cleanup();
canceledSource.emit("imageloadend", { image: canceledImage });
assert.deepEqual(sourceRegistry.snapshot(), [], "destroying a source clears pending work and detaches listeners");

const hiddenSource = new FakeSource();
let hiddenLayerVisible = false;
const hiddenBinding = trackCartographicSourceLoads(hiddenSource, "tile", sourceRegistry,
  () => hiddenLayerVisible ? ["geographic:lakes"] : [], 2_000);
const hiddenTile = {};
hiddenSource.emit("tileloadstart", { tile: hiddenTile });
assert.deepEqual(sourceRegistry.snapshot(), [], "hidden layers do not publish a pending load");
hiddenLayerVisible = true;
const visibleTile = {};
hiddenSource.emit("tileloadstart", { tile: visibleTile });
assert.deepEqual(sourceRegistry.snapshot(), ["geographic:lakes"], "the visible source begins tracking its logical layer");
hiddenBinding.cleanup();
assert.deepEqual(sourceRegistry.snapshot(), [], "disposing the source clears its pending layer");

const oldProductSource = new FakeSource();
const oldProductBinding = trackCartographicSourceLoads(oldProductSource, "tile", sourceRegistry, () => ["nasa-observation"], 2_000);
const oldProductTile = {};
oldProductSource.emit("tileloadstart", { tile: oldProductTile });
oldProductBinding.cleanup();
const newProductSource = new FakeSource();
const newProductBinding = trackCartographicSourceLoads(newProductSource, "tile", sourceRegistry, () => ["nasa-observation"], 2_000);
const newProductTile = {};
newProductSource.emit("tileloadstart", { tile: newProductTile });
oldProductSource.emit("tileloadend", { tile: oldProductTile });
assert.deepEqual(sourceRegistry.snapshot(), ["nasa-observation"], "a late completion from the replaced product cannot finish its successor");
newProductSource.emit("tileloadend", { tile: newProductTile });
assert.deepEqual(sourceRegistry.snapshot(), [], "the replacement product completes independently");
oldProductBinding.cleanup();
newProductBinding.cleanup();

const watchdogSource = new FakeSource();
const watchdogBinding = trackCartographicSourceLoads(watchdogSource, "tile", sourceRegistry, () => ["high-resolution-imagery"], 1);
watchdogSource.emit("tileloadstart", { tile: {} });
await new Promise((resolve) => setTimeout(resolve, 12));
assert.deepEqual(sourceRegistry.snapshot(), [], "a request that never emits a terminal event cannot keep a logical load indefinitely");
watchdogBinding.cleanup();

console.log("Cartographic loading timing and request regressions passed.");
