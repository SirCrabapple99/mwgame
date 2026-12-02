"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { startServer, routeDropbox } = require("./fakes/browser.js");
const { createFakeDropbox } = require("./fakes/fake-dropbox.js");

let srv, browser;
test.before(async () => {
  srv = await startServer();
  browser = await chromium.launch();
});
test.after(async () => {
  await browser?.close();
  srv?.server.close();
});

async function open() {
  const context = await browser.newContext();
  context.setDefaultTimeout(8000);
  const dbx = createFakeDropbox();
  await routeDropbox(context, dbx);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  await page.goto(srv.base + "/tests/harness.html");
  await page.waitForFunction(() => window.__panel);
  return { context, page, dbx, errors };
}
async function shortcut(page, ctrl = "ControlRight", shift = "ShiftRight") {
  await page.keyboard.down(ctrl);
  await page.keyboard.down(shift);
  await page.keyboard.press("KeyL");
  await page.keyboard.up(shift);
  await page.keyboard.up(ctrl);
}
const panelVisible = (page) => page.locator("#omw-dbx").isVisible();

async function connect(t) {
  const [popup] = await Promise.all([t.context.waitForEvent("page"), t.page.getByRole("button", { name: "Connect Dropbox" }).click()]);
  await popup.waitForURL(/oauth2\/authorize/);
  const u = new URL(popup.url());
  assert.equal(u.searchParams.get("client_id"), "7zp5vzuq541dybr");
  t.dbx.expectChallenge(u.searchParams.get("code_challenge"));
  await popup.close();
  await t.page.getByPlaceholder("Paste the code from Dropbox").fill("TESTCODE");
  await t.page.getByRole("button", { name: "Submit" }).click();
  await t.page.getByText("Idle").waitFor();
}

test("RCtrl+RShift+L toggles the panel and the L never reaches the engine", async () => {
  const t = await open();
  assert.equal(await panelVisible(t.page), false);
  await shortcut(t.page);
  assert.equal(await panelVisible(t.page), true);
  const keys = await t.page.evaluate(() => [window.__engineKeys, window.__engineKeysCapture || []]);
  assert.equal(keys[0].includes("KeyL"), false);
  assert.equal(keys[1].includes("KeyL"), false);
  await shortcut(t.page);
  assert.equal(await panelVisible(t.page), false);
  assert.deepEqual(t.errors, []);
  await t.context.close();
});

test("left ctrl + left shift + L does not open the panel", async () => {
  const t = await open();
  await shortcut(t.page, "ControlLeft", "ShiftLeft");
  assert.equal(await panelVisible(t.page), false);
  await t.context.close();
});

test("Review Focus 5: typing in the panel stays in the panel", async () => {
  const t = await open();
  await shortcut(t.page);
  const input = t.page.getByPlaceholder("Paste the code from Dropbox");
  await input.click();
  const before = await t.page.evaluate(() => [window.__engineKeys.length, (window.__engineKeysCapture || []).length]);
  await t.page.keyboard.type("TESTCODE");
  assert.equal(await input.inputValue(), "TESTCODE");
  assert.equal(await t.page.evaluate(() => document.activeElement.tagName), "INPUT");
  const after = await t.page.evaluate(() => [window.__engineKeys.length, (window.__engineKeysCapture || []).length]);
  assert.deepEqual(after, before);
  await t.context.close();
});

test("connect flow: popup to Dropbox, paste code, signed-in view, immediate first sync", async () => {
  const t = await open();
  await shortcut(t.page);
  await connect(t);
  await t.page.getByText(/Last sync: (?!never)/).waitFor();
  assert.equal(await t.page.evaluate(() => OmwDropbox.isSignedIn()), true);
  await t.context.close();
});

test("connecting with saves already in Dropbox downloads them and shows the reload toast", async () => {
  const t = await open();
  await t.dbx.put("/saves/N/a.omwsave", "a", Date.now() - 60000);
  await shortcut(t.page);
  await connect(t);
  await t.page.getByText("1 save arrived from Dropbox — reload to see them").waitFor();
  assert.equal(await t.page.evaluate(() => __fs.analyzePath("/userdata/saves/N/a.omwsave").exists), true);
  await t.context.close();
});

test("a wrong code shows the error message", async () => {
  const t = await open();
  await shortcut(t.page);
  const [popup] = await Promise.all([t.context.waitForEvent("page"), t.page.getByRole("button", { name: "Connect Dropbox" }).click()]);
  await popup.close();
  await t.page.getByPlaceholder("Paste the code from Dropbox").fill("NOPE");
  await t.page.getByRole("button", { name: "Submit" }).click();
  await t.page.getByText("That code didn't work. Try connecting again.").waitFor();
  await t.context.close();
});

test("Sync now uploads a local save and updates Last sync; Sign out returns to signed-out", async () => {
  const t = await open();
  await shortcut(t.page);
  await connect(t);
  await t.page.evaluate(() => {
    __fs.mkdirTree("/userdata/saves/N");
    __fs.writeFile("/userdata/saves/N/a.omwsave", new TextEncoder().encode("a"));
  });
  await t.page.getByText(/Last sync: (?!never)/).waitFor(); // first sync after connecting
  await t.page.getByRole("button", { name: "Sync now" }).click();
  for (let i = 0; i < 100 && t.dbx.countCalls("files/upload") < 1; i++) await t.page.waitForTimeout(50);
  assert.equal(t.dbx.countCalls("files/upload"), 1);
  await t.page.getByText("Idle").waitFor();
  await t.page.getByRole("button", { name: "Sign out" }).click();
  await t.page.getByRole("button", { name: "Connect Dropbox" }).waitFor();
  assert.equal(t.dbx.countCalls("auth/token/revoke"), 1);
  await t.context.close();
});

