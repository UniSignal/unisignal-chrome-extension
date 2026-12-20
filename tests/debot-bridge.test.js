const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../debot-bridge.js"), "utf8");
const tokenPath = "/token/bsc/0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const REACT_ELEMENT = Symbol.for("react.element");

function createRealm() {
  const state = {
    data: [],
    itemContent: null,
    computeItemKey: null,
    propsReady: [],
  };
  const realm = {
    data(_op, value) { state.data = value; },
    itemContent(_op, value) { state.itemContent = value; },
    computeItemKey(_op, value) { state.computeItemKey = value; },
    propsReady(_op, value) { state.propsReady.push(value); },
  };
  return { realm, state };
}

function createHarness({ withRouter = true, pathname = "/meme", nativeData = [] } = {}) {
  const navigations = [];
  const warnings = [];
  const listeners = new Map();
  const dataset = {};
  const navigator = {
    push(value) {
      assert.equal(this, navigator);
      navigations.push(value);
    },
  };
  const link = { __reactFiber$test: { return: { memoizedProps: { value: { navigator } } } } };

  const { realm, state } = createRealm();
  const virtuosoRef = { current: {} };
  const renderCalls = [];

  const virtuosoType = {
    render(props, ref) {
      renderCalls.push({ props, ref });
      state.data = props.data;
      state.itemContent = props.itemContent;
      state.computeItemKey = props.computeItemKey;
      return {
        $$typeof: REACT_ELEMENT,
        type: "Provider",
        props: { value: realm },
      };
    },
  };

  const nativeProps = {
    data: nativeData,
    itemContent: (_index, item) => ({ kind: "native", id: item.doc_id }),
    computeItemKey: (index, item) => item.doc_id ?? `row-${index}`,
    onMouseEnterCalls: 0,
    onMouseLeaveCalls: 0,
    atTopCalls: [],
    onMouseEnter() { nativeProps.onMouseEnterCalls += 1; },
    onMouseLeave() { nativeProps.onMouseLeaveCalls += 1; },
    atTopStateChange(value) { nativeProps.atTopCalls.push(value); },
  };

  const fiber = {
    type: virtuosoType,
    ref: virtuosoRef,
    memoizedProps: nativeProps,
    child: { memoizedProps: { value: realm } },
    return: null,
  };

  const scrollerListeners = new Map();
  const scroller = {
    isConnected: true,
    scrollTop: 0,
    hovered: false,
    __reactFiber$test: fiber,
    matches(selector) {
      return selector === ":hover" ? scroller.hovered : false;
    },
    addEventListener(type, handler, options) {
      if (!scrollerListeners.has(type)) scrollerListeners.set(type, new Set());
      const bucket = scrollerListeners.get(type);
      bucket.add(handler);
      options?.signal?.addEventListener("abort", () => bucket.delete(handler), { once: true });
    },
    dispatch(type) {
      for (const handler of [...(scrollerListeners.get(type) || [])]) handler({});
    },
  };
  const container = {
    isConnected: true,
    firstElementChild: scroller,
    querySelector: (selector) => selector === "[data-virtuoso-scroller]" ? scroller : null,
  };
  const plainLink = {};

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {}
  }

  vm.runInNewContext(source, {
    AbortController,
    location: { pathname, hostname: "debot.ai" },
    console: { warn: (value) => warnings.push(value) },
    MutationObserver: FakeMutationObserver,
    Event: class FakeEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
      }
    },
    queueMicrotask,
    document: {
      documentElement: { dataset },
      querySelector: (selector) => {
        if (selector === 'a[href^="/"]') return withRouter ? plainLink : null;
        return null;
      },
      querySelectorAll: (selector) => {
        if (selector === 'a[href^="/"]') return withRouter ? [plainLink, link] : [plainLink];
        return selector === '[data-twitter-copyable-content="true"]' ? [container] : [];
      },
      addEventListener: (name, callback) => {
        listeners.set(name, callback);
      },
    },
  });

  return {
    navigations,
    warnings,
    realm,
    state,
    scroller,
    fiber,
    virtuosoType,
    virtuosoRef,
    nativeProps,
    renderCalls,
    navigate(value) {
      dataset.unisignalNavigate = value;
      listeners.get("unisignal:navigate")();
    },
    syncMessages(list, mixed) {
      if (mixed !== undefined) dataset.unisignalMixed = mixed ? "1" : "0";
      dataset.unisignalMessages = JSON.stringify(list);
      listeners.get("unisignal:sync-messages")();
    },
  };
}

