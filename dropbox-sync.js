// Dropbox save sync for OpenMW-web. Each player links their own Dropbox (App folder); saves sync
// automatically: pulled at boot, pushed a few seconds after the engine writes them.
// All side effects are injected (deps) so this runs under Node tests against fakes.
(function (root) {
  "use strict";

  var DROPBOX_APP_KEY = "7zp5vzuq541dybr"; // public by design; PKCE needs no secret
  var TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
  var RPC = "https://api.dropboxapi.com/2/";
  var CONTENT = "https://content.dropboxapi.com/2/";
  var REFRESH_MARGIN_MS = 300000;
  var MAX_ATTEMPTS = 6;
  var DEBOUNCE_MS = 10000;
  var MAX_UPLOAD = 150 * 1024 * 1024;
  // OpenMW keeps saves in <user-data>/saves; the bundled openmw.cfg sets user-data=/userdata.
  var SAVES_DIR = "/userdata/saves";
  var REMOTE_ROOT = "/saves";
  var LOCK = "omw-dbx-sync";
  var RPC_TIMEOUT_MS = 60000;
  var CONTENT_TIMEOUT_MS = 300000;
  var K_AUTH = "omw_dbx_auth",
    K_MANIFEST = "omw_dbx_manifest",
    K_PKCE = "omw_dbx_pkce",
    K_AUTO = "omw_dbx_auto";

  var Core =
    typeof module !== "undefined" && module.exports ? require("./dbx-core.js") : root.DbxCore;

  function Disconnected(msg) {
    var e = new Error(msg || "Dropbox disconnected");
    e.name = "Disconnected";
    return e;
  }

  function createDropboxSync(deps) {
    var state = "idle",
      detail = "",
      lastSync = null;

    function log(s) {
      try {
        deps.log("[dropbox] " + s);
      } catch (e) {}
    }
    function emit(evt) {
      try {
        deps.onEvent(evt);
      } catch (e) {}
    }
    function setState(s, d) {
      state = s;
      detail = d || "";
      emit({ type: "status" });
    }
    function readJson(store, key, fallback) {
      try {
        var v = store.getItem(key);
        return v ? JSON.parse(v) : fallback;
      } catch (e) {
        return fallback;
      }
    }
    function writeJson(store, key, val) {
      try {
        if (val == null) store.removeItem(key);
        else store.setItem(key, JSON.stringify(val));
      } catch (e) {
        log("storage write failed: " + e);
      }
    }
    function getAuth() {
      return readJson(deps.storage, K_AUTH, null);
    }

    function isConfigured() {
      return !!deps.appKey;
    }
    function isSignedIn() {
      var a = isConfigured() && getAuth();
      return !!(a && a.refresh);
    }
    function status() {
      var s = !isConfigured() ? "unconfigured" : !isSignedIn() ? "signed-out" : state;
      return { state: s, detail: s === state ? detail : "", lastSync: lastSync };
    }

    // Every request gets a deadline: a request that never answers must not hold the sync lock.
    function timeoutSignal(ms) {
      if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) return AbortSignal.timeout(ms);
      var c = new AbortController();
      setTimeout(function () {
        c.abort();
      }, ms);
      return c.signal;
    }
    function timeoutFor(kind) {
      return deps.requestTimeoutMs || (kind === "content" ? CONTENT_TIMEOUT_MS : RPC_TIMEOUT_MS);
    }

    async function tokenRequest(fields) {
      fields.client_id = deps.appKey;
      return deps.fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
        signal: timeoutSignal(timeoutFor("rpc")),
      });
    }

    async function beginConnect() {
      var p = await Core.pkcePair(deps.randomBytes(32));
      try {
        deps.session.setItem(K_PKCE, p.verifier);
      } catch (e) {}
      return Core.authorizeUrl(deps.appKey, p.challenge);
    }

    async function finishConnect(code) {
      var verifier = null;
      try {
        verifier = deps.session.getItem(K_PKCE);
      } catch (e) {}
      if (!verifier) throw new Error("Start by pressing Connect Dropbox.");
      var r = await tokenRequest({
        grant_type: "authorization_code",
        code: String(code || "").trim(),
        code_verifier: verifier,
      });
      var body = await r.json().catch(function () { return {}; });
      if (!r.ok || !body.refresh_token) throw new Error(body.error_description || body.error || "HTTP " + r.status);
      writeJson(deps.storage, K_AUTH, {
        access: body.access_token,
        refresh: body.refresh_token,
        expiresAt: deps.now() + body.expires_in * 1000,
      });
      try {
        deps.session.removeItem(K_PKCE);
      } catch (e) {}
      log("connected");
      setState("idle");
    }

    // Dropbox rejected our login. A player who signed out themselves gets no "disconnected" toast.
    function disconnect(why) {
      if (!isSignedIn()) return Disconnected(why);
      writeJson(deps.storage, K_AUTH, null);
      log("disconnected: " + why);
      setState("idle");
      emit({ type: "disconnected" });
      return Disconnected(why);
    }

    async function backoff(label, attempt, r) {
      var wait = r ? await retryAfterOf(r) : null;
      var ms = Core.retryDelayMs(attempt, wait, deps.random());
      log(label + ": " + (r ? "HTTP " + r.status : "offline") + ", retrying in " + ms + " ms");
      setState("backoff", Math.round(ms / 1000) + "");
      await deps.sleep(ms);
    }

    // Token refresh with the same backoff as API calls; only an explicit rejection signs out.
    async function refresh() {
      for (var attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        var a = getAuth();
        if (!a) throw Disconnected("signed out");
        var r = null;
        try {
          r = await tokenRequest({ grant_type: "refresh_token", refresh_token: a.refresh });
        } catch (e) {
          log("token refresh: network error " + e);
        }
        if (r && (r.status === 400 || r.status === 401)) {
          var body = await r.json().catch(function () { return {}; });
          throw disconnect(body.error || "refresh rejected");
        }
        if (r && r.ok) {
          var b = await r.json();
          if (!isSignedIn()) throw Disconnected("signed out");
          a.access = b.access_token;
          a.expiresAt = deps.now() + b.expires_in * 1000;
          writeJson(deps.storage, K_AUTH, a);
          return a;
        }
        if (attempt === MAX_ATTEMPTS - 1) break;
        await backoff("token refresh", attempt, r);
      }
      throw new Error("token refresh: gave up after " + MAX_ATTEMPTS + " attempts");
    }

    async function retryAfterOf(r) {
      var h = r.headers.get("Retry-After");
      if (h != null && h !== "" && isFinite(+h)) return +h;
      try {
        var b = await r.clone().json();
        if (b && b.error && b.error.retry_after != null) return +b.error.retry_after;
      } catch (e) {}
      return null;
    }

    // One Dropbox API request with token refresh, a single 401 retry and 429/5xx/network backoff.
    // Returns the Response for anything else (including 409 API errors) so callers decide.
    async function call(kind, path, opts) {
      opts = opts || {};
      if (!isSignedIn()) throw Disconnected("signed out");
      var a = getAuth();
      if (a.expiresAt - deps.now() < REFRESH_MARGIN_MS) a = await refresh();
      var refreshed = false;
      for (var attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        var headers = { Authorization: "Bearer " + a.access };
        var init = { method: "POST", headers: headers, signal: timeoutSignal(timeoutFor(kind)) };
        if (kind === "content") {
          headers["Dropbox-API-Arg"] = Core.apiArg(opts.arg || {});
          if (opts.body !== undefined) {
            headers["Content-Type"] = "application/octet-stream";
            init.body = opts.body;
          }
        } else if (opts.json !== undefined) {
          headers["Content-Type"] = "application/json";
          init.body = JSON.stringify(opts.json);
        }
        var r = null;
        try {
          r = await deps.fetch((kind === "content" ? CONTENT : RPC) + path, init);
        } catch (e) {
          log(path + ": network error " + e);
        }
        if (r && r.status === 401) {
          if (refreshed) throw disconnect("401 after refresh");
          refreshed = true;
          a = await refresh();
          attempt--;
          continue;
        }
        if (r && r.status !== 429 && r.status < 500) {
          if (state === "backoff") setState("syncing");
          return r;
        }
        if (attempt === MAX_ATTEMPTS - 1) break;
        await backoff(path, attempt, r);
      }
      throw new Error(path + ": gave up after " + MAX_ATTEMPTS + " attempts");
    }

    // ---- sync engine -------------------------------------------------------------------------
    // Read on every use: the browser derives it from the engine's openmw.cfg, which can appear late.
    function dir() {
      return deps.savesDir || SAVES_DIR;
    }
    var debounceTimer = null;
    var gen = 0; // bumped by signOut: runs still in flight must not write the old manifest back
    var rejected = {}; // rel -> {mtime, size} Dropbox refused; not retried until the file changes
    var pushing = null,
      pushAgain = false;

    function getManifest() {
      return readJson(deps.storage, K_MANIFEST, {});
    }
    function manifestWriter(g) {
      return function (m) {
        if (g === gen && isSignedIn()) writeJson(deps.storage, K_MANIFEST, m);
      };
    }

    function statLocal(rel) {
      try {
        var st = deps.fs.stat(dir() + "/" + rel);
        return { mtime: st.mtime.getTime(), size: st.size };
      } catch (e) {
        return null;
      }
    }
    function same(a, b) {
      return a ? !!b && a.mtime === b.mtime && a.size === b.size : !b;
    }

    function walkLocal() {
      var fs = deps.fs,
        out = {};
      var savesDir = dir();
      if (!fs || !fs.analyzePath(savesDir).exists) return out;
      (function walk(dir, rel) {
        fs.readdir(dir).forEach(function (name) {
          if (name === "." || name === "..") return;
          var p = dir + "/" + name,
            st = fs.stat(p),
            r = rel ? rel + "/" + name : name;
          if (fs.isDir(st.mode)) walk(p, r);
          else out[r] = { mtime: st.mtime.getTime(), size: st.size };
        });
      })(savesDir, "");
      return out;
    }

    async function listRemote() {
      var out = {},
        r = await call("rpc", "files/list_folder", { json: { path: REMOTE_ROOT, recursive: true } });
      if (r.status === 409) return out; // nothing uploaded yet
      for (;;) {
        if (!r.ok) throw new Error("list_folder HTTP " + r.status);
        var b = await r.json();
        b.entries.forEach(function (e) {
          if (e[".tag"] !== "file") return;
          out[e.path_display.slice(REMOTE_ROOT.length + 1)] = {
            clientModified: Date.parse(e.client_modified),
            size: e.size,
            hash: e.content_hash,
          };
        });
        if (!b.has_more) return out;
        r = await call("rpc", "files/list_folder/continue", { json: { cursor: b.cursor } });
      }
    }

    // `expect` is the local file as the plan saw it (undefined if absent). If the engine wrote the
    // file since, the player's newer save wins: skip, and the next sync sorts it out.
    // Metadata comes from the listing, not the Dropbox-API-Result header (a service worker that
    // rebuilds responses may drop non-safelisted headers).
    async function download(rel, remote, expect, save, manifest) {
      var r = await call("content", "files/download", { arg: { path: REMOTE_ROOT + "/" + rel } });
      if (!r.ok) throw new Error("download " + rel + ": HTTP " + r.status);
      var bytes = new Uint8Array(await r.arrayBuffer());
      if (!same(statLocal(rel), expect)) {
        log("not overwriting " + rel + ": it changed while downloading");
        return false;
      }
      var p = dir() + "/" + rel,
        cm = remote.clientModified;
      deps.fs.mkdirTree(p.slice(0, p.lastIndexOf("/")));
      deps.fs.writeFile(p, bytes);
      deps.fs.utime(p, cm, cm);
      manifest[rel] = { mtime: cm, size: bytes.length, hash: remote.hash };
      save(manifest);
      return true;
    }

    // Returns true when uploaded. A file that changed since the scan is skipped (its own flush
    // re-arms the push); a file Dropbox refuses is remembered and not retried until it changes.
    async function upload(rel, l, save, manifest, errors) {
      if (l.size > MAX_UPLOAD) {
        log("skipping " + rel + ": too big (" + l.size + " bytes)");
        return false;
      }
      if (!same(statLocal(rel), l)) return false;
      var bytes = deps.fs.readFile(dir() + "/" + rel);
      if (bytes.length !== l.size) return false;
      var r = await call("content", "files/upload", {
        arg: { path: REMOTE_ROOT + "/" + rel, mode: "overwrite", client_modified: Core.isoSec(l.mtime), mute: true },
        body: bytes,
      });
      if (!r.ok) {
        var why = await r.text().catch(function () { return ""; });
        log("upload " + rel + " refused: HTTP " + r.status + " " + why.slice(0, 200));
        rejected[rel] = l;
        errors.push(rel + ": HTTP " + r.status);
        return false;
      }
      var meta = await r.json();
      delete rejected[rel];
      manifest[rel] = { mtime: l.mtime, size: l.size, hash: meta.content_hash };
      save(manifest);
      return true;
    }

    function failed(e) {
      if (e && e.name === "Disconnected") return;
      log(String(e && e.message ? e.message : e));
      setState("error", String(e && e.message ? e.message : e));
    }

    async function runPull() {
      var save = manifestWriter(gen);
      setState("syncing");
      var manifest = getManifest();
      var local = walkLocal();
      var remote = await listRemote();
      var plan = Core.planSync(local, remote, manifest);
      if (Object.keys(plan.adopt).length) save(Object.assign(manifest, plan.adopt));
      var n = 0;
      for (var i = 0; i < plan.download.length; i++) {
        var rel = plan.download[i];
        if (await download(rel, remote[rel], local[rel], save, manifest)) n++;
      }
      if (n) deps.persist();
      if (plan.upload.length && isAuto()) armDebounce();
      lastSync = deps.now();
      setState("idle");
      return n;
    }

    async function runPush() {
      var save = manifestWriter(gen);
      setState("syncing");
      var manifest = getManifest();
      var local = walkLocal();
      var plan = Core.planSync(local, await listRemote(), manifest);
      if (Object.keys(plan.adopt).length) save(Object.assign(manifest, plan.adopt));
      var n = 0,
        errors = [];
      for (var i = 0; i < plan.upload.length; i++) {
        var rel = plan.upload[i];
        if (rejected[rel] && same(rejected[rel], local[rel])) continue;
        if (await upload(rel, local[rel], save, manifest, errors)) n++;
      }
      lastSync = deps.now();
      if (errors.length) setState("error", "Dropbox refused " + errors.join(", "));
      else setState("idle");
      return n;
    }

    // Resolves within timeoutMs at the latest; a pull still running then keeps going in the
    // background and reports {type: "arrived"} if it brought saves in. Never rejects.
    function pull(timeoutMs) {
      if (!isSignedIn()) return Promise.resolve({ done: true, downloaded: 0 });
      var late = false;
      var run = deps.lock(LOCK, runPull).then(
        function (n) {
          if (late && n > 0) emit({ type: "arrived", count: n });
          return { done: true, downloaded: n };
        },
        function (e) {
          failed(e);
          return { done: false, downloaded: 0 };
        },
      );
      if (!(timeoutMs < Infinity)) return run;
      return new Promise(function (resolve) {
        var t = deps.setTimeout(function () {
          late = true;
          resolve({ done: false, downloaded: 0 });
        }, timeoutMs);
        run.then(function (res) {
          if (late) return;
          deps.clearTimeout(t);
          resolve(res);
        });
      });
    }

    // At most one push runs; requests while it runs collapse into a single rerun afterwards.
    function push() {
      if (!isSignedIn()) return Promise.resolve({ uploaded: 0 });
      if (pushing) {
        pushAgain = true;
        return pushing;
      }
      pushing = (async function () {
        var total = 0;
        try {
          do {
            pushAgain = false;
            try {
              total += await deps.lock(LOCK, runPush);
            } catch (e) {
              failed(e);
              break;
            }
          } while (pushAgain && isSignedIn());
        } finally {
          pushing = null;
        }
        return { uploaded: total };
      })();
      return pushing;
    }

    function cancelDebounce() {
      if (debounceTimer != null) deps.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    function armDebounce() {
      cancelDebounce();
      debounceTimer = deps.setTimeout(function () {
        debounceTimer = null;
        push();
      }, DEBOUNCE_MS);
    }

    // Is there a local save newer than what was last synced? Purely local (no network): the page
    // flushes every 15 s whether or not anything was saved.
    function hasLocalChanges() {
      var manifest = getManifest(),
        local;
      try {
        local = walkLocal();
      } catch (e) {
        return false;
      }
      return Object.keys(local).some(function (rel) {
        var l = local[rel],
          m = manifest[rel];
        if (rejected[rel] && same(rejected[rel], l)) return false;
        if (!m) return true;
        var lt = Core.toSec(l.mtime),
          mt = Core.toSec(m.mtime);
        return lt > mt || (lt === mt && l.size !== m.size);
      });
    }

    // Auto-sync switch (per browser). Off: nothing moves unless the player presses a button.
    function isAuto() {
      try {
        return deps.storage.getItem(K_AUTO) !== "0";
      } catch (e) {
        return true;
      }
    }
    function setAuto(on) {
      try {
        deps.storage.setItem(K_AUTO, on ? "1" : "0");
      } catch (e) {}
      if (!on) cancelDebounce();
      else notifyFlushed();
      emit({ type: "status" });
    }

    // Called after every IDBFS flush (the engine flushes right after each save).
    function notifyFlushed() {
      if (isSignedIn() && isAuto() && hasLocalChanges()) armDebounce();
    }

    // ---- manual transfers: one direction wins, after the player confirms the list ---------------
    // Same save on both sides? The manifest says so (both unchanged since the last sync), or, with
    // no record, the same second and size.
    function inSync(l, r, m) {
      if (m)
        return Core.toSec(l.mtime) === Core.toSec(m.mtime) && l.size === m.size && r.hash === m.hash;
      return Core.toSec(l.mtime) === Core.toSec(r.clientModified) && l.size === r.size;
    }
    function compare(fromSide, toSide, manifest, localIsFrom) {
      var send = [],
        replace = [];
      Object.keys(fromSide)
        .sort()
        .forEach(function (rel) {
          var other = toSide[rel];
          if (!other) return send.push(rel);
          var l = localIsFrom ? fromSide[rel] : other,
            r = localIsFrom ? other : fromSide[rel];
          if (inSync(l, r, manifest[rel])) return;
          send.push(rel);
          replace.push(rel);
        });
      return { send: send, replace: replace };
    }

    var previewLocal = null; // local saves as the download preview saw them (guards against clobbering)

    function previewUpload() {
      return deps.lock(LOCK, async function () {
        var remote = await listRemote();
        return compare(walkLocal(), remote, getManifest(), true);
      });
    }
    function previewDownload() {
      return deps.lock(LOCK, async function () {
        var local = walkLocal();
        var remote = await listRemote();
        previewLocal = local;
        return compare(remote, local, getManifest(), false);
      });
    }

    function uploadAll(rels) {
      cancelDebounce();
      return deps.lock(LOCK, async function () {
        var save = manifestWriter(gen);
        setState("syncing");
        var manifest = getManifest(),
          local = walkLocal(),
          done = 0,
          errors = [];
        for (var i = 0; i < rels.length; i++) {
          var l = local[rels[i]];
          if (l && (await upload(rels[i], l, save, manifest, errors))) done++;
        }
        lastSync = deps.now();
        if (errors.length) setState("error", "Dropbox refused " + errors.join(", "));
        else setState("idle");
        return { done: done, skipped: rels.length - done };
      });
    }

    function downloadAll(rels) {
      cancelDebounce();
      return deps.lock(LOCK, async function () {
        var save = manifestWriter(gen);
        setState("syncing");
        var manifest = getManifest(),
          seen = previewLocal || walkLocal(),
          remote = await listRemote(),
          done = 0;
        previewLocal = null;
        for (var i = 0; i < rels.length; i++) {
          var rel = rels[i];
          if (remote[rel] && (await download(rel, remote[rel], seen[rel], save, manifest))) done++;
        }
        if (done) deps.persist();
        lastSync = deps.now();
        setState("idle");
        return { done: done, skipped: rels.length - done };
      });
    }

    async function syncNow() {
      if (!isSignedIn()) return { downloaded: 0, uploaded: 0 };
      cancelDebounce();
      var p = await pull(Infinity);
      cancelDebounce();
      var u = await push();
      return { downloaded: p.downloaded, uploaded: u.uploaded };
    }

    async function signOut() {
      gen++;
      cancelDebounce();
      if (isSignedIn()) {
        try {
          await call("rpc", "auth/token/revoke");
        } catch (e) {
          log("revoke failed: " + e);
        }
      }
      writeJson(deps.storage, K_AUTH, null);
      writeJson(deps.storage, K_MANIFEST, null);
      rejected = {};
      lastSync = null;
      setState("idle");
    }

    return {
      isConfigured: isConfigured,
      isSignedIn: isSignedIn,
      status: status,
      beginConnect: beginConnect,
      finishConnect: finishConnect,
      signOut: signOut,
      call: call,
      pull: pull,
      push: push,
      notifyFlushed: notifyFlushed,
      syncNow: syncNow,
      isAuto: isAuto,
      setAuto: setAuto,
      previewUpload: previewUpload,
      previewDownload: previewDownload,
      uploadAll: uploadAll,
      downloadAll: downloadAll,
    };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { createDropboxSync: createDropboxSync, DROPBOX_APP_KEY: DROPBOX_APP_KEY };
    return;
  }
  root.createDropboxSync = createDropboxSync;
  if (root.__omwDbxNoAuto || typeof window === "undefined") return;

  // localStorage/sessionStorage can throw (private mode, blocked site data): degrade to no-ops.
  function safe(getStore) {
    function s() {
      try {
        return getStore();
      } catch (e) {
        return null;
      }
    }
    return {
      getItem: function (k) {
        try {
          return s() ? s().getItem(k) : null;
        } catch (e) {
          return null;
        }
      },
      setItem: function (k, v) {
        try {
          if (s()) s().setItem(k, v);
        } catch (e) {}
      },
      removeItem: function (k) {
        try {
          if (s()) s().removeItem(k);
        } catch (e) {}
      },
    };
  }
  var deps = {
    appKey: DROPBOX_APP_KEY,
    fetch: function (u, i) {
      return window.fetch(u, i);
    },
    storage: safe(function () { return window.localStorage; }),
    session: safe(function () { return window.sessionStorage; }),
    lock: function (name, fn) {
      try {
        if (navigator.locks && navigator.locks.request) return navigator.locks.request(name, fn);
      } catch (e) {}
      return Promise.resolve().then(fn);
    },
    now: Date.now,
    setTimeout: function (f, ms) { return window.setTimeout(f, ms); },
    clearTimeout: function (id) { window.clearTimeout(id); },
    sleep: function (ms) { return new Promise(function (r) { window.setTimeout(r, ms); }); },
    random: Math.random,
    randomBytes: function (n) { return crypto.getRandomValues(new Uint8Array(n)); },
    persist: function () {
      if (window.__omwSyncfs) window.__omwSyncfs();
    },
    log: function (s) {
      try {
        console.log(s);
      } catch (e) {}
    },
    onEvent: function (e) {
      window.dispatchEvent(new CustomEvent("omw-dbx", { detail: e }));
    },
  };
  // Emscripten's FS global appears once openmw.js has loaded; read it at call time.
  Object.defineProperty(deps, "fs", { get: function () { return window.FS; } });
  // Saves live in <user-data>/saves, where user-data comes from the engine's /openmw.cfg.
  Object.defineProperty(deps, "savesDir", {
    get: function () {
      try {
        var cfg = new TextDecoder().decode(window.FS.readFile("/openmw.cfg"));
        var m = cfg.match(/^user-data=(.*)$/m);
        if (m) return m[1].trim().replace(/^"|"$/g, "").replace(/\/+$/, "") + "/saves";
      } catch (e) {}
      return SAVES_DIR;
    },
  });
  window.OmwDropbox = createDropboxSync(deps);
})(typeof self !== "undefined" ? self : this);
