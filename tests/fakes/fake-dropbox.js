// In-memory Dropbox HTTP API covering the endpoints dropbox-sync.js calls. fetch-compatible.
(function (root) {
  "use strict";

  function b64u(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  async function sha256(bytes) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  }
  async function hashHex(bytes) {
    return Array.from(await sha256(bytes), function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }
  function isoSec(ms) {
    return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  function asciiJson(o) {
    return JSON.stringify(o).replace(/[\u007f-\uffff]/g, function (c) {
      return "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
    });
  }
  function json(status, body, headers) {
    var h = Object.assign({ "Content-Type": "application/json" }, headers || {});
    return new Response(body === undefined ? "null" : JSON.stringify(body), { status: status, headers: h });
  }
  function headerMap(h) {
    var out = {};
    if (!h) return out;
    if (typeof h.forEach === "function" && !Array.isArray(h)) h.forEach(function (v, k) { out[k.toLowerCase()] = v; });
    else Object.keys(h).forEach(function (k) { out[k.toLowerCase()] = h[k]; });
    return out;
  }
  async function bodyBytes(b) {
    if (b == null) return new Uint8Array(0);
    if (typeof b === "string") return new TextEncoder().encode(b);
    if (b instanceof Uint8Array) return new Uint8Array(b);
    if (b instanceof ArrayBuffer) return new Uint8Array(b);
    if (typeof Blob !== "undefined" && b instanceof Blob) return new Uint8Array(await b.arrayBuffer());
    if (b instanceof URLSearchParams) return new TextEncoder().encode(b.toString());
    throw new Error("fake-dropbox: unsupported body " + Object.prototype.toString.call(b));
  }

  function createFakeDropbox() {
    var accessValid = new Set(),
      refreshValid = new Set(),
      seq = 0,
      challenge = null,
      failures = [],
      downloadDelay = 0,
      uploadDelay = 0,
      hangs = 0,
      failPaths = new Map();
    var self = {
      files: new Map(), // "/saves/a/b.omwsave" -> {bytes, clientModified, hash}
      calls: [],
      tokenRequests: [],
      inFlight: 0,
      maxUploadsInFlight: 0,
      expectChallenge: function (c) { challenge = c; },
      failNext: function (n, how) { for (var i = 0; i < n && i < 1e6; i++) failures.push(how); if (n === Infinity) failures.infinite = how; },
      clearFailures: function () { failures.length = 0; failures.infinite = null; },
      expireAccess: function () { accessValid.clear(); },
      revokeRefresh: function () { refreshValid.clear(); },
      delayDownloads: function (ms) { downloadDelay = ms; },
      delayUploads: function (ms) { uploadDelay = ms; },
      // test hooks
      beforeDownload: null, // fn(path) called when a download request arrives
      afterList: null, // fn() called when a list_folder page is served
      omitResultHeader: false, // serve downloads without Dropbox-API-Result
      failUploadPath: function (path, status) { failPaths.set(path, status); },
      hangNext: function (n) { hangs += n; }, // next n requests never answer unless aborted
      put: async function (path, data, clientModified) {
        var bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
        self.files.set(path, { bytes: bytes, clientModified: clientModified, hash: await hashHex(bytes) });
      },
      countCalls: function (endpoint) {
        return self.calls.filter(function (c) { return c.endpoint === endpoint; }).length;
      },
      fetch: async function (input, init) {
        init = init || {};
        var url = new URL(typeof input === "string" ? input : input.url);
        var h = headerMap(init.headers);
        Object.keys(h).forEach(function (k) {
          if (/[^\x20-\x7e]/.test(h[k])) throw new TypeError("Invalid header value for " + k);
        });
        var endpoint = url.pathname.replace(/^\/(2\/)?/, "");
        var arg = h["dropbox-api-arg"] ? JSON.parse(h["dropbox-api-arg"]) : null;
        var raw = await bodyBytes(init.body);
        var call = { host: url.host, endpoint: endpoint, arg: arg, body: raw };
        self.calls.push(call);
        if (hangs > 0) {
          hangs--;
          return new Promise(function (_, reject) {
            if (init.signal)
              init.signal.addEventListener("abort", function () {
                reject(new DOMException("The operation was aborted.", "AbortError"));
              });
          });
        }

        var fail = failures.length ? failures.shift() : failures.infinite;
        if (fail) {
          if (fail.networkError) throw new TypeError("Failed to fetch");
          var hdr = {};
          if (fail.retryAfter != null) hdr["Retry-After"] = String(fail.retryAfter);
          var b = { error_summary: fail.status === 429 ? "too_many_requests/" : "internal/" };
          if (fail.retryAfterBody != null) b.error = { reason: { ".tag": "too_many_requests" }, retry_after: fail.retryAfterBody };
          return json(fail.status, b, hdr);
        }

        if (endpoint === "oauth2/token") {
          var form = new URLSearchParams(new TextDecoder().decode(raw));
          var f = {};
          form.forEach(function (v, k) { f[k] = v; });
          self.tokenRequests.push(f);
          if (f.client_secret) return json(400, { error: "invalid_request", error_description: "secret not expected" });
          if (f.grant_type === "authorization_code") {
            if (f.code !== "TESTCODE") return json(400, { error: "invalid_grant", error_description: "code doesn't exist or has expired" });
            if (challenge && b64u(await sha256(new TextEncoder().encode(f.code_verifier))) !== challenge)
              return json(400, { error: "invalid_grant", error_description: "invalid code verifier" });
            var r = "R" + ++seq,
              a = "A" + ++seq;
            refreshValid.add(r);
            accessValid.add(a);
            return json(200, { access_token: a, token_type: "bearer", expires_in: 14400, refresh_token: r, account_id: "dbid:x", uid: "1" });
          }
          if (f.grant_type === "refresh_token") {
            if (!refreshValid.has(f.refresh_token)) return json(400, { error: "invalid_grant", error_description: "refresh token is invalid or revoked" });
            var a2 = "A" + ++seq;
            accessValid.add(a2);
            return json(200, { access_token: a2, token_type: "bearer", expires_in: 14400 });
          }
          return json(400, { error: "unsupported_grant_type" });
        }

        var tok = (h["authorization"] || "").replace(/^Bearer /, "");
        if (!accessValid.has(tok)) return json(401, { error_summary: "expired_access_token/", error: { ".tag": "expired_access_token" } });
        var body = url.host === "api.dropboxapi.com" && raw.length ? JSON.parse(new TextDecoder().decode(raw)) : null;

        if (endpoint === "auth/token/revoke") {
          accessValid.delete(tok);
          refreshValid.clear();
          return json(200, null);
        }
        if (endpoint === "files/list_folder" || endpoint === "files/list_folder/continue") {
          var start = 0, base;
          if (endpoint === "files/list_folder") {
            base = body.path;
          } else {
            var cur = JSON.parse(atob(body.cursor));
            base = cur.base;
            start = cur.off;
          }
          var pre = base.toLowerCase() + "/";
          var all = [], folders = new Set();
          Array.from(self.files.keys()).sort().forEach(function (p) {
            if (p.toLowerCase().indexOf(pre) !== 0) return;
            var rest = p.slice(pre.length).split("/");
            for (var i = 1; i < rest.length; i++) folders.add(base + "/" + rest.slice(0, i).join("/"));
            var fl = self.files.get(p);
            all.push({ ".tag": "file", name: rest[rest.length - 1], path_display: p, path_lower: p.toLowerCase(),
              client_modified: isoSec(fl.clientModified), server_modified: isoSec(fl.clientModified), size: fl.bytes.length, content_hash: fl.hash });
          });
          if (!all.length && endpoint === "files/list_folder")
            return json(409, { error_summary: "path/not_found/..", error: { ".tag": "path", path: { ".tag": "not_found" } } });
          folders.forEach(function (d) { all.unshift({ ".tag": "folder", name: d.split("/").pop(), path_display: d, path_lower: d.toLowerCase() }); });
          if (self.afterList) self.afterList();
          var page = all.slice(start, start + 2);
          var more = start + 2 < all.length;
          return json(200, { entries: page, cursor: btoa(JSON.stringify({ base: base, off: start + 2 })), has_more: more });
        }
        if (endpoint === "files/download") {
          if (self.beforeDownload) self.beforeDownload(arg.path);
          if (downloadDelay) await new Promise(function (r) { setTimeout(r, downloadDelay); });
          var fd = self.files.get(arg.path);
          if (!fd) return json(409, { error_summary: "path/not_found/" });
          var meta = { name: arg.path.split("/").pop(), path_display: arg.path, client_modified: isoSec(fd.clientModified), size: fd.bytes.length, content_hash: fd.hash };
          var dh = { "Content-Type": "application/octet-stream" };
          if (!self.omitResultHeader) dh["Dropbox-API-Result"] = asciiJson(meta);
          return new Response(fd.bytes, { status: 200, headers: dh });
        }
        if (endpoint === "files/upload") {
          self.inFlight++;
          self.maxUploadsInFlight = Math.max(self.maxUploadsInFlight, self.inFlight);
          try {
            await new Promise(function (r) { setTimeout(r, uploadDelay); });
            if (failPaths.has(arg.path)) return json(failPaths.get(arg.path), { error_summary: "path/insufficient_space/" });
            if (arg.mode !== "overwrite" && !(arg.mode && arg.mode[".tag"] === "overwrite"))
              return json(400, { error_summary: "test: expected overwrite" });
            var cm = Date.parse(arg.client_modified);
            if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(arg.client_modified)) return json(400, { error_summary: "bad client_modified" });
            var hx = await hashHex(raw);
            self.files.set(arg.path, { bytes: raw, clientModified: cm, hash: hx });
            return json(200, { name: arg.path.split("/").pop(), path_display: arg.path, client_modified: arg.client_modified, size: raw.length, content_hash: hx });
          } finally {
            self.inFlight--;
          }
        }
        return json(400, { error_summary: "fake: unknown endpoint " + endpoint });
      },
    };
    return self;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { createFakeDropbox: createFakeDropbox };
  else root.FakeDropbox = { createFakeDropbox: createFakeDropbox };
})(typeof self !== "undefined" ? self : this);
