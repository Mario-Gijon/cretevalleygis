import assert from "node:assert/strict";
import {
  CartographicLayerIndicatorController,
  CartographicLoadPresentationController,
  CartographicLoadRegistry,
  trackCartographicSourceLoads,
} from "../src/lib/cartographic-loading.ts";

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
const solarLoad = { id: "solar-irradiation", label: "energía solar", status: "active", revision: 1 };
controller.update([solarLoad]);
scheduler.advance(299);
assert.equal(states.some(({ state }) => state?.visible), false, "loads under 300 ms stay quiet");
controller.update([]);
scheduler.advance(1);
assert.equal(states.some(({ state }) => state?.visible), false, "a canceled quick load never flashes");

controller.update([solarLoad]);
scheduler.advance(300);
assert.equal(states.at(-1)?.state?.message, "Cargando energía solar…");
scheduler.advance(100);
controller.update([]);
scheduler.advance(299);
assert.equal(states.at(-1)?.state?.visible, true, "shown feedback stays visible for at least 400 ms");
scheduler.advance(1);
assert.equal(states.at(-1)?.state, null);

controller.update([solarLoad]);
scheduler.advance(300);
controller.update([]);
scheduler.advance(100);
controller.update([{ ...solarLoad, revision: 2 }]);
scheduler.advance(200);
assert.equal(states.at(-1)?.state?.visible, true, "a consecutive request reuses the visible indicator without flashing");
controller.update([]);
scheduler.advance(400);
assert.equal(states.at(-1)?.state, null);

const boundaries = { id: "geographic:boundaries", label: "límites", status: "active", revision: 1 };
const rivers = { id: "geographic:rivers", label: "ríos", status: "active", revision: 1 };
controller.update([solarLoad, boundaries]);
scheduler.advance(300);
assert.equal(states.at(-1)?.state?.message, "Actualizando mapa · 2 capas");
scheduler.advance(4_700);
assert.equal(states.at(-1)?.state?.message, "El mapa sigue actualizándose · 2 capas");
scheduler.advance(15_000);
controller.update([
  { ...solarLoad, status: "uncertain" },
  { ...boundaries, status: "uncertain" },
]);
assert.equal(states.at(-1)?.state?.uncertain, true, "20 seconds without confirmation switch the pill to a static uncertain state");
assert.match(states.at(-1)?.state?.message ?? "", /Respuestas pendientes/);
controller.update([{ ...solarLoad, revision: 2 }, { ...boundaries, status: "uncertain" }]);
assert.equal(states.at(-1)?.state?.uncertain, false, "a new request recovers from uncertainty while another layer remains uncertain");
assert.deepEqual(states.at(-1)?.state?.uncertainLayerIds, ["geographic:boundaries"]);
controller.dispose();
assert.equal(states.at(-1)?.state, null, "disposing clears visible state and timers");
assert.equal(scheduler.jobs.size, 0, "all per-layer presentation timers are cleared on disposal");

const fallbackScheduler = new FakeScheduler();
let fallbackPresentation = null;
const fallbackController = new CartographicLoadPresentationController((state) => { fallbackPresentation = state; }, fallbackScheduler);
fallbackController.update([{ id: "geographic:localities", label: "localidades" }]);
fallbackScheduler.advance(300);
fallbackScheduler.advance(19_700);
assert.equal(fallbackPresentation?.uncertain, true, "untracked legacy loading status becomes uncertain after 20 seconds");
fallbackController.dispose();
assert.equal(fallbackScheduler.jobs.size, 0);

const registryUpdates = [];
const registry = new CartographicLoadRegistry((loads) => registryUpdates.push(loads));
const oldRequest = {};
const secondRequest = {};
const retryRequest = {};
assert.equal(registry.begin("solar-irradiation", oldRequest), true);
assert.equal(registry.begin("solar-irradiation", oldRequest), false, "the same token is idempotent");
assert.equal(registry.snapshot()[0].revision, 1);
registry.begin("solar-irradiation", secondRequest);
assert.equal(registry.snapshot()[0].revision, 1, "concurrent requests belong to one logical generation");
registry.markUncertain("solar-irradiation", oldRequest);
assert.equal(registry.snapshot()[0].status, "active", "one active request keeps the layer active beside an uncertain request");
registry.markUncertain("solar-irradiation", secondRequest);
assert.equal(registry.snapshot()[0].status, "uncertain");
registry.begin("solar-irradiation", retryRequest);
assert.equal(registry.snapshot()[0].status, "active");
assert.equal(registry.snapshot()[0].revision, 2, "a retry after uncertainty starts a new generation");
registry.finish("solar-irradiation", oldRequest);
assert.equal(registry.snapshot()[0].status, "active", "an old completion cannot finish a newer active token");
registry.finish("solar-irradiation", retryRequest);
assert.equal(registry.snapshot()[0].status, "uncertain", "the older uncertain request remains represented");
registry.finish("solar-irradiation", secondRequest);
assert.equal(registry.snapshot()[0].status, "finished", "terminal completion is retained to suppress stale fallback loading status");
registry.clear("solar-irradiation");
assert.deepEqual(registry.snapshot(), []);

