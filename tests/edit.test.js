const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../gmgn-bridge.js"), "utf8");

function setup(inMonitor = true, pinState, useRspack = false) {
  const handlers = new Map();
  const dataset = {};
  const subscribers = new Set();
  const states = [];
  const effects = [];
  let stateIndex = 0;
  let effectIndex = 0;
  let reportPending = null;
  let lastListProps = null;
  function runEffect(effect, dependencies) {
    const index = effectIndex++;
    if (dependencies && dependencies.length === 0) return; // 监控面板挂载状态由 inMonitor 指定。
    const previous = effects[index];
    if (previous && dependencies && previous.dependencies?.length === dependencies.length &&
        dependencies.every((value, i) => Object.is(value, previous.dependencies[i]))) {
      return;
    }
    previous?.cleanup?.();
    effects[index] = { dependencies, cleanup: effect() };
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    createContext: () => ({ Provider: {} }),
    useContext: () => reportPending,
    cloneElement: (element, props) => ({ ...element, props: { ...element.props, ...props } }),
    forwardRef: (render) => ({ render }),
    useRef: () => ({ current: null }),
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = initial === false ? inMonitor : initial;
      return [states[index], (value) => {
        states[index] = typeof value === "function" ? value(states[index]) : value;
      }];
    },
    useEffect: runEffect,
    useLayoutEffect: runEffect,
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useSyncExternalStore(subscribe, snapshot) {
      subscribe(() => subscribers.add("updated"));
      return snapshot();
    },
  };
  const context = vm.createContext({
    URLSearchParams,
    location: { search: "", pathname: "/" },
    document: {
      documentElement: { dataset, append() {} },
      addEventListener: (name, handler) => handlers.set(name, handler),
      createElement: () => ({}),
    },
    window: {},
  });
  vm.runInContext(source, context);
  const chunks = useRspack ? context.window.rspackChunkgmgn_web : context.window.webpackChunk_N_E;
  const modules = {};
  const require = (id) => id === "pins" ? pinState : React;
  if (useRspack) {
    modules.router = function (module, exports, require) {
      const router = require("router");
      exports.listen = (fn) => router.subscribeNavigation(fn);
      exports.overlay = (opts) => router.acquireOverlayHistory(opts);
      exports.go = (path) => router.navigate(path);
    };
    for (const chunk of chunks) chunk[2]?.({ m: modules });
    const router = { exports: {} };
    modules.router(router, router.exports, () => ({
      navigate(path) { context.location.pathname = path; },
    }));
  }
  const register = (chunk) => Object.assign(modules, chunk[1]);
  // 模拟 webpack 先排队、随后替换 push 接管后续懒加载。
  chunks.push([[], { untouched: function () {} }]);
  const previousPush = chunks.push.bind(chunks);
  chunks.push = (chunk) => { register(chunk); previousPush(chunk); };
  chunks.push([[], {
    list(module, exports, require) {
      // gmgn-vlist-item renderItem：真实模块用这两个特征定位。
      const React = require("react");
      module.exports.List = { type: React.forwardRef((props) => props) };
    },
  }]);
  const module = { exports: {} };
  modules.list(module, module.exports, require);
  if (pinState) {
    chunks.push([[], {
      pins(module, exports, require) {
        const state = require("pins");
        module.exports.usePins = function () {
          return { pinnedTweets: state.ids, sortTweetsWithPinned: () => {}, isPinnedTweet: (id) => state.ids.has(id) };
        };
      },
      consumer(module) {
        module.exports.useTracker = function () {
          const { sortTweetsWithPinned: sort, isPinnedTweet: check } = {};
          return { sort, check };
        };
      },
    }]);
    for (const name of ["pins", "consumer"]) {
      const module = { exports: {} };
      modules[name](module, module.exports, require);
    }
  }
  const nativeProps = {
    data: [],
    itemKey: (item) => item.itemKey ?? `${item.id}_${item.tw_type}_${item.tw_timestamp}`,
    renderItem: (item, index) => ({ item, index }),
  };
  return {
    subscribers,
    chunks,
    navigate(path) {
      dataset.unisignalNavigate = path;
      handlers.get("unisignal:navigate")();
      return context.location.pathname;
    },
    mountTracker(onClick) {
      const jsx = (type, props, key) => ({ type, props, key });
      const runtime = Object.freeze({ jsx, jsxs: jsx });
      let pending = false;
      const setPending = (next) => { pending = next; };
      const trackerReact = { ...React, useState: () => [pending, setPending] };
      chunks.push([[], {
        tracker(module, exports, require) {
          const runtime = require("jsx");
          require("react");
          function XNewPostsToast() { return "x_new_posts"; }
          exports.layout = (visible, click, Toast = XNewPostsToast) => runtime.jsxs("div", {
            children: [runtime.jsx(Toast, { visible, onClick: click }), "native-list"],
          }, "tracker");
        },
      }]);
      const tracker = { exports: {} };
      modules.tracker(tracker, tracker.exports, (id) => id === "jsx" ? runtime : trackerReact);
      assert.equal(tracker.exports.layout(false, onClick, () => "other").type, "div");
      return (nativeVisible = false) => {
        const frame = tracker.exports.layout(nativeVisible, onClick);
        assert.equal(frame.props.key, "tracker");
        const provider = frame.type(frame.props);
        reportPending = provider.props.value;
        const [toast, list] = provider.children[0].props.children;
        assert.equal(list, "native-list");
        assert.equal(toast.props.onClick, onClick);
        return toast.props;
      };
    },
    setMessages(messages, mixed) {
      if (mixed !== undefined) dataset.unisignalMixed = mixed ? "1" : "0";
      dataset.unisignalMessages = JSON.stringify(messages);
      handlers.get("unisignal:sync-messages")();
      assert.equal(dataset.unisignalMessages, undefined);
      assert.equal(dataset.unisignalMixed, undefined);
    },
    render(items = []) {
      stateIndex = 0;
      effectIndex = 0;
      const wrapper = module.exports.List.type.render({ ...nativeProps, data: items }, null);
      let tree = wrapper.type(wrapper.props);
      if (typeof tree.type === "function") tree = tree.type(tree.props);
      lastListProps = tree.children[0].props;
      return lastListProps;
    },
    scrollToTop() {
      // 真实 GMGN sO.w 在 data 为空时卸载 Virtuoso，scrollToTop 不会派发滚动事件。
      if (lastListProps?.data.length > 0) {
        lastListProps.onScroll?.({ currentTarget: { scrollTop: 0 } });
      }
    },
  };
}

