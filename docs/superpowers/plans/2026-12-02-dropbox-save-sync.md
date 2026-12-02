# Dropbox Save Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each player links their own Dropbox via a hidden RCtrl+RShift+L panel, and OpenMW-web saves sync automatically (pull at boot, debounced push after saves).

**Architecture:** Three plain-JS files with no dependencies. `dbx-core.js` holds the pure functions: PKCE, the sync planner, header escaping, backoff, and shortcut matching. `dropbox-sync.js` is a factory `createDropboxSync(deps)` with every side effect (FS, fetch, storage, timers) injected, so it runs under Node tests against fakes and in the browser against Emscripten `FS` + real Dropbox. `dropbox-panel.js` is the overlay UI. `index.html` gets three small hooks.

**Tech Stack:** Vanilla ES2020 browser JS (UMD-style: `window.X` in the browser, `module.exports` under Node). Tests use `node --test` (Node 22) and the preinstalled Playwright (`require('playwright')`, Chromium; never run `playwright install`). No package.json, no npm deps.

**Spec:** `docs/superpowers/specs/2026-12-02-dropbox-save-sync-design.md`

## Global Constraints

- Dropbox app key: `7zp5vzuq541dybr` (public; constant `DROPBOX_APP_KEY` at the top of `dropbox-sync.js`). Never use or store an app secret.
- Login: PKCE S256, `response_type=code`, `token_access_type=offline`, **no `redirect_uri`**.
- Endpoints: authorize `https://www.dropbox.com/oauth2/authorize`; token `https://api.dropboxapi.com/oauth2/token` (form-urlencoded, `client_id` only, no secret); RPC `https://api.dropboxapi.com/2/...`; content `https://content.dropboxapi.com/2/...`.
- Local saves dir: `/userdata/data-home/openmw/saves`; remote root `/saves`; relpath = path under either root, e.g. `Nerevar/Quicksave.omwsave`.
- localStorage keys: `omw_dbx_auth` `{access, refresh, expiresAt}`, `omw_dbx_manifest` `{relpath: {mtime, size, hash}}`. sessionStorage key: `omw_dbx_pkce` (verifier).
- Constants: `DEBOUNCE_MS = 10000`, `PULL_TIMEOUT_MS = 15000`, `REFRESH_MARGIN_MS = 300000`, backoff base `2000` ms doubling, cap `300000` ms, `MAX_UPLOAD = 150 * 1024 * 1024`.
- Times are compared at **whole-second** resolution (Dropbox `client_modified` has no milliseconds). Upload sends `client_modified` = local mtime floored to the second as `YYYY-MM-DDTHH:MM:SSZ`; download sets local mtime = remote `client_modified`.
- Uploads are strictly sequential. Every pull/push run holds lock `omw-dbx-sync` (`navigator.locks` in the browser).
- Sync never deletes anything, locally or remotely, and never throws into engine code. All logging goes through injected `log(string)`.
- Unconfigured (empty key) or signed out: every sync entry point is a resolved no-op.
- Scope is saves only, not settings.

## Review Focus

1. **Ping-pong after a clean sync:** right after a full pull+push, a second sync must transfer nothing (the ms vs s mismatch is the trap). Test in Task 1 (planner) and Task 3 (engine).
2. **Unicode save names** (`Fargoth – Ring ü.omwsave`): `Dropbox-API-Arg` must be ASCII-only (`\uXXXX`), and the file must roundtrip. Test in Task 1 (`apiArg`) and Task 3 (fake Dropbox rejects non-ASCII headers).
3. **Dropbox unreachable at boot** (network error, DNS failure): `pull(PULL_TIMEOUT_MS)` resolves and the game boots. Test in Task 3.
4. **Refresh token revoked or expired mid-session:** status becomes signed-out with a `disconnected` event, with no unhandled rejection and no further requests. Test in Task 2.
5. **Typing in the panel** must not reach the engine's window key listeners, and the input guard must not steal focus back to the canvas. Test in Task 4.

---

### Task 1: Pure core (`dbx-core.js`)

**Files:**
- Create: `dbx-core.js`
- Test: `tests/dbx-core.test.js`

