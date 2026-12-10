import assert from "node:assert/strict";
import test from "node:test";
import {
  createIssuePreparationIdentity,
  hasIncompatibleIssueCells,
  getIssuePreparationCatalog,
  isCurrentIssuePreparationIdentity,
  previewIssuePreparation,
} from "../src/lib/issue-preparation-api.ts";
import { OBJECTIVE_CRITERIA } from "../src/lib/objective-criteria.ts";

const projectId = "a0000000-0000-0000-0000-000000000001";
const geometryId = "b0000000-0000-0000-0000-000000000002";
const geometryId2 = "c0000000-0000-0000-0000-000000000003";
const solarIds = [
  "solar-irradiation-mean-pvgis6-era5-horizontal-2014-2024",
  "solar-irradiation-mean-pvgis6-era5-optimal-2014-2024",
  "solar-irradiation-mean-pvgis6-sarah3-horizontal-2014-2024",
  "solar-irradiation-mean-pvgis6-sarah3-optimal-2014-2024",
];
const solarId = solarIds[0];
const productId = "pvgis6.annual_irradiation.era5.horizontal.2014-2024";
const evaluationPolicyVersion = "objective-evaluation-policy-1.0.0";

function catalogResponse() {
  const objectiveCriteria = OBJECTIVE_CRITERIA.map((criterion) => ({
    id: criterion.id, name: criterion.name, description: criterion.description,
    category: criterion.category, unit: criterion.unit, dependencies: [...criterion.dependencies],
    method: criterion.category === "geometry" ? "geodesic" : "result.statistics",
    definition_version: "1.0.0", geometry_types: ["Polygon", "MultiPolygon"],
    preview_available: true, publication_available: true,
    eligibility_policy: {
      policy_id: criterion.id === "geometry-area-ha" ? "geometry-area-geometry-only-v1"
        : criterion.id === "geometry-perimeter-m" ? "geometry-perimeter-geometry-only-v1" : `${criterion.id}-fixture-v1`,
      policy_version: evaluationPolicyVersion,
      requires_analysis: criterion.category !== "geometry",
      requires_complete_valid_footprint: criterion.category !== "geometry",
      minimum_valid_samples: criterion.category === "geometry" ? 0 : 1,
      requires_directional_samples: criterion.category === "aspect",
    },
  }));
  return {
    schema_version: "issue-preparation-catalog-1.0.0",
    catalog_version: "objective-criteria-1.0.0",
    evaluation_policy_version: evaluationPolicyVersion,
    solar_catalog_version: "solar-objective-criteria-1.0.0",
    categories: [
      { id: "geometry", name: "Geometría" }, { id: "elevation", name: "Elevación" },
      { id: "slope", name: "Pendientes" }, { id: "aspect", name: "Orientación de laderas" },
      { id: "solar", name: "Energía solar" },
    ],
    criteria: [
      ...objectiveCriteria,
      ...Array.from({ length: 4 }, (_, index) => ({
        id: solarIds[index], name: `Irradiación ${index}`, description: "Media anual", category: "solar", unit: "kWh/m²/year", dependencies: [],
        method: "solar-method", definition_version: "1.0.0", geometry_types: ["Polygon", "MultiPolygon"], preview_available: true,
        publication_available: true, product_id: [productId,
          "pvgis6.annual_irradiation.era5.optimal_surface_tilt.2014-2024",
          "pvgis6.annual_irradiation.sarah3.horizontal.2014-2024",
          "pvgis6.annual_irradiation.sarah3.optimal_surface_tilt.2014-2024"][index], provider: "PVGIS", provider_product: "PVGIS 6",
        provider_version: "6", dataset_release: "release", source: index < 2 ? "ERA5" : "SARAH3", variable: "irradiation", plane: index % 2 === 0 ? "horizontal" : "optimal_surface_tilt",
        period: "2014-2024", extraction_method: "result.statistics.weighted_mean", recommended_optimization: "maximize",
        eligibility_policy_id: "solar-objective-eligibility-1.0",
      })),
    ],
  };
}

function solarCell({ status = "partial_data", reference = 1767.864013671875, evalEligible = false } = {}) {
  return {
    criterion_id: solarId, definition_version: "1.0.0", eligibility_policy_id: "solar-objective-eligibility-1.0",
    product_id: productId, unit: "kWh/m²/year", status, data_status: "partial_data", value: reference,
    reference_value: reference, evaluation_eligible: evalEligible, evaluation_value: evalEligible ? reference : null,
    evaluation_reason: evalEligible ? null : "alternative_not_individually_eligible",
    individual_eligibility: { state: evalEligible ? "eligible" : "informational", reason: evalEligible ? null : "partial_coverage" },
    compatibility: { state: "compatible", sha256: "a".repeat(64), reason: "alternative_not_individually_eligible" },
    quality: {
      coverage: { raster_extent_percent: 100, valid_surface_percent: 49.9999999999944, valid_within_extent_percent: 49.9999999999944 },
      counts: { valid_cell_count: 7, intersected_unique_cell_count: 9, candidate_cell_count: 9, nodata_cell_count: 2 },
      representativeness: { state: "multiple_cells", warnings: [] }, warnings: ["Part of the geometry is outside the product extent."],
    },
    provenance: {
      solar_snapshot_id: geometryId, geometry_revision: 3, solar_execution_fingerprint: "b".repeat(64),
      solar_content_fingerprint: "c".repeat(64), algorithm_version: "1.0.2", source: "SARAH3", plane: "horizontal",
      period: "2014-2024", calculated_at: "2026-12-01T10:00:00Z", saved_at: "2026-12-01T10:01:00Z",
    },
  };
}

