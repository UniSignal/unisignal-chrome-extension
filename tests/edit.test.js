const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../gmgn-bridge.js"), "utf8");

function setup(inMonitor = true, pinState) {
  const handlers = new Map();
  const dataset = {};
  const subscribers = new Set();
  const states = [];
  let stateIndex = 0;
  let reportPending = null;
  let clearPending;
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
    useEffect: () => {},
    useLayoutEffect(effect, dependencies) {
      if (!dependencies.length) return; // 监控面板挂载状态由 inMonitor 指定。
      clearPending?.();
      clearPending = effect();
    },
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
  const chunks = context.window.webpackChunk_N_E;
  const modules = {};
  const require = (id) => id === "pins" ? pinState : React;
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
    itemKey: (item) => `${item.id}_${item.tw_type}_${item.tw_timestamp}`,
    renderItem: (item, index) => ({ item, index }),
  };
  return {
    subscribers,
    chunks,
    mountTracker(onClick) {
      const jsx = (type, props, key) => ({ type, props, key });
      const runtime = Object.freeze({ jsx, jsxs: jsx });
      let pending = false;
      const trackerReact = { ...React, useState: () => [pending, (next) => { pending = next; }] };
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
    setMessages(messages) {
      dataset.unisignalMessages = JSON.stringify(messages);
      handlers.get("unisignal:sync-messages")();
      assert.equal(dataset.unisignalMessages, undefined);
    },
    render(items = []) {
      stateIndex = 0;
      const wrapper = module.exports.List.type.render({ ...nativeProps, data: items }, null);
      let tree = wrapper.type(wrapper.props);
      if (typeof tree.type === "function") tree = tree.type(tree.props);
      return tree.children[0].props;
    },
  };
}

const native = (id, timestamp) => ({ id, tw_timestamp: String(timestamp), tw_type: "tweet" });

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
  const toast = bridge.mountTracker(() => scroll(0));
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