**Interfaces:**
- Produces (as `window.DbxCore` / `module.exports`):
  - `base64url(bytes: Uint8Array) -> string`
  - `pkcePair(bytes32: Uint8Array) -> Promise<{verifier: string, challenge: string}>`: verifier = `base64url(bytes32)`; challenge = `base64url(SHA-256(ascii verifier))` via `crypto.subtle`.
  - `authorizeUrl(appKey: string, challenge: string) -> string`
  - `apiArg(obj) -> string`: `JSON.stringify` with every char > 0x7E escaped as `\uXXXX`.
  - `retryDelayMs(attempt: number, retryAfterSec: number|null, rand: number /*0..1*/) -> number`
  - `shortcutMatch(held: Set<string>, code: string) -> boolean`
  - `toSec(ms: number) -> number` (floor) and `isoSec(ms: number) -> string` (`YYYY-MM-DDTHH:MM:SSZ`)
  - `planSync(local, remote, manifest) -> {upload: string[], download: string[], adopt: {[relpath]: {mtime, size, hash}}}`
    where `local = {relpath: {mtime /*ms*/, size}}`, `remote = {relpath: {clientModified /*ms*/, size, hash}}`, `manifest` as in Global Constraints.

`planSync` rules. "Local changed" means mtime-sec or size differs from the manifest; "remote changed" means hash differs from the manifest.