function previewResponse(cell) {
  return {
    schema_version: "issue-preparation-preview-1.1.0", catalog_version: "objective-criteria-1.0.0",
    preparation_format_version: "issue-preparation-sha256-v2", preparation_fingerprint: "f".repeat(64),
    objective_policy_version: evaluationPolicyVersion,
    solar_publication_eligibility: cell.evaluation_eligible
      ? { state: "eligible", eligible: true, reasons: [] }
      : { state: "blocked", eligible: false, reasons: [{ reason: "solar_cell_not_eligible" }] },
    objective_publication_eligibility: { state: "not_requested", eligible: true, reasons: [] },
    solar_catalog_version: "solar-objective-criteria-1.0.0", criteria: [solarId],
    compatibility: { [solarId]: {
      state: "compatible", reason: "alternative_not_individually_eligible", evaluation_eligible: false,
      compatibility_sha256: "a".repeat(64), alternative_count: 1, snapshot_count: 1, individual_available_count: 0,
      individual_eligible_count: 0, evaluation_eligible_count: 0, partial_count: 1, pending_count: 0, incompatible_count: 0,
      insufficient_data_count: 0,
    } },
    alternatives: [{ projectId, geometryId, geometryRevision: 3, cells: [cell] }],
  };
}

function objectiveCell(criterionId, value) {
  const criterion = catalogResponse().criteria.find(({ id }) => id === criterionId);
  return {
    criterion_id: criterionId, unit: criterion.unit, status: "available", data_status: "available",
    eligibility_policy_id: criterion.eligibility_policy.policy_id,
    eligibility_policy_version: evaluationPolicyVersion,
    value, reference_value: value, evaluation_value: value, evaluation_eligible: true,
    evaluation_reason: null, comparability: { state: "comparable" },
  };
}

const alternative = { projectId, geometryId, version: "d".repeat(64), name: "Área QA", type: "Polygon" };

