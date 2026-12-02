"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const C = require("../dbx-core.js");

const b64u = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

test("pkcePair: 43-char base64url verifier, S256 challenge", async () => {
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => i);
  const { verifier, challenge } = await C.pkcePair(bytes);
  assert.equal(verifier.length, 43);
  assert.match(verifier, /^[A-Za-z0-9_-]+$/);
  assert.equal(verifier, b64u(bytes));
  assert.equal(challenge, b64u(createHash("sha256").update(verifier, "ascii").digest()));
});

test("authorizeUrl: PKCE offline params, no redirect_uri", () => {
  const u = new URL(C.authorizeUrl("7zp5vzuq541dybr", "C"));
  assert.equal(u.origin + u.pathname, "https://www.dropbox.com/oauth2/authorize");
  assert.equal(u.searchParams.get("client_id"), "7zp5vzuq541dybr");
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("code_challenge"), "C");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("token_access_type"), "offline");
  assert.equal(u.searchParams.has("redirect_uri"), false);
});

test("apiArg: ASCII-only and roundtrips unicode", () => {
  const p = "/saves/Fargoth – Ring ü.omwsave";
  const s = C.apiArg({ path: p });
  assert.match(s, /^[\x20-\x7e]*$/);
  assert.equal(JSON.parse(s).path, p);
});

test("retryDelayMs: Retry-After wins, else jittered exponential capped at 5 min", () => {
  assert.equal(C.retryDelayMs(0, 7, 0.3), 7000);
  assert.equal(C.retryDelayMs(0, null, 1), 2000);
  assert.equal(C.retryDelayMs(3, null, 1), 16000);
  assert.equal(C.retryDelayMs(20, null, 1), 300000);
  assert.equal(C.retryDelayMs(3, null, 0), 8000);
});

test("shortcutMatch: right ctrl + right shift + L only", () => {
  assert.equal(C.shortcutMatch(new Set(["ControlRight", "ShiftRight"]), "KeyL"), true);
  assert.equal(C.shortcutMatch(new Set(["ControlLeft", "ShiftRight"]), "KeyL"), false);
  assert.equal(C.shortcutMatch(new Set(["ControlRight"]), "KeyL"), false);
  assert.equal(C.shortcutMatch(new Set(["ControlRight", "ShiftRight"]), "KeyK"), false);
});

test("isoSec / toSec: floor to whole seconds", () => {
  assert.equal(C.isoSec(Date.UTC(2026, 11, 2, 3, 4, 5, 999)), "2026-12-02T03:04:05Z");
  assert.equal(C.toSec(5999), 5);
});

// ---- planSync ------------------------------------------------------------------------------
const T = Date.UTC(2026, 0, 1);
const L = (mtime, size = 10) => ({ mtime, size });
const R = (clientModified, hash = "h1", size = 10) => ({ clientModified, size, hash });
const M = (mtime, hash = "h1", size = 10) => ({ mtime, size, hash });
const plan = (l, r, m) => C.planSync(l, r, m);
const P = (upload = [], download = [], adopt = {}) => ({ upload, download, adopt });

test("plan: local only, not in manifest -> upload", () => {
  assert.deepEqual(plan({ a: L(T) }, {}, {}), P(["a"]));
});
test("plan: local only, in manifest (removed remotely) -> upload", () => {
  assert.deepEqual(plan({ a: L(T) }, {}, { a: M(T) }), P(["a"]));
});
test("plan: remote only, not in manifest -> download", () => {
  assert.deepEqual(plan({}, { a: R(T) }, {}), P([], ["a"]));
});
test("plan: remote only, in manifest (deleted on this device) -> nothing", () => {
  assert.deepEqual(plan({}, { a: R(T) }, { a: M(T) }), P());
});
test("plan: both, no manifest, local newer -> upload; remote newer -> download", () => {
  assert.deepEqual(plan({ a: L(T + 5000) }, { a: R(T) }, {}), P(["a"]));
  assert.deepEqual(plan({ a: L(T) }, { a: R(T + 5000) }, {}), P([], ["a"]));
});
test("plan: both, no manifest, same second and size -> adopt", () => {
  assert.deepEqual(plan({ a: L(T) }, { a: R(T, "hx") }, {}), P([], [], { a: M(T, "hx") }));
});
test("plan: both unchanged -> nothing", () => {
  assert.deepEqual(plan({ a: L(T) }, { a: R(T) }, { a: M(T) }), P());
});
test("plan: only local changed -> upload", () => {
  assert.deepEqual(plan({ a: L(T + 9000, 11) }, { a: R(T) }, { a: M(T) }), P(["a"]));
});
test("plan: only remote changed -> download", () => {
  assert.deepEqual(plan({ a: L(T) }, { a: R(T + 9000, "h2") }, { a: M(T) }), P([], ["a"]));
});
test("plan: both changed -> newer wins; tie -> nothing", () => {
  assert.deepEqual(plan({ a: L(T + 9000) }, { a: R(T + 4000, "h2") }, { a: M(T) }), P(["a"]));
  assert.deepEqual(plan({ a: L(T + 4000) }, { a: R(T + 9000, "h2") }, { a: M(T) }), P([], ["a"]));
  assert.deepEqual(plan({ a: L(T + 4000) }, { a: R(T + 4000, "h2") }, { a: M(T) }), P());
});

test("Review Focus 1: ms vs s precision adopts, then plans nothing", () => {
  const local = { a: L(T + 5999) };
  const remote = { a: R(T + 5000, "hz") };
  const first = plan(local, remote, {});
  assert.deepEqual(first.upload, []);
  assert.deepEqual(first.download, []);
  assert.deepEqual(Object.keys(first.adopt), ["a"]);
  assert.deepEqual(plan(local, remote, first.adopt), P());
});

test("Final I1: local older than the synced version is stale -> download, never upload", () => {
  assert.deepEqual(plan({ a: L(T) }, { a: R(T + 9000, "h2") }, { a: M(T + 9000, "h2") }), P([], ["a"]));
});
