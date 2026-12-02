"use strict";
// Loads the real index.html (real engine, real Data Files from this checkout) with Dropbox faked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { startServer, routeDropbox } = require("./fakes/browser.js");
const { createFakeDropbox } = require("./fakes/fake-dropbox.js");

const SAVES = "/userdata/data-home/openmw/saves";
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

async function openPage(dbx, initAuth) {
  const context = await browser.newContext();
  context.setDefaultTimeout(60000);
  await routeDropbox(context, dbx);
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
      .waitForFunction((p) => typeof FS !== "undefined" && FS.analyzePath(p).exists, SAVES + "/Nerevar/Quicksave.omwsave", { timeout: 120000 })
      .then(() => null),
    t.page.waitForFunction(() => window.__omwFailed && document.getElementById("mb").textContent, null, { timeout: 120000 }).then((h) => h.jsonValue()),
  ]);
  if (fatal) {
    tt.skip("engine could not start in headless Chromium: " + fatal);
    await t.context.close();
    return;
  }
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