test("DeBot bridge routes token paths via React Router navigator", () => {
  const h = createHarness();
  h.navigate(tokenPath);
  assert.deepEqual(h.navigations, [tokenPath]);

  const same = createHarness({ pathname: tokenPath });
  for (const bad of [tokenPath, "https://example.com", "/token/bsc/invalid", "//example.com"]) {
    same.navigate(bad);
  }
  assert.deepEqual(same.navigations, []);

  const missing = createHarness({ withRouter: false });
  missing.navigate(tokenPath);
  assert.equal(missing.warnings.length, 1);
  assert.deepEqual(missing.navigations, []);
});

test("DeBot bridge merges Telegram messages by timestamp into Virtuoso and restores native list on empty", () => {
  const h = createHarness({
    nativeData: [
      { doc_id: "tw-new", index_time: "2026-12-07T14:00:10.000Z" },
      { doc_id: "tw-old", publish_timestamp: 1796652000 }, // 2026-12-07T14:00:00.000Z in seconds
    ],
  });

  h.syncMessages([
    { key: "3912057240:1", timestamp: Date.parse("2026-12-07T14:00:05.000Z") },
  ]);

  const keys = h.state.data.map((row, index) => h.state.computeItemKey(index, row));
  assert.deepEqual(keys, ["tw-new", "unisignal:3912057240:1", "tw-old"]);

  const nativeEl = h.state.itemContent(0, h.state.data[0]);
  assert.deepEqual(nativeEl, { kind: "native", id: "tw-new" });

  const tgEl = h.state.itemContent(1, h.state.data[1]);
  assert.equal(tgEl.$$typeof, REACT_ELEMENT);
  assert.equal(tgEl.type, "unisignal-telegram-feed");
  assert.equal(tgEl.props["data-unisignal-key"], "3912057240:1");

  let dispatched = null;
  tgEl.ref({ dispatchEvent(event) { dispatched = event; } });
  assert.equal(dispatched?.type, "unisignal:render-row");
  assert.equal(dispatched?.bubbles, true);

  // Switching to floating sends an empty message list and restores pure native items.
  h.syncMessages([]);
  assert.deepEqual(
    h.state.data.map((row, index) => h.state.computeItemKey(index, row)),
    ["tw-new", "tw-old"],
  );
});

test("DeBot bridge pauses new Telegram insertions while hovered or scrolled away from top", () => {
  const h = createHarness({
    nativeData: [{ doc_id: "tw-1", publish_timestamp: 1796652000000 }],
  });

  h.syncMessages([
    { key: "3912057240:1", timestamp: 1796652005000 },
  ]);

  // Simulate React re-rendering Virtuoso so wrapped hover/atTop handlers are attached.
  h.virtuosoType.render(h.nativeProps, h.virtuosoRef);
  const lastProps = h.renderCalls.at(-1).props;

  // Hover pauses new Telegram items.
  lastProps.onMouseEnter({});
  assert.equal(h.nativeProps.onMouseEnterCalls, 1);

  h.syncMessages([
    { key: "3912057240:1", timestamp: 1796652005000 },
    { key: "3912057240:2", timestamp: 1796652010000 },
  ]);
  assert.deepEqual(
    h.state.data.map((row, index) => h.state.computeItemKey(index, row)),
    ["unisignal:3912057240:1", "tw-1"],
  );

  // Leaving hover resumes and flushes queued Telegram items.
  lastProps.onMouseLeave({});
  assert.equal(h.nativeProps.onMouseLeaveCalls, 1);
  assert.deepEqual(
    h.state.data.map((row, index) => h.state.computeItemKey(index, row)),
    ["unisignal:3912057240:2", "unisignal:3912057240:1", "tw-1"],
  );

  // Scrolling away from top also pauses new Telegram items.
  lastProps.atTopStateChange(false);
  assert.deepEqual(h.nativeProps.atTopCalls, [false]);

  h.syncMessages([
    { key: "3912057240:1", timestamp: 1796652005000 },
    { key: "3912057240:2", timestamp: 1796652010000 },
    { key: "3912057240:3", timestamp: 1796652020000 },
  ]);
  assert.deepEqual(
    h.state.data.map((row, index) => h.state.computeItemKey(index, row)),
    ["unisignal:3912057240:2", "unisignal:3912057240:1", "tw-1"],
  );

  // Returning to top flushes queued items.
  lastProps.atTopStateChange(true);
  assert.deepEqual(h.nativeProps.atTopCalls, [false, true]);
  assert.deepEqual(
    h.state.data.map((row, index) => h.state.computeItemKey(index, row)),
    ["unisignal:3912057240:3", "unisignal:3912057240:2", "unisignal:3912057240:1", "tw-1"],
  );
});

