"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeEnv } = require("./fakes/env.js");

test("empty app key -> unconfigured, signed out", () => {
  const env = makeEnv({ appKey: "" });
  assert.equal(env.sync.status().state, "unconfigured");
  assert.equal(env.sync.isConfigured(), false);
  assert.equal(env.sync.isSignedIn(), false);
});

test("fresh install -> signed-out", () => {
  const env = makeEnv();
  assert.equal(env.sync.status().state, "signed-out");
  assert.equal(env.sync.isSignedIn(), false);
});

test("connect: challenge matches stored verifier; token exchange has no secret", async () => {
  const env = makeEnv();
  const url = new URL(await env.sync.beginConnect());
  const verifier = env.session.getItem("omw_dbx_pkce");
  assert.ok(verifier && verifier.length === 43);
  const { pkcePair } = require("../dbx-core.js");
  const bytes = Uint8Array.from(Buffer.from(verifier.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
  assert.equal(url.searchParams.get("code_challenge"), (await pkcePair(bytes)).challenge);

  env.dbx.expectChallenge(url.searchParams.get("code_challenge"));
  await env.sync.finishConnect("  TESTCODE \n");
  const auth = JSON.parse(env.storage.getItem("omw_dbx_auth"));
  assert.ok(auth.refresh);
  assert.ok(auth.access);
  assert.equal(auth.expiresAt, env.clock.now() + 14400 * 1000);
  assert.equal(env.sync.isSignedIn(), true);
  assert.equal(env.sync.status().state, "idle");
  const req = env.dbx.tokenRequests[0];
  assert.equal(req.grant_type, "authorization_code");
  assert.equal(req.client_id, "7zp5vzuq541dybr");
  assert.equal(req.code_verifier, verifier);
  assert.equal("client_secret" in req, false);
});

test("connect with a wrong code rejects and stays signed out", async () => {
  const env = makeEnv();
  await env.sync.beginConnect();
  await assert.rejects(env.sync.finishConnect("WRONG"));
  assert.equal(env.sync.isSignedIn(), false);
  assert.equal(env.storage.getItem("omw_dbx_auth"), null);
});

test("call refreshes when the access token is within 5 min of expiry", async () => {
  const env = makeEnv();
  await env.signIn();
  env.clock.advance(14400 * 1000 - 299999);
  const r = await env.sync.call("rpc", "files/list_folder", { json: { path: "/saves", recursive: true } });
  assert.equal(r.status, 409); // empty folder -> not_found, passed through to the caller
  const last2 = env.dbx.calls.slice(-2).map((c) => c.endpoint);
  assert.deepEqual(last2, ["oauth2/token", "files/list_folder"]);
  assert.equal(env.dbx.tokenRequests.at(-1).grant_type, "refresh_token");
  assert.equal("client_secret" in env.dbx.tokenRequests.at(-1), false);
});

test("401 -> one refresh, one retry, success", async () => {
  const env = makeEnv();
  await env.signIn();
  env.dbx.expireAccess();
  await env.dbx.put("/saves/a/b.omwsave", "x", env.clock.now());
  const r = await env.sync.call("rpc", "files/list_folder", { json: { path: "/saves", recursive: true } });
  assert.equal(r.status, 200);
  assert.deepEqual(env.dbx.calls.slice(-3).map((c) => c.endpoint), ["files/list_folder", "oauth2/token", "files/list_folder"]);
});

test("429 with Retry-After header -> sleeps that long, then succeeds", async () => {
  const env = makeEnv();
  await env.signIn();
  env.dbx.failNext(1, { status: 429, retryAfter: 7 });
  const r = await env.sync.call("rpc", "files/list_folder", { json: { path: "/saves", recursive: true } });
  assert.equal(r.status, 409);
  assert.deepEqual(env.sleeps, [7000]);
});

test("429 with retry_after in the body -> sleeps that long", async () => {
  const env = makeEnv();
  await env.signIn();
  env.dbx.failNext(1, { status: 429, retryAfterBody: 3 });
  await env.sync.call("rpc", "files/list_folder", { json: { path: "/saves", recursive: true } });
  assert.deepEqual(env.sleeps, [3000]);
});

test("503 / network error -> jittered exponential backoff, then gives up after 6 attempts", async () => {
  const env = makeEnv();
  await env.signIn();
  env.dbx.failNext(2, { status: 503 });
  await env.sync.call("rpc", "files/list_folder", { json: { path: "/saves", recursive: true } });
  assert.deepEqual(env.sleeps, [2000, 4000]);
  env.sleeps.length = 0;
  env.dbx.failNext(Infinity, { networkError: true });
  await assert.rejects(env.sync.call("rpc", "files/list_folder", { json: { path: "/saves" } }));
  assert.equal(env.sleeps.length, 5);
  assert.equal(env.sync.isSignedIn(), true);
});

test("Review Focus 4: revoked refresh token -> Disconnected, signed out, no more fetches", async () => {
  const env = makeEnv();
  await env.signIn();
  env.dbx.revokeRefresh();
  env.dbx.expireAccess();
  await assert.rejects(
    env.sync.call("rpc", "files/list_folder", { json: { path: "/saves" } }),
    (e) => e.name === "Disconnected",
  );
  assert.deepEqual(env.events.filter((e) => e.type === "disconnected").length, 1);
  assert.equal(env.storage.getItem("omw_dbx_auth"), null);
  assert.equal(env.sync.status().state, "signed-out");
  const n = env.dbx.calls.length;
  await assert.rejects(env.sync.call("rpc", "files/list_folder", { json: { path: "/saves" } }));
  assert.equal(env.dbx.calls.length, n);
});

test("signOut revokes and clears auth + manifest", async () => {
  const env = makeEnv();
  await env.signIn();
  env.storage.setItem("omw_dbx_manifest", "{}");
  await env.sync.signOut();
  assert.equal(env.dbx.countCalls("auth/token/revoke"), 1);
  assert.equal(env.storage.getItem("omw_dbx_auth"), null);
  assert.equal(env.storage.getItem("omw_dbx_manifest"), null);
  assert.equal(env.sync.status().state, "signed-out");
});
