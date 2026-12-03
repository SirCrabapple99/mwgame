# Dropbox save sync: handoff for another OpenMW client (e.g. an iOS port)

This describes the Dropbox save sync built into the OpenMW web build in this repo
(`GrassPorts/mwgame-cloud`). Read it if you are adding compatible sync to another OpenMW client,
so a player can save in one and continue in the other.

The browser implementation is the reference. Where this document and the code disagree, the code
and its tests win:

- `dbx-core.js`: `planSync()` decides what to upload or download. It is pure and easy to port.
- `dropbox-sync.js`: login, Dropbox calls, pull/push, debounce, backoff.
- `tests/dbx-core.test.js` and `tests/dropbox-sync.test.js`: executable spec. Port these cases.

Status: tested against a fake Dropbox, plus a real-engine smoke test in headless Chromium. It has
**not been verified against the real Dropbox API** yet; the first real-account test is pending.

---

## 1. The contract (both clients must match this exactly)

### Dropbox app

- **Use the same Dropbox app: key `7zp5vzuq541dybr`.** It is an "App folder" app, and each app
  gets its own private folder. A different app key would see a different, empty folder, and the
  two clients would never share saves.
- Folder in the user's Dropbox: `Apps/mwcloudsync/`. The API sees that folder as `/`.
- Permissions: `files.content.read`, `files.content.write`.
- Auth: OAuth 2 **PKCE** (S256), `token_access_type=offline` (refresh tokens),
  `response_type=code`. **Never use or ship the app secret.**
- The app is in Dropbox "development" status. Linked users count across **all** clients. After
  50 linked users there are 2 weeks to get production approval, or new sign-ins freeze.
- Redirects: the web build uses **no redirect URI** (Dropbox shows a code; the user pastes it).
  An iOS app should use `ASWebAuthenticationSession` with a redirect URI. That URI must first be
  added to the app's settings at dropbox.com/developers by the app owner (the repo owner).

### Remote layout

```
/saves/<character folder>/<save name>.omwsave
```

This mirrors OpenMW's own `<user-data>/saves/` directory exactly: same subfolder names, same file
names. The relative path under `saves/` is the file's identity on both sides. Don't rename
anything. Both clients use OpenMW's own folder naming, so paths match.

On the web build, `user-data` comes from the engine's `openmw.cfg` (`user-data=/userdata`), so
saves live in `/userdata/saves`. **On iOS, find the real path the same way:** read that port's
`openmw.cfg` `user-data` setting (or its default) and append `/saves`. Don't guess. The web build
shipped with a guessed path once, and sync quietly watched an empty folder.

### Timestamps (this is where clients most easily disagree)

- Dropbox's `client_modified` has **whole-second** precision. All comparisons use seconds:
  `floor(ms / 1000)`.
- On upload, send `client_modified` = the local file's mtime floored to the second, formatted
  exactly `YYYY-MM-DDTHH:MM:SSZ` (UTC, no milliseconds).
- After a download, **set the local file's mtime to the remote `client_modified`.** Without this,
  the next sync sees a "changed" file and transfers it again, forever.

### Per-device sync record ("manifest")

Each device keeps its own record of what it last saw in sync:

```
{ "<relpath>": { "mtime": <ms>, "size": <bytes>, "hash": "<Dropbox content_hash>" } }
```

Update an entry after every successful upload (hash from the upload response) or download (hash
from the listing). It is per device and never uploaded. Clear it on sign-out.

### Decision rules (`planSync(local, remote, manifest)`)

- "Local changed": the mtime-second or size differs from the manifest.
- "Remote changed": the `content_hash` differs from the manifest.
- `lt` / `rt`: local mtime and remote `client_modified`, in seconds.