test("non-Twitter Virtuoso tables are passed through untouched", () => {
  const h = createHarness({
    nativeData: [{ doc_id: "tw-1", publish_timestamp: 1796652000000 }],
  });
  h.syncMessages([{ key: "3912057240:1", timestamp: 1796652005000 }]);

  const otherProps = {
    data: [{ symbol: "BNB", price: 600 }],
    itemContent: (_index, item) => item.symbol,
    computeItemKey: (index) => `table-${index}`,
  };
  h.virtuosoType.render(otherProps, { current: {} });
  assert.strictEqual(h.renderCalls.at(-1).props, otherProps);
});

test("first-mount scroller hover and scroll pause before any parent Virtuoso re-render", () => {
  const h = createHarness({
    nativeData: [{ doc_id: "tw-1", publish_timestamp: 1796652000000 }],
  });
  assert.equal(h.renderCalls.length, 0);

  // 尚无父组件重渲染且无 Telegram 历史时直接悬停，首条消息也应暂停并在移出后刷新。
  h.scroller.dispatch("mouseenter");
  h.syncMessages([{ key: "3912057240:1", timestamp: 1796652005000 }]);
  assert.deepEqual(h.state.data.map((row, i) => h.state.computeItemKey(i, row)), ["tw-1"]);

  h.scroller.dispatch("mouseleave");
  assert.deepEqual(
    h.state.data.map((row, i) => h.state.computeItemKey(i, row)),
    ["unisignal:3912057240:1", "tw-1"],
  );

  // 直接通过真实 scroller 滚动同样暂停新增，回顶后刷新。
  h.scroller.scrollTop = 240;
  h.scroller.dispatch("scroll");
  h.syncMessages([
    { key: "3912057240:1", timestamp: 1796652005000 },
    { key: "3912057240:2", timestamp: 1796652010000 },
  ]);
  assert.deepEqual(
    h.state.data.map((row, i) => h.state.computeItemKey(i, row)),
    ["unisignal:3912057240:1", "tw-1"],
  );

  h.scroller.scrollTop = 0;
  h.scroller.dispatch("scroll");
  assert.deepEqual(
    h.state.data.map((row, i) => h.state.computeItemKey(i, row)),
    ["unisignal:3912057240:2", "unisignal:3912057240:1", "tw-1"],
  );
});