class FakeSource {
  listeners = new Map();
  on(eventName, listener) {
    const listeners = this.listeners.get(eventName) ?? new Set();
    listeners.add(listener);
    this.listeners.set(eventName, listeners);
  }
  un(eventName, listener) { this.listeners.get(eventName)?.delete(listener); }
  emit(eventName, event = {}) {
    this.listeners.get(eventName)?.forEach((listener) => listener({ ...event, type: eventName }));
  }
}

const sourceScheduler = new FakeScheduler();
const sourceRegistry = new CartographicLoadRegistry(() => {});
const groupedWms = new FakeSource();
const groupedBinding = trackCartographicSourceLoads(groupedWms, "image", sourceRegistry,
  () => ["geographic:boundaries", "geographic:localities"], 20_000, sourceScheduler);
const groupedImage = {};
groupedWms.emit("imageloadstart", { image: groupedImage });
groupedWms.emit("imageloadstart", { image: groupedImage });
assert.deepEqual(new Set(sourceRegistry.snapshot().map(({ id }) => id)), new Set(["geographic:boundaries", "geographic:localities"]), "one WMS image maps to logical overlays and duplicate starts are ignored");
groupedWms.emit("imageloadend", { image: groupedImage });
assert.deepEqual(sourceRegistry.snapshot().map(({ status }) => status), ["finished", "finished"], "one terminal event releases the single deduplicated attempt");

groupedWms.emit("imageloadstart", { image: groupedImage });
assert.equal(sourceRegistry.snapshot()[0].revision, 2, "a new start after a terminal event is a legitimate retry");
groupedWms.emit("imageloaderror", { image: groupedImage });
assert.deepEqual(new Set(sourceRegistry.snapshot().map(({ status }) => status)), new Set(["error"]), "a confirmed image error is distinct from a finished load");
groupedBinding.cleanup();

const sharedSource = new FakeSource();
const sharedBindingA = trackCartographicSourceLoads(sharedSource, "tile", sourceRegistry, () => ["nasa-observation"], 20_000, sourceScheduler);
const sharedBindingB = trackCartographicSourceLoads(sharedSource, "tile", sourceRegistry, () => ["nasa-observation"], 20_000, sourceScheduler);
const sharedTile = {};
sharedSource.emit("tileloadstart", { tile: sharedTile });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "nasa-observation")?.status, "active");
sharedBindingA.cleanup();
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "nasa-observation")?.status, "active", "cleaning one subscriber to a shared source does not clear its peer");
sharedSource.emit("tileloadend", { tile: sharedTile });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "nasa-observation")?.status, "finished");
sharedBindingB.cleanup();

const retrySource = new FakeSource();
const retryBinding = trackCartographicSourceLoads(retrySource, "tile", sourceRegistry, () => ["high-resolution-imagery"], 20_000, sourceScheduler);
const retryTile = {};
retrySource.emit("tileloadstart", { tile: retryTile });
sourceScheduler.advance(19_999);
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "high-resolution-imagery")?.status, "active");
sourceScheduler.advance(1);
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "high-resolution-imagery")?.status, "uncertain", "the watchdog marks uncertainty and does not finish the request");
const uncertainRevision = sourceRegistry.snapshot().find(({ id }) => id === "high-resolution-imagery").revision;
retrySource.emit("tileloadstart", { tile: retryTile });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "high-resolution-imagery")?.status, "active");
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "high-resolution-imagery")?.revision, uncertainRevision + 1);
retrySource.emit("tileloadend", { tile: retryTile });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "high-resolution-imagery")?.status, "active", "the older delayed response cannot finish the retry");
retrySource.emit("tileloadend", { tile: retryTile });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "high-resolution-imagery")?.status, "finished");
retryBinding.cleanup();

