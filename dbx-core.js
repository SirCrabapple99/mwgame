// Dropbox save sync: pure helpers (no DOM, no I/O). Browser: window.DbxCore. Node: module.exports.
(function (root) {
  "use strict";

  function base64url(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  // RFC 7636 S256: challenge = base64url(sha256(ascii(verifier))).
  async function pkcePair(bytes32) {
    var verifier = base64url(bytes32);
    var digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return { verifier: verifier, challenge: base64url(new Uint8Array(digest)) };
  }

  // No redirect_uri: Dropbox shows the code and the player pastes it back.
  function authorizeUrl(appKey, challenge) {
    var q = new URLSearchParams({
      client_id: appKey,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      token_access_type: "offline",
    });
    return "https://www.dropbox.com/oauth2/authorize?" + q.toString();
  }

  // Dropbox-API-Arg travels in an HTTP header, which must be ASCII.
  function apiArg(obj) {
    return JSON.stringify(obj).replace(/[\u007f-￿]/g, function (c) {
      return "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
    });
  }

  var BACKOFF_BASE = 2000,
    BACKOFF_CAP = 300000;
  function retryDelayMs(attempt, retryAfterSec, rand) {
    if (retryAfterSec != null && isFinite(retryAfterSec) && retryAfterSec >= 0)
      return Math.round(retryAfterSec * 1000);
    var base = Math.min(BACKOFF_CAP, BACKOFF_BASE * Math.pow(2, attempt));
    return Math.round(base * (0.5 + 0.5 * rand));
  }

  function shortcutMatch(held, code) {
    return code === "KeyL" && held.has("ControlRight") && held.has("ShiftRight");
  }

  function toSec(ms) {
    return Math.floor(ms / 1000);
  }
  function isoSec(ms) {
    return new Date(toSec(ms) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  // Decide per file what to transfer. Times compare at whole-second resolution because Dropbox's
  // client_modified has none finer. Nothing is ever deleted.
  function planSync(local, remote, manifest) {
    var out = { upload: [], download: [], adopt: {} };
    var keys = {};
    Object.keys(local).forEach(function (k) { keys[k] = 1; });
    Object.keys(remote).forEach(function (k) { keys[k] = 1; });
    Object.keys(keys).sort().forEach(function (k) {
      var l = local[k], r = remote[k], m = manifest[k];
      if (l && !r) return out.upload.push(k);
      if (r && !l) {
        if (!m) out.download.push(k);
        return;
      }
      var lt = toSec(l.mtime), rt = toSec(r.clientModified);
      if (!m) {
        if (lt > rt) out.upload.push(k);
        else if (rt > lt) out.download.push(k);
        else if (l.size === r.size) out.adopt[k] = { mtime: l.mtime, size: l.size, hash: r.hash };
        else out.upload.push(k);
        return;
      }
      var lChanged = lt !== toSec(m.mtime) || l.size !== m.size;
      var rChanged = r.hash !== m.hash;
      // Local "changed" to something older than what was last synced: a stale copy (e.g. a second
      // tab that loaded the saves before this one synced newer ones). Newer wins: take Dropbox's.
      if (lChanged && !rChanged) {
        if (lt < toSec(m.mtime)) out.download.push(k);
        else out.upload.push(k);
      }
      else if (rChanged && !lChanged) out.download.push(k);
      else if (lChanged && rChanged) {
        if (lt > rt) out.upload.push(k);
        else if (rt > lt) out.download.push(k);
      }
    });
    return out;
  }

  var api = {
    base64url: base64url,
    pkcePair: pkcePair,
    authorizeUrl: authorizeUrl,
    apiArg: apiArg,
    retryDelayMs: retryDelayMs,
    shortcutMatch: shortcutMatch,
    toSec: toSec,
    isoSec: isoSec,
    planSync: planSync,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.DbxCore = api;
})(typeof self !== "undefined" ? self : this);