const native = (id, timestamp) => ({ id, tw_timestamp: String(timestamp), tw_type: "tweet" });

test("Rspack entry routing and lazy tracker preserve prepared tweets and pinned order", () => {
  const bridge = setup(true, { ids: new Set(["pin"]) }, true);
  const path = "/bsc/token/0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
  assert.equal(bridge.navigate("/bsc/token/invalid"), "/");
  assert.equal(bridge.navigate(path), path);
  const items = ["pin", "new", "old"].map((id, index) => ({
    itemKey: id, event: native(id, [50, 300, 100][index]), videoTargets: [],
  }));
  bridge.setMessages([{ key: "1:2", timestamp: 200 }]);
  const props = bridge.render(items);
  assert.equal(props.data[0].item, items[0]);
  assert.equal(props.data[1].item, items[1]);
  assert.equal(props.data[2].message.key, "1:2");
  assert.equal(props.itemKey(props.data[3]), "old");
  assert.equal(props.renderItem(props.data[3]).item, items[2]);
});

test("merged list sorts by time while preserving native objects, keys and render indexes", () => {
  const bridge = setup();
  const items = [native("new", 300), native("old", 100)];
  bridge.setMessages([{ key: "1:2", timestamp: 200 }]);
  const props = bridge.render(items);
  assert.equal(props.data.length, 3);
  assert.equal(props.data[0].item, items[0]);
  assert.equal(props.data[2].item, items[1]);
  assert.equal(props.itemKey(props.data[1]), "unisignal:1:2");
  assert.equal(props.itemKey(props.data[2]), "old_tweet_100");
  assert.deepEqual(props.renderItem(props.data[2]), { item: items[1], index: 1 });
  assert.equal(props.renderItem(props.data[1]).type, "unisignal-telegram-feed");
  assert.equal(items.length, 2);
});

