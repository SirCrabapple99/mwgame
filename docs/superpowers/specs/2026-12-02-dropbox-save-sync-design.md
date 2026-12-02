# Dropbox save sync — design

Date: 2026-12-02
Status: approved 2026-12-02. Dropbox app key: `7zp5vzuq541dybr`

## Intent

Players run Morrowind (OpenMW compiled to WebAssembly) in the browser. Saves live only in that
browser's IndexedDB, so they are stuck on one device and vanish when site data is cleared. Each
player links their **own** Dropbox and their saves sync automatically, so they can continue on
another device/browser and survive storage wipes.

Players are expected to spam quicksave; sync must not turn that into a request storm.

## Goals

- Hidden panel opened with **Right Ctrl + Right Shift + L**: connect Dropbox, see sync status,
  "Sync now", sign out.
- Automatic two-way sync of save files once connected:
  - **Pull** at page load, before the engine starts.
  - **Push** after saves are written, debounced.
- Works on any URL the game is served from (no registered redirect URL).
- No server, no build step, no third-party JS — matches the existing hand-written static site.

## Non-goals

- Settings sync (`settings.cfg` differs per device: quality presets, potato mode). Saves only.
- Propagating deletions in either direction.
- Merging or keeping both sides of a true conflict.
- Any visible UI outside the hidden panel. The page stays canvas-only (it already is; no work
  needed for the "borderless" request).

## Anti-goals (would make this a failure even if it "works")

- Losing a save. The local IndexedDB copy is always written first and is never deleted by sync.
- Stalling gameplay: no sync work on the frame path, no main-thread blocking during play.
- Hammering Dropbox: one upload per changed file per debounce window, sequential, honoring 429s.
- Breaking boot when Dropbox is down/unconfigured/signed out — sync failure never blocks the game
  beyond the bounded pull timeout.

## Constraints (from the existing code)

- Page is cross-origin isolated (COOP `same-origin` / COEP `require-corp`, via `coi-sw.js` on
  GitHub Pages). Popups lose `window.opener`; this is why login uses the paste-code flow.
  Plain CORS `fetch` to Dropbox API hosts works under COEP.
- Saves/config are on IDBFS mounted at `/userdata`; saves are at (corrected 2026-12-02: the bundled openmw.cfg sets `user-data=/userdata`)
  `/userdata/saves/<character>/<name>.omwsave` (XDG_DATA_HOME).
- Load happens in `preRun` under run dependency `idbfs-load` (`index.html` ~line 712).
- The engine calls `globalThis.__omwSyncfs()` itself right after saving (baked into
  `openmw.js`); the page also calls `__omwSync` every 15 s and on `visibilitychange`/`pagehide`.
- A window-level keydown "input guard" (`index.html` ~line 300) refocuses the canvas on any
  unmodified key — it would steal focus from the panel's text input. SDL also listens on
  `window`. The panel must stop key events from propagating while it is open.
- The page is served from `<user>.github.io` (jsDelivr only serves the big files; it serves
  HTML as text/plain, so the game never runs on a jsDelivr origin).

## Approaches considered

1. **Hand-written Dropbox HTTP calls (chosen).** ~5 endpoints, no dependency, fits the code style.
2. Official Dropbox JS SDK. Handles auth/refresh, but it's an extra cross-origin script under
   COEP and its auth helpers assume a full-page redirect (kills the running game). Not worth it.
3. Dropbox Chooser/Saver drop-ins. Manual file picking; not automatic sync. Rejected.

Login: **PKCE code flow without `redirect_uri`** (Dropbox shows the code; user pastes it) —
chosen over the redirect flow because the hosting URL isn't fixed/known and the redirect flow
needs a same-origin callback page plus a storage-based handoff around COOP.

## Design

### Files

- `dropbox-sync.js` (new): auth, Dropbox calls, sync engine, panel UI. Exposes
  `window.OmwDropbox` with `pull(timeoutMs) -> Promise`, `notifyFlushed()`, `open()`.
- `index.html`: load the script; three small hooks (below). Panel DOM/CSS created by the script.

### Dropbox app (user does this once)

Scoped access, **App folder** type, permissions `files.content.read` + `files.content.write`.
App key goes in a constant at the top of `dropbox-sync.js` (public by design). If empty, the
panel says "not configured" and sync is a no-op.

Note: development-status apps freeze new links two weeks after reaching 50 linked users unless
production approval is granted (free; review may scrutinize the project).

### Auth

1. Panel "Connect" → generate PKCE verifier/challenge (S256), store verifier in
   `sessionStorage`, open `https://www.dropbox.com/oauth2/authorize?client_id=…&response_type=code
   &code_challenge=…&code_challenge_method=S256&token_access_type=offline` in a new tab
   (no `redirect_uri`).
2. User pastes the code → `POST https://api.dropboxapi.com/oauth2/token`
   (`grant_type=authorization_code`, `code`, `client_id`, `code_verifier`).