test("stale DOM fiber props never overwrite newer native tweets, and new realm on same ref resets pause", () => {
  const oldTweet = { doc_id: "tw-old", publish_timestamp: 1796652000000 };
  const newTweet = { doc_id: "tw-new", publish_timestamp: 1796652020000 };
  const h = createHarness({ nativeData: [oldTweet] });

  // 父组件重绘传入新推文，而 DOM 节点引用的 alternate fiber.memoizedProps 仍保留旧数组。
  h.virtuosoType.render({ ...h.nativeProps, data: [newTweet, oldTweet] }, h.virtuosoRef);
  h.scroller.scrollTop = 300;
  h.scroller.dispatch("scroll");
  h.syncMessages([{ key: "3912057240:1", timestamp: 1796652010000 }]);
  assert.deepEqual(
    h.state.data.map((row, i) => h.state.computeItemKey(i, row)),
    ["tw-new", "tw-old"],
  );

  // 同一 ref 重挂载新 Virtuoso realm 时应清除旧暂停状态并移除旧 realm，直接展示当前消息。
  const next = createRealm();
  h.fiber.child = { memoizedProps: { value: next.realm } };
  h.scroller.isConnected = false;
  h.syncMessages([{ key: "3912057240:1", timestamp: 1796652010000 }, { key: "3912057240:2", timestamp: 1796652030000 }]);
  assert.deepEqual(next.state.data, []);

  h.scroller.isConnected = true;
  h.scroller.scrollTop = 0;
  h.syncMessages([{ key: "3912057240:1", timestamp: 1796652010000 }]);
  assert.deepEqual(
    next.state.data.map((row, i) => next.state.computeItemKey(i, row)),
    ["unisignal:3912057240:1", "tw-old"],
  );

  // 重新接管的 scroller 必须成功恢复悬停与滚动监听，不能因上次 abort 失效。
  h.scroller.dispatch("mouseenter");
  h.syncMessages([
    { key: "3912057240:1", timestamp: 1796652010000 },
    { key: "3912057240:3", timestamp: 1796652040000 },
  ]);
  assert.deepEqual(
    next.state.data.map((row, i) => next.state.computeItemKey(i, row)),
    ["unisignal:3912057240:1", "tw-old"],
  );
  h.scroller.dispatch("mouseleave");
  assert.deepEqual(
    next.state.data.map((row, i) => next.state.computeItemKey(i, row)),
    ["unisignal:3912057240:3", "unisignal:3912057240:1", "tw-old"],
  );
});

test("DeBot empty native list recovers pending messages and keeps pausing while reading continues", () => {
  const h = createHarness({ nativeData: [] });
  h.syncMessages([{ key: "1:1", timestamp: 100 }]);
  h.scroller.scrollTop = 200;
  h.scroller.dispatch("scroll");

  h.syncMessages([{ key: "1:1", timestamp: 100 }, { key: "2:1", timestamp: 200 }]);
  assert.deepEqual(h.state.data.map((row, i) => h.state.computeItemKey(i, row)), ["unisignal:1:1"]);

  // 旧可读行全部消失后立即恢复 2:1，且仍在非顶部阅读时后续 3:1 继续暂停，回顶后才刷新。
  h.syncMessages([{ key: "2:1", timestamp: 200 }]);
  assert.deepEqual(h.state.data.map((row, i) => h.state.computeItemKey(i, row)), ["unisignal:2:1"]);

  h.syncMessages([{ key: "2:1", timestamp: 200 }, { key: "3:1", timestamp: 300 }]);
  assert.deepEqual(h.state.data.map((row, i) => h.state.computeItemKey(i, row)), ["unisignal:2:1"]);

  h.scroller.scrollTop = 0;
  h.scroller.dispatch("scroll");
  assert.deepEqual(
    h.state.data.map((row, i) => h.state.computeItemKey(i, row)),
    ["unisignal:3:1", "unisignal:2:1"],
  );
});

test("DeBot floating mode clears pause even from empty list and re-anchors pause after returning to mixed", () => {
  const h = createHarness({
    nativeData: [{ doc_id: "tw-1", publish_timestamp: 1796652000000 }],
  });
  h.scroller.scrollTop = 300;
  h.scroller.dispatch("scroll");
  h.syncMessages([], false);
  h.scroller.scrollTop = 500;
  h.scroller.dispatch("scroll");

  // 切回混排时悬浮窗已读消息立即展示，随后仍在非顶部阅读时新增消息继续暂停。
  h.syncMessages([{ key: "1:1", timestamp: 1796652005000 }], true);
  assert.deepEqual(h.state.data.map((row, i) => h.state.computeItemKey(i, row)), ["unisignal:1:1", "tw-1"]);

  h.syncMessages([{ key: "1:1", timestamp: 1796652005000 }, { key: "1:2", timestamp: 1796652010000 }], true);
  assert.deepEqual(h.state.data.map((row, i) => h.state.computeItemKey(i, row)), ["unisignal:1:1", "tw-1"]);

  h.scroller.scrollTop = 0;
  h.scroller.dispatch("scroll");
  assert.deepEqual(
    h.state.data.map((row, i) => h.state.computeItemKey(i, row)),
    ["unisignal:1:2", "unisignal:1:1", "tw-1"],
  );
});