| Situation | Action |
|---|---|
| Local only, no manifest entry | upload |
| Local only, in manifest (someone removed it from Dropbox) | upload (deletions never propagate) |
| Remote only, no manifest entry | download |
| Remote only, in manifest (deleted on *this* device) | nothing (don't bring it back) |
| Both, no manifest entry | newer second wins; same second **and** same size → record as in sync, no transfer; same second, different size → upload |
| Both, neither changed | nothing |
| Both, only local changed, `lt` ≥ manifest mtime | upload |
| Both, only local changed, `lt` < manifest mtime (stale copy) | download |
| Both, only remote changed | download |
| Both changed | newer second wins; tie → nothing |

**Invariant to test:** right after a full sync, a second sync transfers nothing.

Never delete anything, on either side.

---

## 2. Sync behavior (match it, or deliberately do better)

- **Pull before the engine starts.** OpenMW reads the saves list at startup, so saves downloaded
  later only show up after a restart. The web build waits **at most 15 s** for the pull, then
  starts the game anyway, finishes in the background, and tells the user to reload.
- **Push after saving stops.** Wait **10 s** after the last save, then upload. Quicksave spam
  rewrites the same file, so a burst becomes one upload. Uploads go **one at a time**, never in
  parallel; parallel writes cause Dropbox `too_many_write_operations` errors.
- **Only push when something changed.** Compare local files to the manifest locally first. Call
  Dropbox only if something is newer.
- **Re-check before writing:**
  - Before overwriting a local save with a download, check the file hasn't changed since you
    planned. If the player saved in the meantime, skip it, so their newer save is never clobbered.
  - Before uploading, check the mtime and size still match the scan, so you never upload a
    half-written save under an old timestamp.
- **Backoff:**
  - On 429 or 5xx or a network failure, wait `Retry-After` (header, or `error.retry_after` in
    the body). Otherwise use exponential backoff: 2 s doubling, capped at 5 min, with 50–100%
    jitter. Give up after 6 attempts.
  - Token refresh uses the same backoff.
  - Only an explicit 400/401 from the token endpoint means "signed out".
  - Every request has a timeout (web: 60 s for API calls, 5 min for file transfers).
- **A file Dropbox rejects** (e.g. 409 `insufficient_space`) doesn't block the others. Don't
  retry it until it changes.
- **Skip files over 150 MB** (the single-request upload limit). Morrowind saves are a few MB.

### Optional parity: manual mode

The web panel also has an **Auto-sync on/off** switch. When off, nothing moves at startup, after
saving, or after connecting. Two buttons replace it:

- **Upload saves:** this device wins.
- **Download saves:** Dropbox wins.

Each first lists the saves that differ and the copies it would replace, and transfers only after
the user confirms. "Differ" means not in sync per the manifest; with no manifest entry, "in sync"
means same second and same size.

---

## 3. Dropbox endpoints used

| Purpose | Call |
|---|---|
| Authorize | `https://www.dropbox.com/oauth2/authorize?client_id=…&response_type=code&code_challenge=…&code_challenge_method=S256&token_access_type=offline[&redirect_uri=…]` |
| Token exchange / refresh | `POST https://api.dropboxapi.com/oauth2/token` (form: `grant_type`, `code`/`refresh_token`, `client_id`, `code_verifier`; **no secret**) |
| List | `POST https://api.dropboxapi.com/2/files/list_folder` `{"path":"/saves","recursive":true}`, then `/2/files/list_folder/continue` while `has_more`. 409 `path/not_found` = nothing uploaded yet. Use `.tag == "file"` entries; relpath = `path_display` minus `/saves/`. |
| Download | `POST https://content.dropboxapi.com/2/files/download`, header `Dropbox-API-Arg: {"path":"/saves/<rel>"}`. Take metadata from the listing, not the response header. |
| Upload | `POST https://content.dropboxapi.com/2/files/upload`, `Dropbox-API-Arg: {"path":"/saves/<rel>","mode":"overwrite","client_modified":"YYYY-MM-DDTHH:MM:SSZ","mute":true}`, body = file bytes, `Content-Type: application/octet-stream` |
| Sign out | `POST https://api.dropboxapi.com/2/auth/token/revoke` |

`Dropbox-API-Arg` must be ASCII. Escape non-ASCII characters in save names as `\uXXXX` in the
JSON.

---

## 4. Browser-only parts (don't port these)

- Cross-origin isolation (COOP/COEP), the `coi-sw.js` service worker, and why the web login
  pastes a code instead of using a popup redirect.
- IDBFS / `FS.syncfs` flushing. The web build learns "a save happened" from the engine's IDBFS
  flush hook.
- The hidden panel on Right Ctrl + Right Shift + L, and its keyboard isolation from SDL.
- `navigator.locks` to keep two browser tabs from syncing at once.

---

## 5. iOS port: things you'll have to decide (not answered here)

- **How to learn that a save was written.** Options, roughly in order of robustness:
  1. Patch OpenMW's save path (`MWState::StateManager::saveGame`) to call a hook after the file
     is closed.
  2. Watch `<user-data>/saves/` and its character subfolders (e.g. `DispatchSource` file-system
     sources; one per directory).
  3. Poll on a timer and compare to the manifest (cheap: a stat of a few dozen files).

  Whatever you pick, keep the 10-second quiet period.
- **App backgrounding.** iOS suspends apps quickly. Start the push when the app goes to the
  background, under `beginBackgroundTask`, or the last save may wait until next launch.
- **Token storage.** Keep the refresh token in the Keychain, not in files under `Documents/`.
- **Save compatibility between builds.**
  - Both clients should run the **same or compatible OpenMW versions.** Newer OpenMW reads older
    saves, but an older build can't load saves from a newer one.
  - Both also need the **same content files and load order.** The web build loads Morrowind,
    Tribunal and Bloodmoon. A mismatch triggers OpenMW's missing-content warnings on load.
