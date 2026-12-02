import assert from "node:assert/strict";
import {
  booleanPreferenceOrDefault,
  choicePreferenceOrDefault,
  colorPreferenceOrDefault,
  numberPreferenceOrDefault,
  readStoredBooleanPreference,
  readStoredNumberPreference,
} from "../src/lib/display-preferences.ts";
import {
  emptyIssueAlternativeDisplayState,
  issueAlternativeDisplayStorageKey,
  isLatestIssueAlternativeRequest,
  parseIssueAlternativeDisplayState,
  reconcileIssueAlternativeDisplayState,
  serializeIssueAlternativeDisplayState,
  shouldDiscardIssueDisplayState,
  toggleAlternativeVisibility,
} from "../src/lib/issue-alternative-display-state.ts";
import { highResolutionImageryLoadStatus } from "../src/lib/cartographic-layers.ts";
import { EXPLORATION_TERRAIN, initialExplorationHillshadeEnabled, initialExplorationThemeOpacities } from "../src/lib/exploration-terrain.ts";

assert.deepEqual(readStoredNumberPreference(null, 0, 100), { status: "missing" });
assert.equal(numberPreferenceOrDefault(null, 90, 0, 100), 90, "missing opacity uses the configured default");
assert.deepEqual(readStoredNumberPreference("0", 0, 100), { status: "valid", value: 0 });
assert.equal(numberPreferenceOrDefault("0", 90, 0, 100), 0, "explicit zero opacity remains valid");
for (const invalid of ["", "NaN", "Infinity", "-1", "101"]) {
  assert.deepEqual(readStoredNumberPreference(invalid, 0, 100), { status: "invalid" });
  assert.equal(numberPreferenceOrDefault(invalid, 90, 0, 100), 90, `invalid ${JSON.stringify(invalid)} uses the default`);
}
assert.deepEqual(readStoredBooleanPreference(null), { status: "missing" });
assert.equal(booleanPreferenceOrDefault("invalid", true), true, "invalid booleans use a true default");
assert.equal(booleanPreferenceOrDefault("false", true), false, "explicit false remains valid");
assert.equal(choicePreferenceOrDefault("dark", ["light", "dark"], "light"), "dark");
assert.equal(choicePreferenceOrDefault("invalid", ["light", "dark"], "light"), "light");
assert.equal(choicePreferenceOrDefault("light", ["light", "dark"], "dark"), "light", "light theme preference is retained");
assert.equal(colorPreferenceOrDefault("#12aBcF", "#263b45"), "#12aBcF");
assert.equal(colorPreferenceOrDefault("invalid", "#263b45"), "#263b45");

const previousWindow = globalThis.window;
const preferenceStorage = new Map();
globalThis.window = { localStorage: {
  getItem: (key) => preferenceStorage.has(key) ? preferenceStorage.get(key) : null,
} };
try {
  preferenceStorage.set(`${EXPLORATION_TERRAIN.themeOpacityStorageKey}-elevation`, "0");
  preferenceStorage.set(`${EXPLORATION_TERRAIN.themeOpacityStorageKey}-slope`, "invalid");
  preferenceStorage.set(`${EXPLORATION_TERRAIN.themeOpacityStorageKey}-aspect`, "81");
  assert.deepEqual(initialExplorationThemeOpacities(), { elevation: 0, slope: 70, aspect: 70 });
  preferenceStorage.set(EXPLORATION_TERRAIN.hillshadeStorageKey, "invalid");
  assert.equal(initialExplorationHillshadeEnabled(), true, "invalid hillshade flag uses the true default");
  preferenceStorage.set(EXPLORATION_TERRAIN.hillshadeStorageKey, "false");
  assert.equal(initialExplorationHillshadeEnabled(), false, "explicit false hillshade preference is retained");
} finally {
  if (previousWindow === undefined) delete globalThis.window;
  else globalThis.window = previousWindow;
}

let state = reconcileIssueAlternativeDisplayState("issue-a", ["alt-a", "alt-b"], emptyIssueAlternativeDisplayState());
state = {
  ...state,
  visibleIds: toggleAlternativeVisibility(state.visibleIds, "alt-a"),
  selectedId: "alt-b",
};
assert.equal(state.visibleIds.has("alt-a"), false, "an explicit visibility change can hide an alternative");

const onFocus = reconcileIssueAlternativeDisplayState("issue-a", ["alt-a", "alt-b"], state);
assert.equal(onFocus.visibleIds.has("alt-a"), false, "focus revalidation preserves visibility for still-authorized alternatives");
assert.equal(onFocus.selectedId, "alt-b", "focus revalidation keeps the selected alternative when authorized");
const returnedFromDss = parseIssueAlternativeDisplayState(serializeIssueAlternativeDisplayState(onFocus), "issue-a");
assert.ok(returnedFromDss, "same-tab return restores issue display preferences");
assert.deepEqual([...returnedFromDss.visibleIds], [...onFocus.visibleIds]);
assert.equal(returnedFromDss.selectedId, "alt-b");
assert.equal(issueAlternativeDisplayStorageKey("issue-a"), "cv-gis-dss-issue-display:issue-a");
assert.equal(parseIssueAlternativeDisplayState(serializeIssueAlternativeDisplayState(onFocus), "issue-b"), null,
  "display preferences are namespaced to the authorized issue");
assert.equal(parseIssueAlternativeDisplayState("invalid", "issue-a"), null);

const changedAlternatives = reconcileIssueAlternativeDisplayState("issue-a", ["alt-b", "alt-c"], onFocus);
assert.equal(changedAlternatives.visibleIds.has("alt-a"), false, "removed alternatives are removed from saved visibility");
assert.equal(changedAlternatives.visibleIds.has("alt-c"), true, "newly authorized alternatives start visible");
assert.deepEqual([...changedAlternatives.authorizedIds], ["alt-b", "alt-c"]);

const changedIssue = reconcileIssueAlternativeDisplayState("issue-b", ["alt-d"], changedAlternatives);
assert.equal(changedIssue.visibleIds.has("alt-d"), true, "changing issue resets visibility to its authorized alternatives");
assert.equal(changedIssue.selectedId, "alt-d");

const toggledTwice = toggleAlternativeVisibility(toggleAlternativeVisibility(changedIssue.visibleIds, "alt-d"), "alt-d");
assert.equal(toggledTwice.has("alt-d"), true, "rapid visibility toggles apply to the latest state");
assert.deepEqual([...emptyIssueAlternativeDisplayState().authorizedIds], [], "revoked issue state can be cleared completely");
assert.equal(isLatestIssueAlternativeRequest(3, 3, false), true);
assert.equal(isLatestIssueAlternativeRequest(2, 3, false), false, "late response from a previous issue is ignored");
assert.equal(isLatestIssueAlternativeRequest(3, 3, true), false, "cancelled requests are ignored");
for (const status of [401, 403, 404, 410]) assert.equal(shouldDiscardIssueDisplayState(status), true);
assert.equal(shouldDiscardIssueDisplayState(503), false, "temporary service outages do not erase authorized preferences");

assert.equal(highResolutionImageryLoadStatus(false, true), "error", "failed imagery request without a previous tile shows an error");
assert.equal(highResolutionImageryLoadStatus(true, true), "partial", "a failed refresh keeps previously loaded imagery usable");
assert.equal(highResolutionImageryLoadStatus(true, false), "available");

console.log("Display preference and alternative visibility regressions passed.");
