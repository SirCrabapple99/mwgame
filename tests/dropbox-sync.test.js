"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeEnv } = require("./fakes/env.js");

const SAVES = "/userdata/saves";
const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const sec = (ms) => Math.floor(ms / 1000);

function writeLocal(env, rel, data) {
  const p = SAVES + "/" + rel;
  env.fs.mkdirTree(p.slice(0, p.lastIndexOf("/")));
  env.fs.writeFile(p, enc(data));
}
const readLocal = (env, rel) => dec(env.fs.readFile(SAVES + "/" + rel));
const exists = (env, rel) => env.fs.analyzePath(SAVES + "/" + rel).exists;
const transfers = (env) => env.dbx.countCalls("files/upload") + env.dbx.countCalls("files/download");

async function signedIn(opts) {
  const env = makeEnv(opts);
  await env.signIn();
  return env;
}

test("pull onto a fresh device downloads everything with matching times", async () => {
  const env = await signedIn();
  const t0 = env.clock.now() - 3600e3;
  await env.dbx.put("/saves/Nerevar/Quicksave.omwsave", "q1", t0);
  await env.dbx.put("/saves/Nerevar/Balmora.omwsave", "b1", t0 + 1000);
  await env.dbx.put("/saves/Fargoth/Seyda Neen.omwsave", "s1", t0 + 2000);
  const r = await env.sync.pull(15000);
  assert.deepEqual(r, { done: true, downloaded: 3 });
  assert.equal(readLocal(env, "Nerevar/Quicksave.omwsave"), "q1");
  assert.equal(readLocal(env, "Fargoth/Seyda Neen.omwsave"), "s1");
  assert.equal(sec(env.fs.stat(SAVES + "/Nerevar/Balmora.omwsave").mtime.getTime()), sec(t0 + 1000));
  assert.equal(env.persisted, 1);
  assert.equal(env.sync.status().state, "idle");
  assert.equal(env.sync.status().lastSync, env.clock.now());
});

test("a save deleted on this device is not downloaded again", async () => {
  const env = await signedIn();
  await env.dbx.put("/saves/N/a.omwsave", "a", env.clock.now() - 5000);
  await env.sync.pull(15000);
  env.fs.unlink(SAVES + "/N/a.omwsave");
  const r = await env.sync.pull(15000);
  assert.equal(r.downloaded, 0);
  assert.equal(exists(env, "N/a.omwsave"), false);
  assert.ok(env.dbx.files.has("/saves/N/a.omwsave"));
});

test("push waits for the debounce, then uploads once with overwrite + client_modified", async () => {
  const env = await signedIn();
  env.clock.advance(123);
  writeLocal(env, "N/new.omwsave", "n1");
  env.sync.notifyFlushed();
  assert.equal(env.dbx.countCalls("files/upload"), 0);
  assert.equal(env.timers.pending(), 1);
  env.timers.fire();
  await env.lastRun;
  const ups = env.dbx.calls.filter((c) => c.endpoint === "files/upload");
  assert.equal(ups.length, 1);
  assert.equal(ups[0].arg.path, "/saves/N/new.omwsave");
  assert.equal(ups[0].arg.mode, "overwrite");
  assert.equal(ups[0].arg.client_modified, new Date(sec(env.clock.now()) * 1000).toISOString().replace(".000Z", "Z"));
  assert.equal(dec(env.dbx.files.get("/saves/N/new.omwsave").bytes), "n1");
});

test("quicksave burst: 20 saves inside the window -> exactly one upload of the last", async () => {
  const env = await signedIn();
  for (let i = 1; i <= 20; i++) {
    env.clock.advance(500);
    writeLocal(env, "Nerevar/Quicksave.omwsave", "quick" + i);
    env.sync.notifyFlushed();
  }
  assert.equal(env.timers.pending(), 1);
  env.timers.fire();
  await env.lastRun;
  assert.equal(env.dbx.countCalls("files/upload"), 1);
  assert.equal(dec(env.dbx.files.get("/saves/Nerevar/Quicksave.omwsave").bytes), "quick20");
});

test("uploads are sequential", async () => {
  const env = await signedIn();
  env.dbx.delayUploads(5);
  writeLocal(env, "N/1.omwsave", "1");
  writeLocal(env, "N/2.omwsave", "2");
  writeLocal(env, "M/3.omwsave", "3");
  await env.sync.syncNow();
  assert.equal(env.dbx.countCalls("files/upload"), 3);
  assert.equal(env.dbx.maxUploadsInFlight, 1);
});

