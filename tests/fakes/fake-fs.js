// In-memory stand-in for the subset of Emscripten's FS that dropbox-sync.js uses.
(function (root) {
  "use strict";
  var DIR = 0o40755,
    FILE = 0o100644;

  function createFakeFS(opts) {
    var now = (opts && opts.now) || Date.now;
    var dirs = new Set(["/"]);
    var files = new Map(); // path -> {bytes, mtime, fakeSize?}

    function norm(p) {
      return ("/" + p).replace(/\/+/g, "/").replace(/(.)\/$/, "$1");
    }
    function parent(p) {
      var i = p.lastIndexOf("/");
      return i <= 0 ? "/" : p.slice(0, i);
    }
    function enoent(p) {
      var e = new Error("ENOENT: " + p);
      e.errno = 44;
      e.code = "ENOENT";
      return e;
    }
    var fs = {
      mkdirTree: function (p) {
        p = norm(p);
        var parts = p.split("/").filter(Boolean),
          cur = "";
        parts.forEach(function (s) {
          cur += "/" + s;
          dirs.add(cur);
        });
      },
      readdir: function (p) {
        p = norm(p);
        if (!dirs.has(p)) throw enoent(p);
        var pre = p === "/" ? "/" : p + "/",
          out = new Set();
        dirs.forEach(function (d) {
          if (d !== p && d.indexOf(pre) === 0 && d.slice(pre.length).indexOf("/") < 0) out.add(d.slice(pre.length));
        });
        files.forEach(function (_, f) {
          if (f.indexOf(pre) === 0 && f.slice(pre.length).indexOf("/") < 0) out.add(f.slice(pre.length));
        });
        return [".", ".."].concat(Array.from(out).sort());
      },
      stat: function (p) {
        p = norm(p);
        if (dirs.has(p)) return { mode: DIR, size: 4096, mtime: new Date(0) };
        var f = files.get(p);
        if (!f) throw enoent(p);
        return { mode: FILE, size: f.fakeSize != null ? f.fakeSize : f.bytes.length, mtime: new Date(f.mtime) };
      },
      isDir: function (mode) {
        return (mode & 0o170000) === 0o040000;
      },
      isFile: function (mode) {
        return (mode & 0o170000) === 0o100000;
      },
      readFile: function (p) {
        p = norm(p);
        var f = files.get(p);
        if (!f) throw enoent(p);
        return new Uint8Array(f.bytes);
      },
      writeFile: function (p, data) {
        p = norm(p);
        if (!dirs.has(parent(p))) throw enoent(parent(p));
        var bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
        files.set(p, { bytes: bytes, mtime: now() });
      },
      utime: function (p, atime, mtime) {
        p = norm(p);
        var f = files.get(p);
        if (!f) throw enoent(p);
        f.mtime = mtime;
      },
      unlink: function (p) {
        p = norm(p);
        if (!files.delete(p)) throw enoent(p);
      },
      analyzePath: function (p) {
        p = norm(p);
        return { exists: dirs.has(p) || files.has(p) };
      },
      // test-only: pretend a file is this big without allocating it
      _setFakeSize: function (p, n) {
        files.get(norm(p)).fakeSize = n;
      },
    };
    return fs;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { createFakeFS: createFakeFS };
  else root.FakeFS = { createFakeFS: createFakeFS };
})(typeof self !== "undefined" ? self : this);