test("catalog and solar preview validate while preserving partial reference values", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (input) => {
    requests += 1;
    return new Response(JSON.stringify(String(input).endsWith("/catalog") ? catalogResponse() : previewResponse(solarCell())), { status: 200 });
  };
  try {
    const signal = new AbortController().signal;
    const catalog = await getIssuePreparationCatalog(signal);
    const coverage = await previewIssuePreparation([alternative], [solarId], catalog, signal);
    const cell = coverage.alternatives[0].cells[0];
    assert.equal(requests, 2);
    assert.equal(catalog.criteria.filter((criterion) => criterion.category === "solar").length, 4);
    assert.equal(catalog.criteria.find((criterion) => criterion.id === solarId).publication_available, true);
    assert.equal(cell.reference_value, 1767.864013671875);
    assert.equal(cell.value, 1767.864013671875);
    assert.equal(cell.evaluation_value, null);
    assert.equal(cell.evaluation_eligible, false);
    assert.deepEqual(cell.individual_eligibility, { state: "informational", reason: "partial_coverage" });
    assert.equal(cell.quality.coverage.valid_surface_percent, 49.9999999999944);
    assert.equal(cell.status, "partial_data", "partial solar reference data remains visible in the review");
    assert.equal(cell.value, 1767.864013671875);
    assert.equal(hasIncompatibleIssueCells(coverage), true, "a selected partial criterion remains ineligible for evaluation");
    const incompatible = structuredClone(coverage);
    incompatible.alternatives[0].cells.push({ criterion_id: "terrain-slope-mean", unit: "%", value: null, status: "incompatible" });
    assert.equal(hasIncompatibleIssueCells(incompatible), true, "any incompatible matrix cell blocks generation");
    assert.equal(hasIncompatibleIssueCells(null), false, "missing previews are handled by a separate readiness check");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preview accepts a missing solar snapshot without inventing a value", async () => {
  const originalFetch = globalThis.fetch;
  const missing = previewResponse(solarCell());
  missing.alternatives[0].cells[0] = {
    ...missing.alternatives[0].cells[0],
    status: "pending", data_status: null, value: null, reference_value: null,
    evaluation_value: null, evaluation_eligible: false, evaluation_reason: "alternative_snapshot_unavailable",
    individual_eligibility: { state: "ineligible", reason: "snapshot_missing" },
    compatibility: { state: "incomplete", sha256: null, reason: "alternative_snapshot_unavailable" },
    quality: null,
    provenance: {
      ...missing.alternatives[0].cells[0].provenance,
      solar_snapshot_id: null, solar_execution_fingerprint: null, solar_content_fingerprint: null,
      algorithm_version: null, source: null, plane: null, period: null, calculated_at: null, saved_at: null,
    },
  };
  missing.compatibility[solarId] = {
    ...missing.compatibility[solarId], state: "incomplete", reason: "alternative_snapshot_unavailable",
    evaluation_eligible: false, compatibility_sha256: null, snapshot_count: 0,
    individual_available_count: 0, individual_eligible_count: 0, evaluation_eligible_count: 0,
    partial_count: 0, pending_count: 1, incompatible_count: 0,
  };
  globalThis.fetch = async (input) => new Response(JSON.stringify(
    String(input).endsWith("/catalog") ? catalogResponse() : missing
  ), { status: 200 });
  try {
    const signal = new AbortController().signal;
    const catalog = await getIssuePreparationCatalog(signal);
    const coverage = await previewIssuePreparation([alternative], [solarId], catalog, signal);
    assert.equal(coverage.alternatives[0].cells[0].status, "pending");
    assert.equal(coverage.alternatives[0].cells[0].value, null);
    assert.equal(coverage.alternatives[0].cells[0].provenance.solar_snapshot_id, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mixed preview preserves traditional zero and a globally eligible solar value", async () => {
  const originalFetch = globalThis.fetch;
  const complete = solarCell({ status: "available", reference: 1892.6124267578125, evalEligible: true });
  complete.data_status = "available";
  complete.evaluation_reason = null;
  complete.compatibility.reason = null;
  complete.quality.coverage.valid_surface_percent = 100;
  complete.quality.coverage.valid_within_extent_percent = 100;
  const mixed = previewResponse(complete);
  mixed.criteria = [solarId, "geometry-area-ha"];
  mixed.alternatives[0].cells.push(objectiveCell("geometry-area-ha", 0));
  mixed.objective_publication_eligibility = { state: "eligible", eligible: true, reasons: [] };
  mixed.compatibility[solarId] = {
    ...mixed.compatibility[solarId], state: "compatible", reason: null, evaluation_eligible: true,
    individual_available_count: 1, individual_eligible_count: 1, evaluation_eligible_count: 1,
    partial_count: 0, pending_count: 0, incompatible_count: 0, insufficient_data_count: 0,
  };
  globalThis.fetch = async (input) => new Response(JSON.stringify(
    String(input).endsWith("/catalog") ? catalogResponse() : mixed
  ), { status: 200 });
  try {
    const signal = new AbortController().signal;
    const catalog = await getIssuePreparationCatalog(signal);
    const coverage = await previewIssuePreparation([alternative], [solarId, "geometry-area-ha"], catalog, signal);
    assert.equal(coverage.alternatives[0].cells[0].evaluation_value, 1892.6124267578125);
    assert.equal(coverage.alternatives[0].cells[1].value, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preview rejects an evaluable flag with a null evaluation value", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => new Response(JSON.stringify(
    String(input).endsWith("/catalog") ? catalogResponse() : previewResponse(solarCell({ status: "available", reference: 1892, evalEligible: true }))
  ), { status: 200 });
  try {
    const signal = new AbortController().signal;
    const catalog = await getIssuePreparationCatalog(signal);
    const malformed = previewResponse(solarCell({ status: "available", reference: 1892, evalEligible: true }));
    malformed.alternatives[0].cells[0].evaluation_value = null;
    globalThis.fetch = async (input) => new Response(JSON.stringify(String(input).endsWith("/catalog") ? catalogResponse() : malformed), { status: 200 });
    await assert.rejects(previewIssuePreparation([alternative], [solarId], catalog, signal), /evaluable|elegibilidad/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preview rejects a response for another alternative", async () => {
  const originalFetch = globalThis.fetch;
  const wrong = previewResponse(solarCell());
  wrong.alternatives[0].geometryId = geometryId2;
  globalThis.fetch = async (input) => new Response(JSON.stringify(String(input).endsWith("/catalog") ? catalogResponse() : wrong), { status: 200 });
  try {
    const signal = new AbortController().signal;
    const catalog = await getIssuePreparationCatalog(signal);
    await assert.rejects(previewIssuePreparation([alternative], [solarId], catalog, signal), /alternativa distinta/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a late preview cannot replace the identity of a newer selection", () => {
  const first = createIssuePreparationIdentity({
    draftId: "draft-1", draftVersion: 4, alternatives: [alternative], criteria: [solarId], step: 2,
  });
  const updated = createIssuePreparationIdentity({
    draftId: "draft-1", draftVersion: 5, alternatives: [alternative], criteria: [solarId, "geometry-area-ha"], step: 2,
  });
  assert.notEqual(updated, first, "a revised preview replaces the selection identity");
  assert.equal(isCurrentIssuePreparationIdentity(updated, first), false,
    "an older async preview response cannot publish over the updated selection");
  assert.equal(isCurrentIssuePreparationIdentity(updated, updated), true,
    "the response for the current identity may publish and enable generation");
});