test("conflict: both changed -> remote newer downloads, local newer uploads", async () => {
  const env = await signedIn();
  writeLocal(env, "N/q.omwsave", "base");
  await env.sync.syncNow();

  env.clock.advance(10000);
  writeLocal(env, "N/q.omwsave", "local");
  await env.dbx.put("/saves/N/q.omwsave", "remote", env.clock.now() + 5000);
  await env.sync.syncNow();
  assert.equal(readLocal(env, "N/q.omwsave"), "remote");

  env.clock.advance(20000);
  writeLocal(env, "N/q.omwsave", "local2");
  await env.dbx.put("/saves/N/q.omwsave", "remote2", env.clock.now() - 5000);
  await env.sync.syncNow();
  assert.equal(dec(env.dbx.files.get("/saves/N/q.omwsave").bytes), "local2");
});

test("Review Focus 1: a second sync right after a full sync transfers nothing", async () => {
  const env = await signedIn();
  env.clock.advance(777); // sub-second local mtimes
  writeLocal(env, "N/local.omwsave", "l");
  await env.dbx.put("/saves/N/remote.omwsave", "r", env.clock.now() - 60000 + 321);
  await env.sync.syncNow();
  const n = transfers(env);
  assert.equal(n, 2);
  await env.sync.syncNow();
  await env.sync.pull(15000);
  assert.equal(transfers(env), n);
});

test("Review Focus 2: unicode save names upload and pull byte-identically", async () => {
  const env = await signedIn();
  const rel = "Fargoth – Ring ü/Quicksave.omwsave";
  writeLocal(env, rel, "ünïcode bytes");
  await env.sync.syncNow();
  assert.equal(env.dbx.countCalls("files/upload"), 1);
  const env2 = makeEnv({ dbx: env.dbx });
  await env2.signIn();
  const r = await env2.sync.pull(15000);
  assert.equal(r.downloaded, 1);
  assert.equal(readLocal(env2, rel), "ünïcode bytes");
});

test("Review Focus 3: Dropbox unreachable at boot -> pull resolves quickly, never rejects", async () => {
  const env = await signedIn({ realTimers: true });
  env.dbx.failNext(Infinity, { networkError: true });
  const t = Date.now();
  const r = await env.sync.pull(50);
  assert.ok(Date.now() - t < 200, "took " + (Date.now() - t) + "ms");
  assert.equal(r.done, false);
  assert.equal(r.downloaded, 0);
  await env.lastRun.catch(() => {});
  assert.equal(env.sync.status().state, "error");
});

test("a transient 503 is retried and the pull completes", async () => {
  const env = await signedIn();
  await env.dbx.put("/saves/N/a.omwsave", "a", env.clock.now() - 5000);
  env.dbx.failNext(1, { status: 503 });
  const r = await env.sync.pull(15000);
  assert.deepEqual(r, { done: true, downloaded: 1 });
});

test("pull timeout: resolves not-done, finishes in background, then reports arrivals", async () => {
  const env = await signedIn({ realTimers: true });
  await env.dbx.put("/saves/N/a.omwsave", "a", env.clock.now() - 5000);
  await env.dbx.put("/saves/N/b.omwsave", "b", env.clock.now() - 5000);
  env.dbx.delayDownloads(60);
  const r = await env.sync.pull(20);
  assert.deepEqual(r, { done: false, downloaded: 0 });
  assert.equal(env.events.some((e) => e.type === "arrived"), false);
  await env.lastRun;
  assert.deepEqual(env.events.filter((e) => e.type === "arrived"), [{ type: "arrived", count: 2 }]);
  assert.equal(readLocal(env, "N/b.omwsave"), "b");
});

test("local saves newer than Dropbox found at boot are pushed after the debounce", async () => {
  const env = await signedIn();
  writeLocal(env, "N/offline.omwsave", "o");
  await env.sync.pull(15000);
  assert.equal(env.dbx.countCalls("files/upload"), 0);
  env.timers.fire();
  await env.lastRun;
  assert.equal(env.dbx.countCalls("files/upload"), 1);
});