const concurrentSource = new FakeSource();
const concurrentBinding = trackCartographicSourceLoads(concurrentSource, "tile", sourceRegistry,
  () => ["solar-irradiation"], 20_000, sourceScheduler);
const tileA = {};
const tileB = {};
concurrentSource.emit("tileloadstart", { tile: tileA });
concurrentSource.emit("tileloadstart", { tile: tileB });
concurrentSource.emit("tileloadend", { tile: tileA });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "solar-irradiation")?.status, "active", "one tile finishing does not finish another outstanding tile");
concurrentSource.emit("tileloaderror", { tile: tileB });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "solar-irradiation")?.status, "error");
concurrentBinding.cleanup();

const hiddenSource = new FakeSource();
let hiddenLayerVisible = false;
const hiddenBinding = trackCartographicSourceLoads(hiddenSource, "tile", sourceRegistry,
  () => hiddenLayerVisible ? ["geographic:lakes"] : [], 20_000, sourceScheduler);
hiddenSource.emit("tileloadstart", { tile: {} });
assert.equal(sourceRegistry.snapshot().some(({ id }) => id === "geographic:lakes"), false, "hidden layers do not publish pending work");
hiddenLayerVisible = true;
const visibleTile = {};
hiddenSource.emit("tileloadstart", { tile: visibleTile });
hiddenBinding.cleanup();
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "geographic:lakes")?.status, "cancelled", "source cleanup releases pending work as cancellation");
hiddenSource.emit("tileloadend", { tile: visibleTile });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "geographic:lakes")?.status, "cancelled", "late events from a disposed source cannot change the terminal state");

const oldProductSource = new FakeSource();
const oldProductBinding = trackCartographicSourceLoads(oldProductSource, "tile", sourceRegistry, () => ["nasa-observation"], 20_000, sourceScheduler);
const oldProductTile = {};
oldProductSource.emit("tileloadstart", { tile: oldProductTile });
oldProductBinding.cleanup();
const newProductSource = new FakeSource();
const newProductBinding = trackCartographicSourceLoads(newProductSource, "tile", sourceRegistry, () => ["nasa-observation"], 20_000, sourceScheduler);
const newProductTile = {};
newProductSource.emit("tileloadstart", { tile: newProductTile });
const productRevision = sourceRegistry.snapshot().find(({ id }) => id === "nasa-observation").revision;
oldProductSource.emit("tileloadend", { tile: oldProductTile });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "nasa-observation")?.status, "active", "an obsolete product response cannot finish its successor");
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "nasa-observation")?.revision, productRevision);
newProductSource.emit("tileloadend", { tile: newProductTile });
assert.equal(sourceRegistry.snapshot().find(({ id }) => id === "nasa-observation")?.status, "finished");
newProductBinding.cleanup();

const layerScheduler = new FakeScheduler();
const cardStates = [];
const cardController = new CartographicLayerIndicatorController((states) => cardStates.push({ at: layerScheduler.now(), states }), layerScheduler);
cardController.update([solarLoad], ["solar-irradiation"]);
layerScheduler.advance(299);
assert.deepEqual(cardStates.at(-1)?.states ?? [], [], "card spinner does not flash for a quick load");
layerScheduler.advance(1);
assert.deepEqual(cardStates.at(-1)?.states, [{ id: "solar-irradiation", uncertain: false }], "card spinner appears after 300 ms");
layerScheduler.advance(100);
cardController.update([], ["solar-irradiation"]);
layerScheduler.advance(299);
assert.equal(cardStates.at(-1)?.states.length, 1, "each card spinner remains visible for 400 ms minimum");
layerScheduler.advance(1);
assert.deepEqual(cardStates.at(-1)?.states, []);
cardController.update([solarLoad], ["solar-irradiation"]);
layerScheduler.advance(300);
assert.equal(cardStates.at(-1)?.states.length, 1);
cardController.update([solarLoad], []);
assert.deepEqual(cardStates.at(-1)?.states, [], "hiding or removing a layer clears its indicator immediately");
assert.equal(layerScheduler.jobs.size, 0, "hidden layer timers are cleaned up immediately");
cardController.dispose();

console.log("Cartographic loading timing, uncertainty, deduplication, lifecycle and card-indicator regressions passed.");
