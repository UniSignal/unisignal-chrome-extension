const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../content-script.js"), "utf8");
const siteConfig = source.slice(source.indexOf("const FLOATING_SITE"), source.indexOf("const TARGET_ROOT_SELECTOR"));
const setter = source.slice(source.indexOf("function setDisplayMode("), source.indexOf("function makeDisplayControlInteractive("));
const renderActiveMode = source.slice(source.indexOf("function renderActiveMode("), source.indexOf("function scheduleRender("));
const initialize = source.slice(source.indexOf("chrome.storage.local\n  .get("), source.indexOf("function mutationAffectsFeed("));

async function openPage(stored, hostname = "gmgn.ai") {
  const writes = [];
  const context = vm.createContext({
    location: { hostname },
    displayMode: "mixed", DEFAULT_NOTIFICATION_VOLUME: 50, DEFAULT_MESSAGE_FONT_SIZE: 15,
    normalizeNotificationVolume: (value) => value, normalizeMessageFontSize: (value) => value,
    connectToWorker() {}, scheduleRender() {}, console,
    chrome: { storage: { local: {
      async get(defaults) { return { ...defaults, ...stored }; },
      async set(value) { writes.push(value); Object.assign(stored, value); },
    } } },
  });
  vm.runInContext(`${siteConfig}\n${setter}`, context);
  await vm.runInContext(initialize, context);
  return { context, writes };
}

test("display mode survives reopening and mixed mode can be saved again", async () => {
  const stored = {};
  const first = await openPage(stored);
  assert.equal(first.context.displayMode, "mixed");
  first.context.setDisplayMode("floating");
  first.context.setDisplayMode("floating");
  assert.equal(first.writes.length, 1);
  assert.deepEqual(Object.keys(stored), ["displayMode"]);
  const second = await openPage(stored);
  assert.equal(second.context.displayMode, "floating");
  assert.equal(second.writes.length, 0);
  second.context.setDisplayMode("mixed");
  assert.equal((await openPage(stored)).context.displayMode, "mixed");
  assert.equal(first.context.displayMode, "floating");
});

test("missing or invalid saved modes use mixed mode", async () => {
  for (const displayMode of [undefined, null, "invalid", 1]) {
    assert.equal((await openPage({ displayMode })).context.displayMode, "mixed");
  }
});

test("DeBot defaults to mixed and toggling floating preserves the GMGN preference", async () => {
  const stored = { displayMode: "mixed" };
  const page = await openPage(stored, "debot.ai");
  assert.equal(page.context.displayMode, "mixed");
  page.context.setDisplayMode("floating");
  assert.equal((await openPage(stored, "debot.ai")).context.displayMode, "floating");
  assert.equal((await openPage(stored)).context.displayMode, "mixed");
  page.context.setDisplayMode("mixed");
  assert.equal((await openPage(stored, "debot.ai")).context.displayMode, "mixed");
});

test("Binance floating visibility is independent of DeBot and GMGN", async () => {
  const stored = { displayMode: "mixed", debotDisplayMode: "floating" };
  const binance = await openPage(stored, "web3.binance.com");
  assert.equal(binance.context.displayMode, "floating");
  binance.context.setDisplayMode("hidden");
  assert.equal((await openPage(stored, "web3.binance.com")).context.displayMode, "hidden");
  assert.equal((await openPage(stored, "debot.ai")).context.displayMode, "floating");
  assert.equal((await openPage(stored)).context.displayMode, "mixed");
  binance.context.setDisplayMode("floating");
  assert.equal(stored.debotDisplayMode, "floating");
});

test("GMGN floating mode renders even when the Twitter monitor is not open", async () => {
  let ensured = 0;
  let rendered = 0;
  let removed = 0;
  let synced = 0;
  const context = vm.createContext({
    location: { hostname: "gmgn.ai" },
    document: { querySelector: () => null },
    displayControl: { remove() { removed += 1; } },
    floatingMessages: { replaceChildren() {} },
    displayMode: "floating",
    syncMixedMessages() { synced += 1; },
    ensureDisplayControl() { ensured += 1; },
    renderFloatingFeed() { rendered += 1; },
    requestAnimationFrame() {},
    clampDisplayControlToViewport() {},
  });
  vm.runInContext(`${siteConfig}\n${renderActiveMode}`, context);
  context.renderActiveMode();
  assert.deepEqual({ synced, ensured, rendered, removed }, { synced: 1, ensured: 1, rendered: 1, removed: 0 });
  context.displayMode = "mixed";
  context.renderActiveMode();
  assert.deepEqual({ synced, ensured, rendered, removed }, { synced: 2, ensured: 1, rendered: 1, removed: 1 });
});

test("DeBot mixed-row CSS matches native 12px margin/radius and resists outer CSS reset without changing GMGN or floating cards", () => {
  const cssSlice = source.slice(0, source.indexOf("const MESSAGE_STYLE_SHEET"));
  const evalCss = (hostname) => vm.runInNewContext(
    `${cssSlice}\nMESSAGE_CSS`,
    { URLSearchParams, location: { hostname, search: "" }, chrome: { runtime: { getURL: (file) => file } } },
  );

  const debotCss = evalCss("debot.ai");
  assert.match(debotCss, /:host\(\[data-unisignal-key\]\)\s*\{\s*margin:\s*12px !important;\s*padding:\s*0 !important;\s*\}/);
  assert.match(debotCss, /:host\(\[data-unisignal-key\]\)\s*article\s*\{\s*padding:\s*12px;\s*border-radius:\s*12px;\s*\}/);
  // Floating window group (<unisignal-telegram-feed> without data-unisignal-key) retains 8px host padding and 8px card radius.
  assert.match(debotCss, /:host\s*\{[^}]*padding:\s*8px;/);
  assert.match(debotCss, /\n  article\s*\{[^}]*border-radius:\s*8px;/);

  const gmgnCss = evalCss("gmgn.ai");
  assert.match(gmgnCss, /:host\(\[data-unisignal-key\]\)\s*\{\s*margin:\s*0 !important;\s*padding:\s*8px !important;\s*\}/);
  assert.match(gmgnCss, /:host\(\[data-unisignal-key\]\)\s*article\s*\{\s*padding:\s*10px;\s*border-radius:\s*8px;\s*\}/);
});