test("signed out: no sync entry point touches the network", async () => {
  const env = makeEnv();
  writeLocal(env, "N/a.omwsave", "a");
  assert.deepEqual(await env.sync.pull(15000), { done: true, downloaded: 0 });
  assert.deepEqual(await env.sync.push(), { uploaded: 0 });
  env.sync.notifyFlushed();
  assert.equal(env.timers.pending(), 0);
  await env.sync.syncNow();
  assert.equal(env.dbx.calls.length, 0);
});

test("files over 150 MB are skipped and logged; others still upload", async () => {
  const env = await signedIn();
  writeLocal(env, "N/huge.omwsave", "x");
  env.fs._setFakeSize(SAVES + "/N/huge.omwsave", 151 * 1024 * 1024);
  writeLocal(env, "N/ok.omwsave", "ok");
  await env.sync.syncNow();
  const ups = env.dbx.calls.filter((c) => c.endpoint === "files/upload").map((c) => c.arg.path);
  assert.deepEqual(ups, ["/saves/N/ok.omwsave"]);
  assert.ok(env.logs.some((l) => /huge\.omwsave/.test(l) && /too big/.test(l)));
});

test("missing saves directory is not an error", async () => {
  const env = await signedIn();
  assert.deepEqual(await env.sync.pull(15000), { done: true, downloaded: 0 });
  assert.deepEqual(await env.sync.push(), { uploaded: 0 });
});

test("syncNow reports how many saves it downloaded and uploaded", async () => {
  const env = await signedIn();
  await env.dbx.put("/saves/N/r.omwsave", "r", env.clock.now() - 60000);
  writeLocal(env, "N/l.omwsave", "l");
  assert.deepEqual(await env.sync.syncNow(), { downloaded: 1, uploaded: 1 });
  assert.deepEqual(await makeEnv().sync.syncNow(), { downloaded: 0, uploaded: 0 });
});

// ---- final-review fixes ------------------------------------------------------------------------

test("Final C1: a save made while its download is in flight is not overwritten", async () => {
  const env = await signedIn();
  await env.dbx.put("/saves/N/Quicksave.omwsave", "remote-old", env.clock.now() - 3600e3);
  env.dbx.beforeDownload = () => {
    env.clock.advance(1000);
    writeLocal(env, "N/Quicksave.omwsave", "player-new");
  };
  const r = await env.sync.pull(Infinity);
  assert.equal(r.downloaded, 0);
  assert.equal(readLocal(env, "N/Quicksave.omwsave"), "player-new");
  env.dbx.beforeDownload = null;
  await env.sync.syncNow();
  assert.equal(dec(env.dbx.files.get("/saves/N/Quicksave.omwsave").bytes), "player-new");
});

test("Final I1: a second tab holding an older copy does not upload over the newer save", async () => {
  const a = await signedIn();
  writeLocal(a, "N/q.omwsave", "t1");
  await a.sync.syncNow();
  // Second tab: same browser profile (localStorage), and it loaded the same IndexedDB saves at boot.
  const b = makeEnv({ dbx: a.dbx, storage: a.storage });
  writeLocal(b, "N/q.omwsave", "t1");
  const t1 = a.fs.stat(SAVES + "/N/q.omwsave").mtime.getTime();
  b.fs.utime(SAVES + "/N/q.omwsave", t1, t1);

  a.clock.advance(60000);
  writeLocal(a, "N/q.omwsave", "t2");
  await a.sync.syncNow();
  const uploadsBefore = a.dbx.countCalls("files/upload");
  b.sync.notifyFlushed();
  assert.equal(b.timers.pending(), 0);
  assert.deepEqual(await b.sync.push(), { uploaded: 0 });
  assert.equal(a.dbx.countCalls("files/upload"), uploadsBefore);
  assert.equal(dec(a.dbx.files.get("/saves/N/q.omwsave").bytes), "t2");
  await b.sync.pull(Infinity);
  assert.equal(readLocal(b, "N/q.omwsave"), "t2");
});

test("Final I2: a flush with no changed saves arms nothing and calls nothing", async () => {
  const env = await signedIn();
  writeLocal(env, "N/a.omwsave", "a");
  await env.sync.syncNow();
  const n = env.dbx.calls.length;
  env.sync.notifyFlushed();
  assert.equal(env.timers.pending(), 0);
  assert.equal(env.dbx.calls.length, n);
  env.clock.advance(5000);
  writeLocal(env, "N/a.omwsave", "a2");
  env.sync.notifyFlushed();
  assert.equal(env.timers.pending(), 1);
});

