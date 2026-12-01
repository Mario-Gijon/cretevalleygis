import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { establishSession, SessionCheckError } from "../src/auth/session.ts";
import { clearLoginRedirect, readGisLocation, reserveLoginRedirect } from "../src/auth/location.ts";
import { invalidateProtectedRequests, protectedFetch, watchUnauthorized } from "../src/auth/protectedFetch.ts";

const fetchOriginal = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchOriginal;
  delete globalThis.sessionStorage;
  invalidateProtectedRequests();
});

test("renews an expired cookie once and rechecks both services", async () => {
  const calls = [];
  const fixtures = [
    new Response(null, { status: 401 }),
    new Response(),
    Response.json({ data: { user: { email: "fixture@example.test", role: "user" }, userId: "A" } }),
    Response.json({ user_id: "A", role: "user" }),
  ];
  globalThis.fetch = async (path) => {
    calls.push(path);
    return fixtures.shift();
  };
  const user = await establishSession(new AbortController().signal);
  assert.equal(user.user_id, "A");
  assert.deepEqual(calls, ["/dss-auth/gis/me", "/dss-auth/refresh", "/dss-auth/gis/me", "/api/auth/me"]);
});

test("a GIS-side 401 after DSS accepts the cookie is an error, not another login redirect", async () => {
  const calls = [];
  const fixtures = [
    Response.json({ data: { user: { email: "fixture@example.test", role: "user" }, userId: "A" } }),
    new Response(null, { status: 401 }),
  ];
  globalThis.fetch = async (path) => {
    calls.push(path);
    return fixtures.shift();
  };
  await assert.rejects(establishSession(new AbortController().signal), { status: 502 });
  assert.deepEqual(calls, ["/dss-auth/gis/me", "/api/auth/me"]);
});

test("denial and transport errors do not trigger credential renewal", async () => {
  for (const status of [403, 404, 503]) {
    const calls = [];
    globalThis.fetch = async (path) => {
      calls.push(path);
      return new Response(null, { status });
    };
    await assert.rejects(establishSession(new AbortController().signal), { status });
    assert.deepEqual(calls, ["/dss-auth/gis/me"]);
  }
  globalThis.fetch = async () => { throw new TypeError("Network unavailable"); };
  await assert.rejects(establishSession(new AbortController().signal), TypeError);
});

test("an invalid refresh stays a 401 and never retries indefinitely", async () => {
  const calls = [];
  globalThis.fetch = async (path) => {
    calls.push(path);
    return new Response(null, { status: 401 });
  };
  await assert.rejects(establishSession(new AbortController().signal), SessionCheckError);
  assert.deepEqual(calls, ["/dss-auth/gis/me", "/dss-auth/refresh"]);
});

test("a profile and GIS identity from different accounts cannot open a workspace", async () => {
  const fixtures = [
    Response.json({ data: { user: { email: "fixture@example.test", role: "user" }, userId: "A" } }),
    Response.json({ user_id: "B", role: "user" }),
  ];
  globalThis.fetch = async () => fixtures.shift();
  await assert.rejects(establishSession(new AbortController().signal), /Invalid shared profile/);
});

test("a DSS role and GIS authorization mismatch cannot open a workspace", async () => {
  const fixtures = [
    Response.json({ data: { user: { email: "fixture@example.test", role: "user" }, userId: "A" } }),
    Response.json({ user_id: "A", role: "admin" }),
  ];
  globalThis.fetch = async () => fixtures.shift();
  await assert.rejects(establishSession(new AbortController().signal), /Invalid shared profile/);
});

test("a private request signals expiration and in-flight work is cancelled on session loss", async () => {
  let expired = 0;
  let signal;
  const unsubscribe = watchUnauthorized(() => { expired += 1; });
  try {
    globalThis.fetch = async (_path, init) => {
      signal = init.signal;
      return new Response(null, { status: 401 });
    };
    await protectedFetch("/api/projects");
    assert.equal(expired, 1);
    invalidateProtectedRequests();
    assert.equal(signal.aborted, true);
  } finally {
    unsubscribe();
  }
});

test("one automatic login attempt per tab until authentication succeeds", () => {
  const store = new Map();
  globalThis.sessionStorage = {
    getItem: (key) => store.get(key),
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  };
  assert.equal(reserveLoginRedirect(), true);
  assert.equal(reserveLoginRedirect(), false);
  clearLoginRedirect();
  assert.equal(reserveLoginRedirect(), true);
});

test("builds only known origins and contexts from GIS navigation", () => {
  const base = "https://gis.example.test/";
  const draft = base + "?dss_state=" + "a".repeat(43);
  const savedDraft = base + "?dss_draft_id=8a2e8b8b-32c9-4acd-8307-9c70a05df93b";
  const issue = base + "?dss_issue_id=" + "b".repeat(24) + "&dss_return_view=finished";
  for (const context of [base, draft, savedDraft, issue]) {
    assert.equal(readGisLocation(new URL(context)).target.href, context);
  }
  assert.equal(readGisLocation(new URL(issue + "&next=evil")).invalid, true);
  assert.equal(readGisLocation(new URL(draft + "&dss_state=other")).invalid, true);
  assert.equal(readGisLocation(new URL(savedDraft.replace("dss_draft_id", "dss%5Fdraft%5Fid"))).invalid, true);
  assert.equal(readGisLocation(new URL(savedDraft.replace("8a2e", "%38a2e"))).invalid, true);
  assert.equal(readGisLocation(new URL(base + "login")).invalid, true);
});
