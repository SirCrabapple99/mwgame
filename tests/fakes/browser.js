// Shared Playwright plumbing: static server for the repo root and a Dropbox route bridge.
"use strict";
const http = require("node:http");
const fsp = require("node:fs/promises");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png", ".wasm": "application/wasm" };

function startServer(extraHeaders = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, "http://x");
      let p = path.join(ROOT, decodeURIComponent(u.pathname));
      if (!p.startsWith(ROOT)) return res.writeHead(403).end();
      const st = await fsp.stat(p).catch(() => null);
      if (st && st.isDirectory()) p = path.join(p, "index.html");
      const fh = await fsp.open(p).catch(() => null);
      if (!fh) return res.writeHead(404, extraHeaders).end();
      const size = (await fh.stat()).size;
      const headers = { "Content-Type": TYPES[path.extname(p)] || "application/octet-stream", "Accept-Ranges": "bytes", ...extraHeaders };
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
      let start = 0, end = size - 1, status = 200;
      if (m) {
        start = +m[1];
        end = m[2] ? Math.min(+m[2], size - 1) : size - 1;
        status = 206;
        headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
      }
      headers["Content-Length"] = end - start + 1;
      res.writeHead(status, headers);
      if (req.method === "HEAD") return (await fh.close(), res.end());
      const s = fh.createReadStream({ start, end });
      s.pipe(res);
      s.on("close", () => fh.close());
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, base: `http://localhost:${server.address().port}` })));
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "Authorization, Content-Type, Dropbox-API-Arg",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-expose-headers": "Dropbox-API-Result",
  "cross-origin-resource-policy": "cross-origin",
};

// Serve *.dropboxapi.com from a FakeDropbox living on the Node side.
async function routeDropbox(target, dbx) {
  await target.route(/^https:\/\/(api|content)\.dropboxapi\.com\//, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    let res;
    try {
      const buf = req.postDataBuffer();
      res = await dbx.fetch(req.url(), { method: req.method(), headers: req.headers(), body: buf ? new Uint8Array(buf) : undefined });
    } catch (e) {
      return route.abort("failed");
    }
    const headers = { ...CORS };
    res.headers.forEach((v, k) => (headers[k] = v));
    route.fulfill({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) });
  });
  await target.route(/^https:\/\/www\.dropbox\.com\/oauth2\/authorize/, (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<p>Your code: TESTCODE</p>" }),
  );
}

module.exports = { startServer, routeDropbox, ROOT };
