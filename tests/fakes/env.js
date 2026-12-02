// Builds a createDropboxSync instance wired to in-memory fakes. Not a test file (no .test.js).
"use strict";
const { createDropboxSync } = require("../../dropbox-sync.js");
const { createFakeFS } = require("./fake-fs.js");
const { createFakeDropbox } = require("./fake-dropbox.js");

function memStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _map: m,
  };
}

function makeEnv(opts = {}) {
  const clock = { t: Date.UTC(2026, 11, 2, 12, 0, 0) };
  clock.now = () => clock.t;
  clock.advance = (ms) => (clock.t += ms);

  const pending = new Map();
  let tid = 0;
  const timers = {
    setTimeout: (fn, ms) => (pending.set(++tid, { fn, ms }), tid),
    clearTimeout: (id) => pending.delete(id),
    pending: () => pending.size,
    // fire every timer whose delay is >= minMs (default: all)
    fire: (minMs = 0) => {
      for (const [id, t] of Array.from(pending)) if (t.ms >= minMs) (pending.delete(id), t.fn());
    },
  };

  const dbx = opts.dbx || createFakeDropbox();
  const fs = opts.fs || createFakeFS({ now: clock.now });
  const storage = opts.storage || memStorage();
  const session = memStorage();
  const events = [];
  const sleeps = [];
  const logs = [];
  let persisted = 0;
  let locked = Promise.resolve();
  const env = { lastRun: Promise.resolve() };

  const sync = createDropboxSync({
    appKey: opts.appKey === undefined ? "7zp5vzuq541dybr" : opts.appKey,
    fs,
    fetch: dbx.fetch,
    storage,
    session,
    lock: (name, fn) => {
      const run = locked.then(fn, fn);
      locked = run.catch(() => {});
      env.lastRun = run;
      return run;
    },
    now: clock.now,
    setTimeout: opts.realTimers ? setTimeout : timers.setTimeout,
    clearTimeout: opts.realTimers ? clearTimeout : timers.clearTimeout,
    sleep: (ms) => (sleeps.push(ms), Promise.resolve()),
    random: () => 1,
    randomBytes: (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255),
    persist: () => persisted++,
    log: (s) => logs.push(s),
    onEvent: (e) => events.push(e),
    requestTimeoutMs: opts.requestTimeoutMs,
  });

  async function signIn() {
    const url = new URL(await sync.beginConnect());
    dbx.expectChallenge(url.searchParams.get("code_challenge"));
    await sync.finishConnect("TESTCODE");
  }

  Object.assign(env, { sync, dbx, fs, storage, session, events, sleeps, logs, clock, timers, signIn });
  Object.defineProperty(env, "persisted", { get: () => persisted });
  return env;
}

module.exports = { makeEnv, memStorage };