test("complete snapshots replace edited rows and remove deleted or disabled channel rows", () => {
  const bridge = setup();
  bridge.setMessages([{ key: "1:2", timestamp: 100 }, { key: "3:2", timestamp: 150 }]);
  assert.equal(bridge.render().data.length, 2);
  bridge.setMessages([{ key: "1:2", timestamp: 200 }]);
  const props = bridge.render();
  assert.equal(props.data.length, 1);
  assert.equal(props.data[0].message.timestamp, 200);
  assert.equal(props.itemKey(props.data[0]), "unisignal:1:2");
  assert.ok(bridge.subscribers.has("updated"));
});

test("switching to floating restores native data and switching back does not duplicate rows", () => {
  const bridge = setup();
  const items = [native("native", 100)];
  const snapshot = [{ key: "legacy:123", timestamp: 200 }];
  bridge.setMessages(snapshot);
  assert.equal(bridge.render(items).data.length, 2);
  bridge.setMessages([]);
  assert.equal(bridge.render(items).data, items);
  bridge.setMessages(snapshot);
  bridge.setMessages(snapshot);
  assert.equal(bridge.render(items).data.length, 2);
});

test("invalid page bridge payload does not replace the last valid snapshot", () => {
  const bridge = setup();
  bridge.setMessages([{ key: "1:2", timestamp: 200 }]);
  for (const payload of [null, {}, [null], [{ key: "bad", timestamp: null }]]) {
    bridge.setMessages(payload);
    assert.equal(bridge.render().data[0].message.key, "1:2");
  }
});

test("reading pauses new rows until top, while edits and removals still apply", () => {
  const bridge = setup();
  bridge.setMessages([{ key: "1:1", timestamp: 100 }, { key: "1:2", timestamp: 200 }]);
  bridge.render().onScroll({ currentTarget: { scrollTop: 1000 } });
  bridge.setMessages([{ key: "1:2", timestamp: 250 }, { key: "1:3", timestamp: 300 }]);
  let props = bridge.render();
  assert.equal(props.data.length, 1);
  assert.equal(props.data[0].message.key, "1:2");
  assert.equal(props.data[0].message.timestamp, 250);
  props.onScroll({ currentTarget: { scrollTop: 0 } });
  props = bridge.render();
  assert.equal(props.data.length, 2);
  assert.equal(props.data[0].message.key, "1:3");
});

test("paused Telegram rows reuse the native new-posts toast and its scroll-to-top action", () => {
  const bridge = setup();
  const scroll = (scrollTop) => bridge.render().onScroll({ currentTarget: { scrollTop } });
  const toast = bridge.mountTracker(() => bridge.scrollToTop());
  assert.equal(toast().visible, false);
  const first = { key: "1:1", timestamp: 100 };
  const next = { key: "1:2", timestamp: 200 };
  bridge.setMessages([first]);
  scroll(120);
  bridge.setMessages([{ ...first, timestamp: 150 }]);
  bridge.render();
  assert.equal(toast().visible, false);
  bridge.setMessages([first, next]);
  assert.equal(bridge.render().data.length, 1);
  assert.equal(toast().visible, true);
  assert.equal(toast(true).visible, true);
  toast().onClick();
  assert.equal(bridge.render().data[0].message.key, next.key);
  assert.equal(toast().visible, false);
});