test("arrived event shows the reload toast", async () => {
  const t = await open();
  await t.page.evaluate(() => window.dispatchEvent(new CustomEvent("omw-dbx", { detail: { type: "arrived", count: 2 } })));
  await t.page.getByText("2 saves arrived from Dropbox — reload to see them").waitFor();
  await t.context.close();
});

test("disconnected event shows the reconnect toast", async () => {
  const t = await open();
  await t.page.evaluate(() => window.dispatchEvent(new CustomEvent("omw-dbx", { detail: { type: "disconnected" } })));
  await t.page.getByText("Dropbox disconnected — press RCtrl+RShift+L to reconnect").waitFor();
  await t.context.close();
});

test("Esc closes the panel and gives focus back to the canvas", async () => {
  const t = await open();
  await shortcut(t.page);
  await t.page.keyboard.press("Escape");
  assert.equal(await panelVisible(t.page), false);
  assert.equal(await t.page.evaluate(() => document.activeElement.id), "canvas");
  await t.context.close();
});

// ---- manual upload/download + auto-sync switch ---------------------------------------------------
const SAVES = "/userdata/saves";
async function autoOff(page) {
  await page.evaluate(() => localStorage.setItem("omw_dbx_auto", "0"));
}
async function writeSave(page, rel, text) {
  await page.evaluate(
    ([d, rel, text]) => {
      const p = d + "/" + rel;
      __fs.mkdirTree(p.slice(0, p.lastIndexOf("/")));
      __fs.writeFile(p, new TextEncoder().encode(text));
    },
    [SAVES, rel, text],
  );
}
async function until(fn) {
  for (let i = 0; i < 100 && !(await fn()); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(await fn());
}

test("auto-sync switch turns automatic sync off and remembers it", async () => {
  const t = await open();
  await shortcut(t.page);
  await connect(t);
  await t.page.getByRole("button", { name: "Auto-sync: on" }).click();
  await t.page.getByRole("button", { name: "Auto-sync: off" }).waitFor();
  assert.equal(await t.page.evaluate(() => OmwDropbox.isAuto()), false);
  assert.equal(await t.page.evaluate(() => localStorage.getItem("omw_dbx_auto")), "0");
  await t.context.close();
});

test("connecting with auto-sync off moves nothing", async () => {
  const t = await open();
  await autoOff(t.page);
  await writeSave(t.page, "N/a.omwsave", "a");
  await shortcut(t.page);
  await connect(t);
  await t.page.getByText("Last sync: never").waitFor();
  assert.equal(t.dbx.countCalls("files/upload") + t.dbx.countCalls("files/download"), 0);
  await t.context.close();
});

test("Upload saves lists the Dropbox copies it will replace, uploads only after confirming", async () => {
  const t = await open();
  await autoOff(t.page);
  await shortcut(t.page);
  await connect(t);
  await writeSave(t.page, "N/a.omwsave", "mine");
  await t.dbx.put("/saves/N/a.omwsave", "theirs", Date.now() + 60000);
  await t.page.getByRole("button", { name: "Upload saves" }).click();
  await t.page.getByText("Upload 1 save to Dropbox?").waitFor();
  await t.page.getByText("These will replace the copy in Dropbox:").waitFor();
  await t.page.getByText("N/a.omwsave").waitFor();
  assert.equal(t.dbx.countCalls("files/upload"), 0);
  await t.page.getByRole("button", { name: "Upload", exact: true }).click();
  await until(() => new TextDecoder().decode(t.dbx.files.get("/saves/N/a.omwsave").bytes) === "mine");
  await t.page.getByText("Uploaded 1 save.").waitFor();
  await t.context.close();
});

test("Download saves confirms, downloads, and says to reload", async () => {
  const t = await open();
  await autoOff(t.page);
  await shortcut(t.page);
  await connect(t);
  await t.dbx.put("/saves/M/r.omwsave", "r", Date.now() - 60000);
  await t.page.getByRole("button", { name: "Download saves" }).click();
  await t.page.getByText("Download 1 save from Dropbox?").waitFor();
  await t.page.getByRole("button", { name: "Download", exact: true }).click();
  await t.page.getByText("1 save downloaded from Dropbox — reload to see them").waitFor();
  assert.equal(await t.page.evaluate((p) => __fs.analyzePath(p).exists, SAVES + "/M/r.omwsave"), true);
  await t.context.close();
});

test("Cancel leaves both sides alone", async () => {
  const t = await open();
  await autoOff(t.page);
  await shortcut(t.page);
  await connect(t);
  await t.dbx.put("/saves/M/r.omwsave", "r", Date.now() - 60000);
  await t.page.getByRole("button", { name: "Download saves" }).click();
  await t.page.getByRole("button", { name: "Cancel" }).click();
  await t.page.getByRole("button", { name: "Download saves" }).waitFor();
  assert.equal(t.dbx.countCalls("files/download"), 0);
  await t.context.close();
});

test("nothing to transfer says so instead of asking", async () => {
  const t = await open();
  await shortcut(t.page);
  await connect(t);
  await t.page.getByText(/Last sync: (?!never)/).waitFor();
  await t.page.getByRole("button", { name: "Upload saves" }).click();
  await t.page.getByText("Dropbox already has all your saves.").waitFor();
  await t.page.getByRole("button", { name: "Download saves" }).click();
  await t.page.getByText("This browser already has all your Dropbox saves.").waitFor();
  await t.context.close();
});