test("Final I2: a file Dropbox rejects doesn't block others and isn't retried until it changes", async () => {
  const env = await signedIn();
  env.dbx.failUploadPath("/saves/N/a.omwsave", 409);
  writeLocal(env, "N/a.omwsave", "a");
  writeLocal(env, "N/b.omwsave", "b");
  await env.sync.syncNow();
  assert.ok(env.dbx.files.has("/saves/N/b.omwsave"));
  assert.equal(env.dbx.files.has("/saves/N/a.omwsave"), false);
  assert.equal(env.sync.status().state, "error");
  assert.ok(env.logs.some((l) => /a\.omwsave/.test(l)));
  env.sync.notifyFlushed();
  assert.equal(env.timers.pending(), 0);
  env.clock.advance(5000);
  writeLocal(env, "N/a.omwsave", "a2");
  env.sync.notifyFlushed();
  assert.equal(env.timers.pending(), 1);
});

test("Final I3: pushes requested while one is running coalesce into one rerun", async () => {
  const env = await signedIn();
  env.dbx.delayUploads(20);
  writeLocal(env, "N/a.omwsave", "a");
  const lists = env.dbx.countCalls("files/list_folder");
  await Promise.all([env.sync.push(), env.sync.push(), env.sync.push(), env.sync.push(), env.sync.push()]);
  assert.ok(env.dbx.countCalls("files/list_folder") - lists <= 2);
  assert.equal(env.dbx.countCalls("files/upload"), 1);
});

test("Final I3: a request that never answers times out and is retried", async () => {
  const env = await signedIn({ requestTimeoutMs: 30 });
  env.dbx.hangNext(1);
  // Node's AbortSignal.timeout timer is unref'd (browsers have no such thing); keep the loop alive.
  const keepAlive = setInterval(() => {}, 1000);
  const r = await env.sync
    .call("rpc", "files/list_folder", { json: { path: "/saves", recursive: true } })
    .finally(() => clearInterval(keepAlive));
  assert.equal(r.status, 409);
  assert.equal(env.sleeps.length, 1);
});

test("Final I4: a 503 or network error during token refresh is retried with backoff", async () => {
  const env = await signedIn();
  env.clock.advance(14400 * 1000);
  env.dbx.failNext(1, { status: 503 });
  env.dbx.failNext(1, { networkError: true });
  const r = await env.sync.call("rpc", "files/list_folder", { json: { path: "/saves" } });
  assert.equal(r.status, 409);
  assert.deepEqual(env.sleeps, [2000, 4000]);
  assert.equal(env.sync.isSignedIn(), true);
});