test("pending rows surface without toast deadlock when all readable rows vanish and native list is empty", () => {
  const bridge = setup();
  const toast = bridge.mountTracker(() => bridge.scrollToTop());
  toast();
  const first = { key: "1:1", timestamp: 100 };
  const next = { key: "2:1", timestamp: 200 };
  const later = { key: "2:2", timestamp: 300 };
  bridge.setMessages([first]);
  bridge.render().onScroll({ currentTarget: { scrollTop: 300 } });
  bridge.setMessages([first, next]);
  assert.equal(bridge.render().data.length, 1);
  assert.equal(toast().visible, true);

  // 旧可读行全部被删除或因频道过滤消失且无原生推文时，自动解除暂停并显示新消息。
  bridge.setMessages([next]);
  let props = bridge.render();
  assert.equal(props.data.length, 1);
  assert.equal(props.data[0].message.key, next.key);
  assert.equal(toast().visible, false);

  // 状态已归一化为顶部，未再次滚动前的新消息及后续恢复的原生推文都不会重新激活旧暂停集合。
  bridge.setMessages([next, later]);
  props = bridge.render([native("t1", 150)]);
  assert.equal(props.data.length, 3);
  assert.equal(props.data[0].message.key, later.key);
  assert.equal(toast().visible, false);
});

test("first Telegram message pauses while reading native tweets, and floating mode clears pause even from empty snapshot", () => {
  const bridge = setup();
  const tweets = [native("t1", 150)];
  const toast = bridge.mountTracker(() => bridge.scrollToTop());
  toast();

  // 尚无 Telegram 历史消息时向下阅读原生推文，首条到达的 Telegram 消息仍应暂停并触发提示。
  bridge.render(tweets).onScroll({ currentTarget: { scrollTop: 400 } });
  bridge.render(tweets);
  const first = { key: "1:1", timestamp: 200 };
  const second = { key: "1:2", timestamp: 300 };
  bridge.setMessages([first]);
  assert.equal(bridge.render(tweets).data, tweets);
  assert.equal(toast().visible, true);

  // 切换到悬浮模式会同步 mixed=0 与空数组，悬浮期间继续滚动原生推文不应建立暂停集合。
  bridge.setMessages([], false);
  assert.equal(bridge.render(tweets).data, tweets);
  assert.equal(toast().visible, false);
  bridge.render(tweets).onScroll({ currentTarget: { scrollTop: 600 } });
  bridge.render(tweets);

  bridge.setMessages([first, second], true);
  assert.equal(bridge.render(tweets).data.length, 3);
  assert.equal(toast().visible, false);
});

test("clearing hidden messages never dismisses a native tweet notification", () => {
  const bridge = setup();
  const toast = bridge.mountTracker(() => {});
  const first = { key: "1:1", timestamp: 100 };
  const next = { key: "1:2", timestamp: 200 };
  assert.equal(toast(true).visible, true);
  bridge.setMessages([first]);
  bridge.render().onScroll({ currentTarget: { scrollTop: 500 } });
  for (const remaining of [[first], []]) {
    bridge.setMessages([first, next]);
    bridge.render();
    assert.equal(toast().visible, true);
    bridge.setMessages(remaining);
    bridge.render();
    assert.equal(toast(true).visible, true);
    assert.equal(toast().visible, false);
  }
});

test("lists outside the monitor retain their original data", () => {
  const bridge = setup(false);
  const items = [native("unrelated", 100)];
  bridge.setMessages([{ key: "1:2", timestamp: 200 }]);
  const props = bridge.render(items);
  assert.equal(props.data, items);
  assert.deepEqual(props.renderItem(items[0], 0), { item: items[0], index: 0 });
});

test("pin hook discovered after the list module controls mixed rows and reacts to cancellation", () => {
  const pinState = { ids: new Set(["pin"]) };
  const bridge = setup(true, pinState);
  const items = [native("pin", 100), native("ordinary", 300)];
  bridge.setMessages([{ key: "1:2", timestamp: 400 }]);
  let props = bridge.render(items);
  assert.equal(props.data[0].item, items[0]);
  assert.equal(props.data[1].message.key, "1:2");
  pinState.ids.clear();
  props = bridge.render(items);
  assert.equal(props.data[0].message.key, "1:2");
  assert.equal(props.data[2].item, items[0]);
  bridge.setMessages([]);
  assert.equal(bridge.render(items).data, items);
});