| case | result |
|---|---|
| local only, not in manifest | upload |
| local only, in manifest (removed from Dropbox elsewhere) | upload (deletions don't propagate) |
| remote only, not in manifest | download |
| remote only, in manifest (deleted on this device) | nothing |
| both, no manifest entry | newer by second wins; same second and same size → `adopt` |
| both, neither changed | nothing |
| both, only local changed | upload |
| both, only remote changed | download |
| both changed | newer by second wins; tie → nothing |

- [ ] **Step 1: Write the failing tests** in `tests/dbx-core.test.js` (`node:test`, `node:assert/strict`, `require('../dbx-core.js')`):
  - `pkcePair` with bytes `0..31`: verifier length 43, matches `/^[A-Za-z0-9_-]+$/`. Challenge equals the RFC 7636 algorithm computed independently in the test with `node:crypto` `createHash('sha256')` + base64url.
  - `authorizeUrl('7zp5vzuq541dybr','C')` has params `client_id=7zp5vzuq541dybr`, `response_type=code`, `code_challenge=C`, `code_challenge_method=S256`, `token_access_type=offline`, and **no** `redirect_uri`.
  - `apiArg({path:'/saves/Fargoth – Ring ü.omwsave'})` matches `/^[\x20-\x7e]*$/`, and `JSON.parse` of it roundtrips the path.
  - `retryDelayMs(0, 7, 0.3) === 7000`; `retryDelayMs(0, null, 1) === 2000`; `retryDelayMs(3, null, 1) === 16000`; `retryDelayMs(20, null, 1) === 300000`; `retryDelayMs(3, null, 0) === 8000` (jitter range is 50–100% of base).
  - `shortcutMatch(new Set(['ControlRight','ShiftRight']),'KeyL') === true`; `false` for `ControlLeft`, for a missing `ShiftRight`, and for `KeyK`.
  - `isoSec(Date.UTC(2026,11,2,3,4,5,999)) === '2026-12-02T03:04:05Z'`.
  - One test per table row (9), with exact expected `{upload, download, adopt}`.
  - **Review Focus 1:** a local mtime of `…05.999` s against a remote `clientModified` of `…05.000` with equal size and no manifest → `adopt` only, no transfer. Feeding that adopt back in as the manifest → empty plan.

- [ ] **Step 2: Run the tests; they should fail.** Run `node --test tests/`. Expected: FAIL, `Cannot find module '../dbx-core.js'`.

- [ ] **Step 3: Implement `dbx-core.js`** per the Interfaces block. Wrap it in an IIFE that assigns `module.exports` when `module` exists, else `window.DbxCore`. No DOM access.

- [ ] **Step 4: Run the tests; they should pass.** Run `node --test tests/`. Expected: all PASS.

- [ ] **Step 5: Commit**: `git add dbx-core.js tests/dbx-core.test.js && git commit -m "Add Dropbox sync pure core: PKCE, planner, backoff, shortcut"`

---

### Task 2: Test fakes + auth/API layer (`dropbox-sync.js` part 1)

**Files:**
- Create: `tests/fakes/fake-fs.js`, `tests/fakes/fake-dropbox.js`, `dropbox-sync.js`
- Test: `tests/dropbox-auth.test.js`

**Interfaces:**
- Consumes: Task 1 `DbxCore` (`require('./dbx-core.js')` under Node, `window.DbxCore` in the browser).
- `fake-fs.js` (UMD, `window.FakeFS`): `createFakeFS()` returns an object with the Emscripten FS subset used by sync: `readdir(path) -> string[]` (includes `.`/`..`), `stat(path) -> {mode, size, mtime: Date}`, `isDir(mode) -> bool`, `readFile(path) -> Uint8Array`, `writeFile(path, Uint8Array)`, `utime(path, atimeMs, mtimeMs)`, `mkdirTree(path)`, `analyzePath(path) -> {exists}`. `writeFile` sets mtime to an injectable clock.
- `fake-dropbox.js` (UMD, `window.FakeDropbox`): `createFakeDropbox()` returns `{fetch(url, init) -> Promise<Response>, files: Map<path, {bytes, clientModified, hash}>, calls: Array<{url, arg}>, failNext(n, {status, retryAfter, networkError}), expireAccess(), revokeRefresh()}`. It issues tokens for code `TESTCODE` only and checks `code_verifier` against the challenge it was given via `expectChallenge(c)`. It implements `oauth2/token` (both grants), `files/list_folder`, `files/list_folder/continue` (pages of 2 to exercise `has_more`), `files/download`, `files/upload` (with `mode`/`client_modified`), and `auth/token/revoke`. For an unknown path it returns 409 `{error_summary: "path/not_found/"}`. It throws `TypeError` if any header value has a char > 0x7E, like real `fetch` does. `hash` = sha256 hex of bytes (a stand-in for `content_hash`; sync only compares for equality).
- Produces in `dropbox-sync.js` (UMD; `module.exports = {createDropboxSync}`; browser: `window.createDropboxSync`):
  `createDropboxSync(deps) -> sync` where `deps = {appKey, fs, fetch, storage, session, lock(name, fn) -> Promise, now() -> ms, setTimeout, clearTimeout, sleep(ms) -> Promise, random() -> 0..1, randomBytes(n) -> Uint8Array, persist() -> void, log(s), onEvent(evt), savesDir = '/userdata/data-home/openmw/saves'}`.
  This task adds: `sync.isConfigured()`, `sync.isSignedIn()`, `sync.beginConnect() -> Promise<string /*authorize URL*/>`, `sync.finishConnect(code) -> Promise<void>`, `sync.signOut() -> Promise<void>`, `sync.status() -> {state: 'unconfigured'|'signed-out'|'idle'|'syncing'|'backoff'|'error', detail: string, lastSync: number|null}`, and internal `call(kind /*'rpc'|'content'*/, path, {arg, body}) -> Promise<Response>`. `call` refreshes when `expiresAt - now() < REFRESH_MARGIN_MS`. On a 401 it refreshes once and retries. On 429/5xx/network error it emits status `backoff` and `await sleep(retryDelayMs(attempt, retryAfter, random()))`, with `retryAfter` from the `Retry-After` header else the body's `error.retry_after`, up to 6 attempts, then throws. On `invalid_grant` it clears `omw_dbx_auth`, emits `{type: 'disconnected'}`, and throws a `Disconnected` error.
  Events: `{type: 'status'}`, `{type: 'disconnected'}`, `{type: 'arrived', count}` (the last is used in Task 3).
  Browser bootstrap at the bottom of the file: unless `window.__omwDbxNoAuto`, it sets `window.OmwDropbox = createDropboxSync({...})` with real deps. `fs` is a getter for `window.FS`, `lock` uses `navigator.locks.request` (falling back to calling `fn` directly), `persist` calls `window.__omwSyncfs`, `onEvent` dispatches a `omw-dbx` `CustomEvent` on `window`, and `storage`/`session` are wrapped in try/catch (they can throw).

- [ ] **Step 1: Write the fakes and failing tests** in `tests/dropbox-auth.test.js`:
  - With an empty `appKey`: `status().state === 'unconfigured'` and `isSignedIn() === false`.
  - Connect: `beginConnect()` returns a URL whose `code_challenge` matches the verifier stored at `session['omw_dbx_pkce']`. `finishConnect('TESTCODE')` stores `omw_dbx_auth` with `refresh` set, `isSignedIn() === true`, and the token request body has `client_id`, `code_verifier`, and **no** `client_secret`. `finishConnect('WRONG')` rejects and stays signed out.
  - Refresh: with `now()` past `expiresAt - 300000`, the next `call` first hits `oauth2/token` with `grant_type=refresh_token`.
  - 401 → one refresh, one retry, success.
  - 429 with header `Retry-After: 7` → `sleep` called with `7000`, then success. 429 without header but body `retry_after: 3` → `sleep(3000)`.
  - **Review Focus 4:** after `revokeRefresh()` + `expireAccess()`, `call` rejects with `Disconnected`, `onEvent` receives `{type: 'disconnected'}`, `omw_dbx_auth` is gone, `status().state === 'signed-out'`, and a later `call` makes zero fetches.
  - `signOut()` hits `auth/token/revoke` and clears `omw_dbx_auth` and `omw_dbx_manifest`.

- [ ] **Step 2: Run the tests; they should fail.** Run `node --test tests/`. Expected: Task 1 tests PASS, the new tests FAIL (`createDropboxSync is not a function`).

- [ ] **Step 3: Implement the auth/API layer** in `dropbox-sync.js` per the Interfaces block. `DROPBOX_APP_KEY = "7zp5vzuq541dybr"` is the browser default.

- [ ] **Step 4: Run the tests; they should pass.** Run `node --test tests/`. Expected: all PASS.

- [ ] **Step 5: Commit**: `git add dropbox-sync.js tests/ && git commit -m "Add Dropbox auth and API layer with refresh and backoff"`

---

### Task 3: Sync engine: pull, push, debounce (`dropbox-sync.js` part 2)

**Files:**
- Modify: `dropbox-sync.js`
- Test: `tests/dropbox-sync.test.js`

**Interfaces:**
- Consumes: Task 1 `planSync`, `apiArg`, `isoSec`, `toSec`; Task 2 `call`, the fakes, and the `deps` shape.
- Produces:
  - `sync.pull(timeoutMs) -> Promise<{done: boolean, downloaded: number}>`. It resolves by `timeoutMs` at the latest. If it isn't done by then, work continues, and on completion it emits `{type: 'arrived', count}` when `count > 0`. Network/API failure resolves `{done: false, downloaded: 0}` and is logged, never rejects.
  - `sync.notifyFlushed() -> void`: (re)arms a `DEBOUNCE_MS` timer whose expiry runs `push()`. A no-op when signed out.
  - `sync.push() -> Promise<{uploaded: number}>`
  - `sync.syncNow() -> Promise<void>`: cancels the pending debounce, then `pull(Infinity)` then `push()`.
- Behavior: walk `savesDir` recursively, skipping missing dirs, into `local`. List `/saves` recursively (follow `has_more`; 409 not_found → empty) into `remote`, with relpath taken from `path_display`. Then `planSync`. Downloads write bytes via `mkdirTree` + `writeFile` + `utime(mtime = clientModified)` and update the manifest. Uploads skip files larger than `MAX_UPLOAD` (logged), go one at a time with `{path: '/saves/' + rel, mode: 'overwrite', client_modified: isoSec(mtime), mute: true}`, and record the returned `content_hash` in the manifest. Apply `adopt` to the manifest. Save the manifest after each file (a crash mid-run loses at most one entry). Call `persist()` once after any download. Each run is wrapped in `lock('omw-dbx-sync', …)`. On success, set `lastSync = now()`.

- [ ] **Step 1: Write the failing tests** in `tests/dropbox-sync.test.js` (signed in via the Task 2 flow in a `beforeEach`):
  - Pull to a fresh device: the fake Dropbox has 3 saves across 2 characters → `pull(15000)` → `{done: true, downloaded: 3}`. Local bytes are equal, local mtime-sec equals `clientModified`-sec, and `persist` was called once.
  - Deleted-locally isn't resurrected: after the pull, delete one local file, `pull` again → `downloaded: 0` and the file is still absent locally and still present remotely.
  - Push: write a new local save, `notifyFlushed()` → no upload until the debounce timer fires. After it fires there is exactly 1 `files/upload` with `mode: 'overwrite'` and the right `client_modified`.
  - **Quicksave burst:** 20× (rewrite `Nerevar/Quicksave.omwsave` + `notifyFlushed()`) within the debounce window → exactly **1** upload, whose bytes match the last write.
  - Sequential: 3 changed files → uploads never overlap (the fake tracks in-flight count; max is 1).
  - Conflict: the same relpath changed on both sides, with remote newer by 5 s → download. With local newer → upload.
  - **Review Focus 1:** a full `syncNow()`, then a second `syncNow()` → zero `download`/`upload` calls in `calls`.
  - **Review Focus 2:** the save `Fargoth – Ring ü/Quicksave.omwsave` uploads and pulls to a second fake FS byte-identically (the fake throws on non-ASCII headers, so escaping is proven).
  - **Review Focus 3:** with `failNext(Infinity, {networkError: true})` and real timers: `pull(50)` resolves within 200 ms with `done: false`, and nothing throws. With `failNext(1, {status: 503})` it retries and completes.
  - Timeout continuation: the fake delays downloads beyond `timeoutMs` → `pull` resolves `{done: false}` and later `onEvent({type: 'arrived', count: N})` fires.
  - Signed out: `pull`, `push`, `notifyFlushed`, and `syncNow` make zero fetches.
  - Too big: a 151 MB file in `local` (fake `stat` size only) → skipped and logged, other files still upload.

- [ ] **Step 2: Run the tests; they should fail.** Run `node --test tests/`. Expected: the new tests FAIL (`sync.pull is not a function`); earlier tests PASS.

- [ ] **Step 3: Implement pull/push/notifyFlushed/syncNow** in `dropbox-sync.js` per the Interfaces block. Implement the timeout as `Promise.race` between the run and a `setTimeout` that resolves `{done: false}`, keeping a reference to the run so its completion can emit `arrived`.

- [ ] **Step 4: Run the tests; they should pass.** Run `node --test tests/`. Expected: all PASS.

- [ ] **Step 5: Commit**: `git add dropbox-sync.js tests/ && git commit -m "Add debounced Dropbox save sync engine"`

---

### Task 4: Panel + shortcut (`dropbox-panel.js`)

**Files:**
- Create: `dropbox-panel.js`, `tests/harness.html`, `tests/panel.e2e.test.js`

**Interfaces:**
- Consumes: the Task 2/3 `sync` API, `DbxCore.shortcutMatch`, and the `omw-dbx` window event.
- Produces: `mountDropboxPanel(sync, {canvas: HTMLElement}) -> {open(), close(), toggle(), isOpen()}` on `window`.
  - Shortcut: a capture-phase `keydown`/`keyup` on `window` tracks the held `e.code` set, cleared on `blur`. On a `shortcutMatch` it calls `preventDefault()` + `stopImmediatePropagation()` and runs `toggle()`.
  - `open()`: `document.exitPointerLock?.()`, show the overlay, focus its first control. While open, the overlay root calls `stopPropagation()` on `keydown`/`keyup`/`keypress`. Esc or the shortcut closes it, and `close()` focuses `canvas`.
  - Views (the text is fixed copy):
    - unconfigured: `Dropbox sync is not configured.`
    - signed-out: button `Connect Dropbox` (calls `beginConnect()` then `window.open(url, '_blank')`), input placeholder `Paste the code from Dropbox`, button `Submit` (calls `finishConnect`; on failure shows `That code didn't work. Try connecting again.`).
    - signed-in: a status line from `status()` (`Idle`, `Syncing…`, `Waiting Ns (Dropbox rate limit)`, `Error: <detail>`), `Last sync: <local time>|never`, buttons `Sync now` and `Sign out`.
  - Toast (non-interactive, bottom-right, fades after 6 s): on `arrived`, `N saves arrived from Dropbox — reload to see them`; on `disconnected`, `Dropbox disconnected — press RCtrl+RShift+L to reconnect`.
  - Style: a fixed monospace overlay matching `#ld` (`#000`/`#bbb`, `14px monospace`), `z-index` above the canvas, everything inside one root element with id `omw-dbx`.
- `tests/harness.html`: canvas `#canvas`, a copy of the `index.html` input guard (refocuses the canvas on unmodified keys), and a window `keydown` recorder pushing to `window.__engineKeys` (stands in for SDL). It sets `__omwDbxNoAuto = true`, loads `../dbx-core.js`, `fakes/fake-fs.js`, `../dropbox-sync.js`, `../dropbox-panel.js`, then builds the sync with the fake FS and the real `fetch`, then calls `mountDropboxPanel`.
- `tests/panel.e2e.test.js`: `node:test`, a tiny `node:http` static server on the repo root, and Playwright Chromium. `page.route('https://*.dropboxapi.com/**')` is served by `FakeDropbox` on the Node side, and `www.dropbox.com/oauth2/authorize` is fulfilled with a stub page.

- [ ] **Step 1: Write the failing e2e tests:**
  - Keys `ControlRight`+`ShiftRight`+`KeyL` (via `page.keyboard.down`) → `#omw-dbx` visible, and `__engineKeys` does **not** contain `KeyL`. Pressing them again hides it.
  - `ControlLeft`+`ShiftLeft`+`KeyL` → the panel stays hidden.
  - **Review Focus 5:** with the panel open, type `TESTCODE` into the input → the input value is `TESTCODE`, `document.activeElement` is still the input, and `__engineKeys` gained no entries.
  - Connect: click `Connect Dropbox` → a popup opens to `www.dropbox.com/oauth2/authorize` with `client_id=7zp5vzuq541dybr`. Type `TESTCODE`, Submit → the signed-in view shows `Idle` and `Last sync`.
  - `Sync now` with one local save → the fake Dropbox gets 1 upload and `Last sync` updates.
  - `Sign out` → the signed-out view.
  - Emitting `arrived` with count 2 → the toast text `2 saves arrived from Dropbox — reload to see them`.
  - Esc closes the panel and `document.activeElement.id === 'canvas'`.

- [ ] **Step 2: Run the tests; they should fail.** Run `node --test tests/`. Expected: the e2e tests FAIL (no `#omw-dbx`); unit tests PASS.

- [ ] **Step 3: Implement `dropbox-panel.js`** per the Interfaces block.

- [ ] **Step 4: Run the tests; they should pass.** Run `node --test tests/`. Expected: all PASS.

- [ ] **Step 5: Commit**: `git add dropbox-panel.js tests/ && git commit -m "Add hidden Dropbox panel on RCtrl+RShift+L"`

---

### Task 5: Wire into `index.html` + smoke test on the real page

**Files:**
- Modify: `index.html`. (a) Add `<script src="dbx-core.js"></script><script src="dropbox-sync.js"></script><script src="dropbox-panel.js"></script>` directly before the main inline `<script>` (currently line 63). (b) In `__omwSyncfs`'s `FS.syncfs(false, cb)` callback (~line 370), on no error call `window.OmwDropbox && OmwDropbox.notifyFlushed()`. (c) In the `idbfs-load` callback (~line 738), replace the bare `removeRunDependency("idbfs-load")` with: if `window.OmwDropbox && OmwDropbox.isSignedIn()`, then `OmwDropbox.pull(15000).then(release, release)`, else `release()`, where `release` removes the dependency exactly once. (d) After the input-guard block, `if (window.mountDropboxPanel && window.OmwDropbox) mountDropboxPanel(OmwDropbox, {canvas: canvas})`.
- Test: `tests/page.smoke.test.js`

**Interfaces:**
- Consumes: `window.OmwDropbox` (Task 2 bootstrap) and `window.mountDropboxPanel` (Task 4).

- [ ] **Step 1: Write the smoke test.** Serve the repo root with `node:http` on `localhost`. Localhost is a secure context, so `coi-sw.js` registers and reloads once. Route all `*.dropboxapi.com` requests to `FakeDropbox`. Tests:
  - Signed out: the page loads, `window.OmwDropbox.status().state === 'signed-out'`, there are no `pageerror` events from `dbx-core.js`/`dropbox-sync.js`/`dropbox-panel.js`, and RCtrl+RShift+L shows `#omw-dbx` even while the loader is still visible.
  - Signed in with 1 remote save: set `localStorage.omw_dbx_auth` before load (`addInitScript`). After boot reaches past `idbfs-load` (poll for `FS.analyzePath('/userdata/data-home/openmw/saves/<char>/<file>').exists`), the file exists with the right bytes.
  - If headless Chromium reaches `Module.__omwRunning !== undefined` within 180 s, also assert that writing a file into the saves dir and calling `__omwSyncfs()` leads to one upload after the debounce. If the engine can't start headless (no WebGL2/Memory64), the test marks that sub-check `skip` with the reason. **It must not** be counted as passing.

- [ ] **Step 2: Run it; it should fail.** Run `node --test tests/page.smoke.test.js`. Expected: FAIL (`OmwDropbox` undefined).

- [ ] **Step 3: Apply hooks (a)–(d).**

- [ ] **Step 4: Run the full suite.** Run `node --test tests/`. Expected: all PASS (the engine sub-check may be SKIP with a stated reason).

- [ ] **Step 5: Commit**: `git add index.html tests/ && git commit -m "Wire Dropbox save sync into the page"`
