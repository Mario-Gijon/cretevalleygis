import assert from "node:assert/strict";
import { SurfaceAnalysisCoordinator, surfaceAnalysisRunLabel } from "../src/lib/surface-analysis-coordinator.ts";

const planBase = {
  surfaceId: "surface-qa",
  surfaceName: "Área QA",
  identityKey: "project:qa|session:test|surface-qa|revision:4",
  geometryRevision: 4,
  isCurrent: () => true,
};

function task(id, { inspect = async () => ({ status: "missing" }), execute = async () => ({ outcome: "saved" }) } = {}) {
  return { id, label: id, inspect, execute };
}

function plan(tasks, overrides = {}) {
  return { ...planBase, tasks, ...overrides };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const sequence = [];
const sequenceCoordinator = new SurfaceAnalysisCoordinator();
const fullTasks = [
  task("terrain", { execute: async () => { sequence.push("terrain"); return { outcome: "saved" }; } }),
  task("solar:era5-horizontal", { execute: async () => { sequence.push("era5-horizontal"); return { outcome: "saved" }; } }),
  task("solar:era5-optimal", { execute: async () => { sequence.push("era5-optimal"); return { outcome: "saved" }; } }),
  task("solar:sarah3-horizontal", { execute: async () => { sequence.push("sarah3-horizontal"); return { outcome: "partial", message: "Cobertura parcial." }; } }),
  task("solar:sarah3-optimal", { execute: async () => { sequence.push("sarah3-optimal"); return { outcome: "no-data", message: "Sin datos." }; } }),
];
await sequenceCoordinator.run(plan(fullTasks));
assert.deepEqual(sequence, ["terrain", "era5-horizontal", "era5-optimal", "sarah3-horizontal", "sarah3-optimal"],
  "topography and all catalog products run sequentially");
assert.equal(sequenceCoordinator.getSnapshot().phase, "completed-with-issues",
  "partial and no-data results are reported as incidents instead of full success");
assert.equal(surfaceAnalysisRunLabel(sequenceCoordinator.getSnapshot().phase, sequenceCoordinator.getSnapshot().tasks),
  "Análisis con incidencias", "a sequence with failed or partial tasks is not labelled as completed successfully");
assert.equal(sequenceCoordinator.getSnapshot().completedTasks, 5);
assert.equal(sequenceCoordinator.getSnapshot().tasks[3].phase, "partial");
assert.equal(sequenceCoordinator.getSnapshot().tasks[4].phase, "no-data");

let reusedExecutions = 0;
const reuseCoordinator = new SurfaceAnalysisCoordinator();
await reuseCoordinator.run(plan([
  task("terrain", { inspect: async () => ({ status: "reuse", outcome: "saved" }), execute: async () => { reusedExecutions += 1; return { outcome: "error" }; } }),
  task("solar:era5", { inspect: async () => ({ status: "reuse", outcome: "partial", message: "Snapshot actual." }), execute: async () => { reusedExecutions += 1; return { outcome: "error" }; } }),
]));
assert.equal(reusedExecutions, 0, "current snapshots are reused even when the visible product tab is different");
assert.equal(reuseCoordinator.getSnapshot().tasks[1].phase, "partial");
assert.equal(reuseCoordinator.getSnapshot().tasks[0].reused, true, "reused results are marked for clear progress feedback");

const independentCoordinator = new SurfaceAnalysisCoordinator();
const independentOrder = [];
await independentCoordinator.run(plan([
  task("terrain", { execute: async () => { independentOrder.push("terrain"); throw new Error("fallo topográfico"); } }),
  task("solar:era5", { execute: async () => { independentOrder.push("era5"); return { outcome: "saved" }; } }),
  task("solar:sarah3", { execute: async () => { independentOrder.push("sarah3"); return { outcome: "saved" }; } }),
]));
assert.deepEqual(independentOrder, ["terrain", "era5", "sarah3"], "a failed category does not block independent products");
assert.equal(independentCoordinator.getSnapshot().tasks[0].phase, "error");

const writes = [];
const persistenceCoordinator = new SurfaceAnalysisCoordinator();
await persistenceCoordinator.run(plan([
  task("solar:persistent", { execute: async (setPhase) => { setPhase("saving"); writes.push("persistent-snapshot"); return { outcome: "saved" }; } }),
  task("solar:temporary", { execute: async () => ({ outcome: "temporary", message: "Sin escrituras para superficies temporales." }) }),
]));
assert.deepEqual(writes, ["persistent-snapshot"], "only the persistent execution path writes a snapshot");
assert.equal(persistenceCoordinator.getSnapshot().tasks[1].phase, "temporary");
assert.equal(persistenceCoordinator.getSnapshot().phase, "completed", "a successful temporal run is not an incident");

let currentRevision = true;
let staleSecondTaskStarted = false;
const revisionCoordinator = new SurfaceAnalysisCoordinator();
await revisionCoordinator.run(plan([
  task("terrain", { execute: async () => { currentRevision = false; return { outcome: "saved" }; } }),
  task("solar:era5", { execute: async () => { staleSecondTaskStarted = true; return { outcome: "saved" }; } }),
], { isCurrent: () => currentRevision }));
assert.equal(staleSecondTaskStarted, false, "a geometry revision change prevents new requests");
assert.equal(revisionCoordinator.getSnapshot().phase, "cancelled");
assert.equal(revisionCoordinator.getSnapshot().tasks[1].phase, "cancelled");

const cancelCoordinator = new SurfaceAnalysisCoordinator();
const activeTask = deferred();
let activeStarted;
const activeStartedPromise = new Promise((resolve) => { activeStarted = resolve; });
let afterCancelStarted = false;
const cancelRun = cancelCoordinator.run(plan([
  task("terrain", { execute: async () => { activeStarted(); await activeTask.promise; return { outcome: "saved" }; } }),
  task("solar:era5", { execute: async () => { afterCancelStarted = true; return { outcome: "saved" }; } }),
]));
await activeStartedPromise;
cancelCoordinator.cancel();
assert.equal(cancelCoordinator.getSnapshot().phase, "stopping");
activeTask.resolve();
await cancelRun;
assert.equal(cancelCoordinator.getSnapshot().phase, "cancelled");
assert.equal(cancelCoordinator.getSnapshot().tasks[0].phase, "saved", "the active result is retained when stopping the sequence");
assert.equal(cancelCoordinator.getSnapshot().tasks[1].phase, "cancelled");
assert.equal(afterCancelStarted, false, "no requests start after cancellation");

const duplicateCoordinator = new SurfaceAnalysisCoordinator();
const duplicateTask = deferred();
let duplicateExecutions = 0;
const duplicatePlan = plan([task("terrain", { execute: async () => { duplicateExecutions += 1; await duplicateTask.promise; return { outcome: "saved" }; } })]);
const firstRun = duplicateCoordinator.run(duplicatePlan);
const secondRun = duplicateCoordinator.run(duplicatePlan);
assert.equal(firstRun, secondRun, "double clicks join the existing coordinator run");
duplicateTask.resolve();
await firstRun;
assert.equal(duplicateExecutions, 1);

const retryCoordinator = new SurfaceAnalysisCoordinator();
let retryFailures = 0;
let stableTaskChecks = 0;
let failThisTask = true;
const retryTasks = [
  task("solar:failed", { execute: async () => {
    retryFailures += 1;
    if (failThisTask) throw new Error("fallo de producto");
    return { outcome: "saved" };
  } }),
  task("solar:stable", { inspect: async () => { stableTaskChecks += 1; return { status: "reuse", outcome: "saved" }; } }),
];
await retryCoordinator.run(plan(retryTasks));
failThisTask = false;
await retryCoordinator.run(plan(retryTasks), { retryFailedOnly: true });
assert.equal(retryFailures, 2);
assert.equal(stableTaskChecks, 1, "retrying failures does not re-open successful tasks");
assert.equal(retryCoordinator.getSnapshot().phase, "completed");

const saveErrorCoordinator = new SurfaceAnalysisCoordinator();
await saveErrorCoordinator.run(plan([task("solar:save-error", {
  execute: async () => ({ outcome: "error", message: "No se pudo guardar." }),
})]));
assert.equal(saveErrorCoordinator.getSnapshot().tasks[0].phase, "error");

const unverifiedCoverageCoordinator = new SurfaceAnalysisCoordinator();
await unverifiedCoverageCoordinator.run(plan([task("terrain", {
  execute: async () => ({ outcome: "coverage-unverified", message: "Cobertura no verificada." }),
})]));
assert.equal(unverifiedCoverageCoordinator.getSnapshot().tasks[0].phase, "coverage-unverified");
assert.equal(unverifiedCoverageCoordinator.getSnapshot().phase, "completed-with-issues",
  "unknown coverage remains explicit and cannot be reported as a clean complete result");

for (const coordinator of [sequenceCoordinator, reuseCoordinator, independentCoordinator, persistenceCoordinator,
  revisionCoordinator, cancelCoordinator, duplicateCoordinator, retryCoordinator, saveErrorCoordinator,
  unverifiedCoverageCoordinator]) {
  coordinator.dispose();
}

console.log("Surface analysis sequencing, reuse, independent failures, persistence decisions, revision changes, cancellation, retry, and duplicate clicks passed.");