test("Final I5: signing out during an upload leaves no manifest and no disconnect toast", async () => {
  const env = await signedIn();
  env.dbx.delayUploads(30);
  writeLocal(env, "N/a.omwsave", "a");
  const p = env.sync.push();
  for (let i = 0; i < 100 && env.dbx.inFlight === 0; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(env.dbx.inFlight, 1);
  await env.sync.signOut();
  await p;
  assert.equal(env.storage.getItem("omw_dbx_manifest"), null);
  assert.equal(env.events.filter((e) => e.type === "disconnected").length, 0);
});

test("Final M4: a save rewritten between scan and read is not uploaded under the old time", async () => {
  const env = await signedIn();
  await env.dbx.put("/saves/M/other.omwsave", "x", env.clock.now() - 60000); // non-empty listing
  writeLocal(env, "N/a.omwsave", "old");
  env.dbx.afterList = () => {
    env.dbx.afterList = null;
    env.clock.advance(3000);
    writeLocal(env, "N/a.omwsave", "new-and-longer");
  };
  await env.sync.push();
  assert.equal(env.dbx.countCalls("files/upload"), 0);
  await env.sync.push();
  const up = env.dbx.calls.filter((c) => c.endpoint === "files/upload");
  assert.equal(up.length, 1);
  assert.equal(dec(up[0].body), "new-and-longer");
  assert.equal(up[0].arg.client_modified, new Date(sec(env.clock.now()) * 1000).toISOString().replace(".000Z", "Z"));
});

test("Final coi-sw: downloads work without the Dropbox-API-Result header", async () => {
  const env = await signedIn();
  env.dbx.omitResultHeader = true;
  const t = env.clock.now() - 7000;
  await env.dbx.put("/saves/N/a.omwsave", "a", t);
  assert.deepEqual(await env.sync.pull(Infinity), { done: true, downloaded: 1 });
  assert.equal(readLocal(env, "N/a.omwsave"), "a");
  assert.equal(sec(env.fs.stat(SAVES + "/N/a.omwsave").mtime.getTime()), sec(t));
  assert.equal(JSON.parse(env.storage.getItem("omw_dbx_manifest"))["N/a.omwsave"].hash, env.dbx.files.get("/saves/N/a.omwsave").hash);
});

// ---- manual upload/download + auto-sync switch ---------------------------------------------------

test("auto-sync defaults on, persists when switched off, and off means flushes arm nothing", async () => {
  const env = await signedIn();
  assert.equal(env.sync.isAuto(), true);
  env.sync.setAuto(false);
  assert.equal(env.storage.getItem("omw_dbx_auto"), "0");
  assert.equal(makeEnv({ storage: env.storage }).sync.isAuto(), false);
  writeLocal(env, "N/a.omwsave", "a");
  env.sync.notifyFlushed();
  assert.equal(env.timers.pending(), 0);
  env.sync.setAuto(true);
  env.sync.notifyFlushed();
  assert.equal(env.timers.pending(), 1);
});

test("previewUpload lists new saves and the Dropbox copies they would replace", async () => {
  const env = await signedIn();
  writeLocal(env, "N/same.omwsave", "s");
  writeLocal(env, "N/changed.omwsave", "c1");
  await env.sync.syncNow();
  env.clock.advance(5000);
  writeLocal(env, "N/changed.omwsave", "c2-local");
  writeLocal(env, "N/new.omwsave", "n");
  assert.deepEqual(await env.sync.previewUpload(), { send: ["N/changed.omwsave", "N/new.omwsave"], replace: ["N/changed.omwsave"] });
});

test("uploadAll overwrites Dropbox even when Dropbox's copy is newer", async () => {
  const env = await signedIn();
  writeLocal(env, "N/q.omwsave", "mine");
  await env.dbx.put("/saves/N/q.omwsave", "theirs-newer", env.clock.now() + 60000);
  const p = await env.sync.previewUpload();
  assert.deepEqual(p.replace, ["N/q.omwsave"]);
  assert.deepEqual(await env.sync.uploadAll(p.send), { done: 1, skipped: 0 });
  assert.equal(dec(env.dbx.files.get("/saves/N/q.omwsave").bytes), "mine");
  assert.equal(transfers(env), 1);
  await env.sync.syncNow();
  assert.equal(transfers(env), 1); // and the two sides now agree
});

test("previewDownload + downloadAll overwrite local saves even when local is newer", async () => {
  const env = await signedIn();
  writeLocal(env, "N/q.omwsave", "mine-newer");
  await env.dbx.put("/saves/N/q.omwsave", "dropbox-old", env.clock.now() - 60000);
  await env.dbx.put("/saves/M/only-remote.omwsave", "r", env.clock.now() - 60000);
  const p = await env.sync.previewDownload();
  assert.deepEqual(p, { send: ["M/only-remote.omwsave", "N/q.omwsave"], replace: ["N/q.omwsave"] });
  assert.deepEqual(await env.sync.downloadAll(p.send), { done: 2, skipped: 0 });
  assert.equal(readLocal(env, "N/q.omwsave"), "dropbox-old");
  assert.equal(readLocal(env, "M/only-remote.omwsave"), "r");
  assert.equal(env.persisted, 1);
  await env.sync.syncNow();
  assert.equal(transfers(env), 2);
});

test("downloadAll skips a save the game wrote after the preview", async () => {
  const env = await signedIn();
  writeLocal(env, "N/q.omwsave", "before");
  await env.dbx.put("/saves/N/q.omwsave", "dropbox", env.clock.now() - 60000);
  const p = await env.sync.previewDownload();
  env.clock.advance(2000);
  writeLocal(env, "N/q.omwsave", "game-saved-meanwhile");
  assert.deepEqual(await env.sync.downloadAll(p.send), { done: 0, skipped: 1 });
  assert.equal(readLocal(env, "N/q.omwsave"), "game-saved-meanwhile");
});

test("nothing to do: previews come back empty when both sides match", async () => {
  const env = await signedIn();
  writeLocal(env, "N/a.omwsave", "a");
  await env.sync.syncNow();
  assert.deepEqual(await env.sync.previewUpload(), { send: [], replace: [] });
  assert.deepEqual(await env.sync.previewDownload(), { send: [], replace: [] });
});