3. Store refresh token + access token + expiry in `localStorage` (`omw_dbx_auth`).
4. Before each call, refresh if expiring within 5 min (`grant_type=refresh_token`, `client_id`
   only — PKCE apps refresh without a secret). On 401 refresh once and retry.
5. Sign out → `POST /2/auth/token/revoke`, clear `omw_dbx_auth` and the manifest.

### Remote layout

App folder mirrors the local saves dir: `/saves/<character>/<name>.omwsave`.

### Manifest (local record of what's in sync)

`localStorage.omw_dbx_manifest`: `{ "<relpath>": { mtime, size, hash } }` where `hash` is the
Dropbox `content_hash` last seen/uploaded. It's what lets us:
- skip unchanged files on push (compare local mtime+size to manifest);
- skip unchanged files on pull (compare remote content_hash to manifest);
- not resurrect a save the user deleted on this device (in manifest, missing locally → treat as
  locally deleted: don't download; also don't delete remote).

### Conflict rule

Per file, newer wins. "Newer" = local mtime vs remote `client_modified` (we always upload with
`client_modified` = local mtime, so both sides speak the same clock). Accepted risk: two devices
writing the same filename (e.g. `Quicksave`) — the older one is overwritten silently. Clock skew
between devices can misorder near-simultaneous saves; accepted.

### Pull (startup)

In the `idbfs-load` callback, after the existing mkdir setup and **before**
`removeRunDependency("idbfs-load")`:
- If signed in: `list_folder` (recursive, follow `cursor`/`has_more`) on `/saves`.
- For each remote file not in sync: if remote newer than local (or local absent and not in
  manifest as deleted) → `content.dropboxapi.com/2/files/download`, write into FS, set mtime,
  update manifest.
- Local files newer than remote are queued for push.
- `FS.syncfs(false)` once, then release the run dependency.
- **Bounded:** if not finished in 15 s, release the run dependency anyway and keep downloading in
  the background; when done, the panel/toast says "N saves arrived from Dropbox — reload to see
  them". (The engine likely scans the saves dir only at startup; builder to confirm. If it
  rescans when the Load menu opens, drop the reload message.)

### Push (debounced)

- Wrap `__omwSyncfs`: when its `FS.syncfs(false)` callback fires, call
  `OmwDropbox.notifyFlushed()`.
- `notifyFlushed` (re)starts a **10 s** quiet timer. On fire: walk the saves dir, compare each file
  to the manifest, upload changed ones **sequentially** via `files/upload`
  (`mode: overwrite`, `client_modified`, `mute: true`). Files >150 MB are not expected; log and
  skip.
- Spammed quicksaves overwrite the same file, so a burst collapses into one upload.
- `Dropbox-API-Arg` header JSON must escape non-ASCII as `\uXXXX` (save names can be unicode).
- Cross-tab safety: wrap each pull/push run in `navigator.locks.request("omw-dbx-sync", …)` so two
  open tabs don't race.
- Not attempted on `pagehide` (a multi-MB upload can't finish while the tab closes). Pending
  changes are detected by the manifest diff on the next load and pushed then.

### Rate limiting / errors

- 429 (`too_many_requests` / `too_many_write_operations`): wait `Retry-After` (header or body
  `retry_after`) else exponential backoff with jitter (2 s → 5 min cap), then resume the queue.
- 5xx / network: same backoff.
- 401 after a refresh attempt, or `invalid_grant` on refresh: mark signed out, panel shows
  "Dropbox disconnected — reconnect".
- All errors logged via the page's existing `log()`; nothing ever throws into engine code.

### Panel (Right Ctrl + Right Shift + L)

- Detection: capture-phase `keydown` on `window`, tracking `ControlRight`/`ShiftRight` held state
  via `e.code`; on `KeyL` with both held → toggle panel, `preventDefault` +
  `stopImmediatePropagation` so the engine doesn't receive the L.
- Opening: `document.exitPointerLock()`; while open, the panel root stops `keydown`/`keyup`/
  `keypress` propagation so neither SDL nor the input guard sees typing. Esc or the shortcut
  closes it and refocuses the canvas.
- Minimal monospace overlay matching the loading screen (`#ld`) style.
- Signed out: "Connect Dropbox" (opens the auth tab), code input, "Submit".
- Signed in: status line (Idle / Uploading 2 files / Waiting 30 s (rate limited) / error), last
  sync time, "Sync now" (skips debounce, runs pull then push), "Sign out".
- A non-interactive one-line toast (bottom corner, fades) only for: "N saves arrived — reload to
  see them" and "Dropbox disconnected". Nothing else appears unprompted.

## Left to the builder

- Confirm the exact saves path at runtime and whether OpenMW rescans saves without restart.
- Exact panel styling within "minimal, matches #ld".
- Whether to use IDBFS file mtimes directly (`FS.stat(...).mtime`) or track times separately if
  IDBFS turns out not to preserve them across reloads.

## Unrelated issue spotted

The last `<script>` block in `index.html` ends with `frame.addEventListener("load", …)`, but no
`frame` variable exists, so it throws a ReferenceError and the Backquote→Escape remap never runs.
Out of scope here; flagging only.
