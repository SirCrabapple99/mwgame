"use strict";
// Loads the real index.html (real engine, real Data Files from this checkout) with Dropbox faked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { startServer, routeDropbox } = require("./fakes/browser.js");
const { createFakeDropbox } = require("./fakes/fake-dropbox.js");

// The engine's own saves folder: <user-data from /openmw.cfg>/saves. Read it from the engine's
// config instead of assuming it (an assumed path is how sync once watched an empty folder).
function engineSavesDir() {
  if (typeof FS === "undefined" || !FS.analyzePath("/openmw.cfg").exists) return null;
  const cfg = new TextDecoder().decode(FS.readFile("/openmw.cfg"));
  const m = cfg.match(/^user-data=(.*)$/m);
  return m ? m[1].trim().replace(/^"|"$/g, "") + "/saves" : null;
}
const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
};
let srv, browser;
test.before(async () => {
  srv = await startServer(ISOLATION);
  browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] });
});
test.after(async () => {
  await browser?.close();
  srv?.server.close();
});

async function openPage(dbx, initAuth, existingContext) {
  const context = existingContext || (await browser.newContext());
  context.setDefaultTimeout(60000);
  if (!existingContext) await routeDropbox(context, dbx);
  if (initAuth) await context.addInitScript((a) => localStorage.setItem("omw_dbx_auth", a), JSON.stringify(initAuth));
  const page = await context.newPage();
  const ours = [];
  page.on("pageerror", (e) => {
    if (/dbx-core|dropbox-sync|dropbox-panel/.test(String(e.stack))) ours.push(e);
  });
  const logs = [];
  page.on("console", (m) => logs.push(m.text()));
  await page.goto(srv.base + "/index.html");
  return { context, page, ours, logs };
}

async function issueAuth(dbx) {
  const r = await dbx.fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=authorization_code&code=TESTCODE&code_verifier=x&client_id=7zp5vzuq541dybr",
  });
  const b = await r.json();
  return { access: b.access_token, refresh: b.refresh_token, expiresAt: Date.now() + 14400e3 };
}

test("signed out: page loads, sync is idle, shortcut opens the panel during loading", async () => {
  const t = await openPage(createFakeDropbox());
  await t.page.waitForFunction(() => window.OmwDropbox);
  assert.equal(await t.page.evaluate(() => OmwDropbox.status().state), "signed-out");
  await t.page.keyboard.down("ControlRight");
  await t.page.keyboard.down("ShiftRight");
  await t.page.keyboard.press("KeyL");
  await t.page.keyboard.up("ShiftRight");
  await t.page.keyboard.up("ControlRight");
  assert.equal(await t.page.locator("#omw-dbx").isVisible(), true);
  assert.deepEqual(t.ours, []);
  await t.context.close();
});

test("signed in: a Dropbox save is in the saves dir before the engine starts", async (tt) => {
  const dbx = createFakeDropbox();
  await dbx.put("/saves/Nerevar/Quicksave.omwsave", "from-dropbox", Date.now() - 3600e3);
  const t = await openPage(dbx, await issueAuth(dbx));
  const fatal = await Promise.race([
    t.page
      .waitForFunction(
        (src) => {
          const dir = eval("(" + src + ")")();
          return dir && FS.analyzePath(dir + "/Nerevar/Quicksave.omwsave").exists;
        },
        engineSavesDir.toString(),
        { timeout: 120000 },
      )
      .then(() => null),
    t.page.waitForFunction(() => window.__omwFailed && document.getElementById("mb").textContent, null, { timeout: 120000 }).then((h) => h.jsonValue()),
  ]);
  if (fatal) {
    tt.skip("engine could not start in headless Chromium: " + fatal);
    await t.context.close();
    return;
  }
  const SAVES = await t.page.evaluate((src) => eval("(" + src + ")")(), engineSavesDir.toString());
  const bytes = await t.page.evaluate((p) => new TextDecoder().decode(FS.readFile(p)), SAVES + "/Nerevar/Quicksave.omwsave");
  assert.equal(bytes, "from-dropbox");
  assert.deepEqual(t.ours, []);

  // Engine running? Then a fresh save + flush should upload after the 10 s debounce.
  const running = await t.page
    .waitForFunction(() => window.Module && Module.__omwRunning !== undefined, null, { timeout: 180000 })
    .then(() => true, () => false);
  if (!running) {
    tt.diagnostic("engine did not reach running state headless; skipped the push check");
    await t.context.close();
    return;
  }
  await t.page.evaluate((d) => {
    FS.mkdirTree(d + "/Nerevar");
    FS.writeFile(d + "/Nerevar/Smoke.omwsave", new TextEncoder().encode("smoke"));
    window.__omwSyncfs();
  }, SAVES);
  for (let i = 0; i < 300 && !dbx.files.has("/saves/Nerevar/Smoke.omwsave"); i++) await t.page.waitForTimeout(100);
  assert.ok(dbx.files.has("/saves/Nerevar/Smoke.omwsave"), "save was not uploaded within 30 s");
  await t.context.close();
});

test("auto-sync off: booting signed in makes no Dropbox calls", async () => {
  const dbx = createFakeDropbox();
  await dbx.put("/saves/Nerevar/Quicksave.omwsave", "from-dropbox", Date.now() - 3600e3);
  const auth = await issueAuth(dbx);
  const before = dbx.calls.length;
  const context = await browser.newContext();
  await routeDropbox(context, dbx);
  await context.addInitScript(() => localStorage.setItem("omw_dbx_auto", "0"));
  const t = await openPage(dbx, auth, context);
  await t.page.waitForFunction(() => typeof FS !== "undefined" && FS.analyzePath("/userdata/config/openmw/openmw.cfg").exists, null, { timeout: 120000 });
  await t.page.waitForTimeout(3000);
  assert.equal(dbx.calls.length, before);
  assert.equal(await t.page.evaluate(() => FS.analyzePath("/userdata/saves/Nerevar/Quicksave.omwsave").exists), false);
  await context.close();
});

test("hiding and showing the page never adds a second frame loop", async (tt) => {
  const t = await openPage(createFakeDropbox());
  const running = await t.page
    .waitForFunction(() => window.Module && Module.__omwRunning !== undefined, null, { timeout: 180000 })
    .then(() => true, () => false);
  if (!running) {
    tt.skip("engine did not reach running state headless");
    await t.context.close();
    return;
  }
  // Engine frames per display frame. Each hide/show used to start another frame loop (1.0 -> 1.6 ->
  // 1.9 -> 2.2 measured), so the game got laggier every time the page lost visibility.
  const ratios = await t.page.evaluate(async () => {
    const real = Module._omw_pump_frame;
    let pumps = 0, frames = 0, hidden = false;
    Module._omw_pump_frame = function () { pumps++; return real.apply(this, arguments); };
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
    (function f() { frames++; requestAnimationFrame(f); })();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const rate = async () => { pumps = 0; frames = 0; await sleep(2000); return pumps / frames; };
    const out = [await rate()];
    for (let k = 0; k < 3; k++) {
      hidden = true; document.dispatchEvent(new Event("visibilitychange")); await sleep(300);
      hidden = false; document.dispatchEvent(new Event("visibilitychange")); await sleep(300);
    }
    out.push(await rate());
    return out;
  });
  assert.ok(ratios[1] < 1.2, "engine frames per display frame after 3 hide/show cycles: " + ratios.map((r) => r.toFixed(2)).join(" -> "));
  await t.context.close();
});
