import assert from "node:assert/strict";
import {
  generateSharedIssueDraft,
  hasExactSolarPreparation,
  IssueDraftApiError,
} from "../src/lib/issue-drafts-api.ts";

const originalFetch = globalThis.fetch;
const requests = [];
const fingerprint = "a".repeat(64);
const draft = {
  id: "synthetic-draft",
  state: "active",
  version: 7,
  gis: { step: 2, alternatives: [], criteria: [] },
  hasGeneratedSelection: false,
  generatedSelectionCurrent: false,
};

function setResponse(status, payload) {
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), method: init?.method ?? "GET", body: init?.body });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
}

try {
  setResponse(200, { success: true, data: { ...draft, version: 8 } });
  await generateSharedIssueDraft(draft, "append", undefined, fingerprint);
  assert.deepEqual(JSON.parse(requests.at(-1).body), {
    version: 7,
    mode: "append",
    preparationFingerprint: fingerprint,
  }, "solar generation sends the exact reviewed preview fingerprint");

  await generateSharedIssueDraft(draft, "replace");
  assert.deepEqual(JSON.parse(requests.at(-1).body), { version: 7, mode: "replace" },
    "traditional generation preserves the legacy request contract");

  const callsBeforeInvalid = requests.length;
  for (const invalid of [null, "", "not-a-hash", "A".repeat(64)]) {
    assert.throws(() => generateSharedIssueDraft(draft, "append", undefined, invalid), /identidad.*no es válida/i);
  }
  assert.equal(requests.length, callsBeforeInvalid, "invalid fingerprints fail before an HTTP request");

  const solarReadiness = (preparationFingerprint, preparationReviewed = true, solarEligible = true) =>
    hasExactSolarPreparation({ solarSelected: true, preparationReviewed, solarEligible, preparationFingerprint });
  assert.equal(solarReadiness(undefined), false, "solar generation requires a fingerprint");
  assert.equal(solarReadiness("invalid"), false, "solar generation rejects an invalid fingerprint");
  assert.equal(solarReadiness(fingerprint, false), false, "solar generation requires a reviewed preview");
  assert.equal(solarReadiness(fingerprint, true, false), false, "solar generation requires publishable coverage");
  assert.equal(solarReadiness(fingerprint), true, "a current complete preview enables solar generation");
  assert.equal(hasExactSolarPreparation({
    solarSelected: false, preparationReviewed: false, solarEligible: false,
  }), true, "traditional-only generation does not require a solar preview");

  setResponse(409, {
    success: false,
    message: "The reviewed GIS preparation changed.",
    error: { code: "GIS_PREPARATION_CHANGED" },
  });
  const preservedDraft = structuredClone(draft);
  await assert.rejects(
    () => generateSharedIssueDraft(draft, "append", undefined, fingerprint),
    (error) => error instanceof IssueDraftApiError && error.status === 409
      && error.code === "GIS_PREPARATION_CHANGED",
  );
  assert.deepEqual(draft, preservedDraft, "a 409 leaves the local draft available for recovery");
  const refreshedFingerprint = "b".repeat(64);
  setResponse(200, { success: true, data: { ...draft, version: 8 } });
  await generateSharedIssueDraft(draft, "append", undefined, refreshedFingerprint);
  assert.deepEqual(JSON.parse(requests.at(-1).body), {
    version: 7,
    mode: "append",
    preparationFingerprint: refreshedFingerprint,
  }, "the preserved draft can recover using an explicitly refreshed preview identity");
  console.log("PASS issue draft generation: exact fingerprint, traditional contract, validation, and recoverable 409");
} finally {
  globalThis.fetch = originalFetch;
}
