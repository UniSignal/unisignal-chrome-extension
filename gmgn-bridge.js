(() => {
  const pageParams = new URLSearchParams(location.search);
  const MONITOR_SELECTOR =
    pageParams.get("popout") === "true" && pageParams.get("target") === "xTracker"
      ? '[data-testid="x-tracker-root"]'
      : '[data-id="KEY_X_SNIPER_RND_V1"], [data-testid="x-tracker-root"]';
  const GMGN_TOKEN_PATH = /^\/[a-z0-9_-]+\/token\/0x[0-9a-f]{40}$/i;
  const listeners = new Set();
  const wrappedFactories = new WeakSet();
  let messages = [];
  let mixedEnabled = true;
  let signature = "1:[]";
  let usePinnedTweets;
  let PendingContext;
  let navigate = (path) => window.next.router.push(path);

  document.addEventListener("unisignal:navigate", () => {
    const path = document.documentElement.dataset.unisignalNavigate;
    delete document.documentElement.dataset.unisignalNavigate;
    if (!GMGN_TOKEN_PATH.test(path || "") || location.pathname === path) return;

    navigate(path);
  });

  document.addEventListener("unisignal:sync-messages", () => {
    const serialized = document.documentElement.dataset.unisignalMessages;
    const rawMixed = document.documentElement.dataset.unisignalMixed;
    delete document.documentElement.dataset.unisignalMessages;
    delete document.documentElement.dataset.unisignalMixed;
    const nextMixed = rawMixed === undefined ? true : rawMixed === "1";
    const nextSignature = `${nextMixed ? "1" : "0"}:${serialized}`;
    if (!serialized || nextSignature === signature) return;

    try {
      const next = JSON.parse(serialized);
      if (!Array.isArray(next) || !next.every((item) =>
        typeof item?.key === "string" && Number.isFinite(item.timestamp)
      )) return;
      messages = next;
      mixedEnabled = nextMixed;
      signature = nextSignature;
      for (const listener of listeners) listener();
    } catch {
      return;
    }
  });

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function mergeMessages(nativeItems, telegramMessages, isPinnedTweet) {
    const pinned = [];
    const items = [];
    nativeItems.forEach((item, index) => {
      // 新版预处理行把推文放在 event 中，渲染和取 key 仍需传回原行。
      const tweet = item.event ?? item;
      const target = isPinnedTweet?.(tweet.id, tweet.tw_type) ? pinned : items;
      target.push({ item, index, timestamp: Number(tweet.tw_timestamp) });
    });
    for (const message of telegramMessages) {
      items.push({ message, timestamp: message.timestamp });
    }
    items.sort((a, b) => b.timestamp - a.timestamp);
    return pinned.concat(items);
  }

  function installListRenderer(exports, React) {
    if (!React) return;
    for (const component of Object.values(exports)) {
      const forwardRef = component?.type;
      if (typeof forwardRef?.render !== "function") continue;
      const originalRender = forwardRef.render;
      const OriginalList = React.forwardRef(originalRender);

      function PinAwareMixedList(props) {
        const { isPinnedTweet } = usePinnedTweets();
        return React.createElement(MixedList, { ...props, isPinnedTweet });
      }

      function MixedList({ nativeProps, nativeRef, isPinnedTweet }) {
        const host = React.useRef(null);
        const setPending = React.useContext(PendingContext);
        const [inMonitor, setInMonitor] = React.useState(false);
        const [readingKeys, setReadingKeys] = React.useState(null);
        const snapshot = React.useSyncExternalStore(subscribe, () => messages, () => messages);
        const isMixed = React.useSyncExternalStore(subscribe, () => mixedEnabled, () => mixedEnabled);
        React.useLayoutEffect(() => {
          setInMonitor(Boolean(host.current?.closest(MONITOR_SELECTOR)));
        }, []);
        const canKeepReading = isMixed && Boolean(readingKeys) &&
          (nativeProps.data.length > 0 || snapshot.some((message) => readingKeys.has(message.key)));
        React.useLayoutEffect(() => {
          if (readingKeys && !canKeepReading) setReadingKeys(null);
        }, [readingKeys, canKeepReading]);
        const onScroll = React.useCallback((event) => {
          const reading = isMixed && event.currentTarget.scrollTop > 0;
          // 与原生推文一致：阅读中暂停新增，回到顶部再显示；编辑和删除仍立即生效。
          setReadingKeys((current) => reading
            ? current || new Set(snapshot.map((message) => message.key))
            : null);
          nativeProps.onScroll?.(event);
        }, [isMixed, snapshot, nativeProps.onScroll]);
        const activeMessages = React.useMemo(() => inMonitor && isMixed
          ? (canKeepReading ? snapshot.filter((message) => readingKeys.has(message.key)) : snapshot)
          : [], [snapshot, inMonitor, isMixed, canKeepReading, readingKeys]);
        const hasPending = inMonitor && isMixed && activeMessages.length < snapshot.length;
        React.useLayoutEffect(() => {
          if (!setPending || !hasPending) return;
          setPending(true);
          return () => setPending(false);
        }, [setPending, hasPending]);
        const rows = React.useMemo(
          () => mergeMessages(nativeProps.data, activeMessages, isPinnedTweet),
          [nativeProps.data, activeMessages, isPinnedTweet],
        );
        const mountCard = React.useCallback((element) => {
          if (element) element.dispatchEvent(new Event("unisignal:render-row", { bubbles: true }));
        }, []);
        const renderItem = React.useCallback((row) => {
          if (!row.message) return nativeProps.renderItem(row.item, row.index);
          return React.createElement("unisignal-telegram-feed", {
            "data-unisignal-key": row.message.key,
            ref: mountCard,
          });
        }, [nativeProps.renderItem, mountCard]);
        const itemKey = React.useCallback((row) => row.message
          ? `unisignal:${row.message.key}`
          : nativeProps.itemKey(row.item, row.index), [nativeProps.itemKey]);
        return React.createElement("div", {
          ref: host,
          style: { height: "100%", minHeight: 0 },
          "data-unisignal-mixed-active": activeMessages.length > 0 ? "" : undefined,
        }, React.createElement(OriginalList, {
          ...nativeProps,
          ref: nativeRef,
          onScroll: inMonitor ? onScroll : nativeProps.onScroll,
          ...(activeMessages.length > 0 ? { data: rows, renderItem, itemKey } : {}),
        }));
      }

      // 在首次挂载前包装组件，原组件仍独立持有自己的 hooks 和虚拟列表状态。
      forwardRef.render = function (props, ref) {
        const keySource = String(props.itemKey);
        const isTwitterList = keySource.includes("tw_timestamp") && keySource.includes("tw_type");
        return isTwitterList
          ? React.createElement(usePinnedTweets ? PinAwareMixedList : MixedList, { nativeProps: props, nativeRef: ref })
          : React.createElement(OriginalList, { ...props, ref });
      };
    }
  }

  // 提示与列表是同一面板下的兄弟节点。只补充 visible，点击、恢复更新和滚动仍交给 GMGN。
  function installNewPostsToast(React, runtime) {
    function TrackerPanel({ panel }) {
      const [pending, setPending] = React.useState(false);
      const [toast, ...rest] = panel.props.children;
      const content = pending && !toast.props.visible
        ? React.cloneElement(panel, { children: [React.cloneElement(toast, { visible: true }), ...rest] })
        : panel;
      return React.createElement(PendingContext.Provider, { value: setPending }, content);
    }

    const { jsxs } = runtime;
    runtime.jsxs = (type, props, key) => {
      const panel = jsxs(type, props, key);
      const toast = props.children?.[0];
      if (type !== "div" || typeof toast?.props?.visible !== "boolean" ||
          typeof toast.props.onClick !== "function" || typeof toast.type !== "function" ||
          !String(toast.type).includes("x_new_posts")) return panel;
      return React.createElement(TrackerPanel, { key, panel });
    };
  }

  function wrapModules(modules) {
    for (const [id, factory] of Object.entries(modules)) {
      if (typeof factory !== "function" || wrappedFactories.has(factory)) continue;
      const source = String(factory);
      const isRouterModule = source.includes(".acquireOverlayHistory(") && source.includes(".subscribeNavigation(");
      const isListModule = source.includes("gmgn-vlist-item") && source.includes("renderItem");
      const isPinModule = source.includes("pinnedTweets:") && source.includes("sortTweetsWithPinned:");
      const isTrackerModule = source.includes("XNewPostsToast") && source.includes("x_new_posts");
      if (!isRouterModule && !isListModule && !isPinModule && !isTrackerModule) continue;
      const wrapped = function (module, exports, require) {
        if (isRouterModule) {
          factory.call(this, module, exports, require);
          navigate = Object.values(module.exports).find((fn) => typeof fn === "function" && String(fn).includes(".navigate("));
          return;
        }
        let React;
        let trackerRuntime;
        const trackedRequire = new Proxy(require, {
          apply(target, thisArg, args) {
            const value = Reflect.apply(target, thisArg, args);
            if (value?.createElement && value?.useSyncExternalStore) React = value;
            // 仅为推特监控模块复制 JSX 运行时，不修改其他模块共用的导出。
            if (isTrackerModule && value?.jsx && value?.jsxs) {
              trackerRuntime = { ...value };
              return trackerRuntime;
            }
            return value;
          },
        });
        factory.call(this, module, exports, trackedRequire);
        if (React && (isListModule || trackerRuntime)) PendingContext ??= React.createContext(null);
        if (React && trackerRuntime) installNewPostsToast(React, trackerRuntime);
        if (isPinModule) {
          // 复用 GMGN 的置顶状态及到期/取消规则，不按时间或 DOM 外观猜测置顶。
          usePinnedTweets = Object.values(module.exports).find((value) =>
            typeof value === "function" && String(value).includes("pinnedTweets:") &&
            String(value).includes("sortTweetsWithPinned:")
          );
        }
        if (isListModule) installListRenderer(module.exports, React);
      };
      wrappedFactories.add(wrapped);
      modules[id] = wrapped;
    }
  }

  // document_start 注册；同时处理首批脚本和切换路由后懒加载的模块。
  function watchChunks(chunks) {
    for (const chunk of chunks) wrapModules(chunk[1]);
    const wrapPush = (nextPush) => function (...entries) {
      for (const chunk of entries) wrapModules(chunk[1]);
      return nextPush.apply(this, entries);
    };
    let push = wrapPush(chunks.push);
    Object.defineProperty(chunks, "push", {
      configurable: true,
      get: () => push,
      set(nextPush) {
        push = wrapPush(nextPush);
      },
    });
  }

  watchChunks(window.webpackChunk_N_E ??= []);
  const rspack = window.rspackChunkgmgn_web ??= [];
  watchChunks(rspack);
  // Rspack 把原生路由和置顶模块内联在入口中，它们不会经过异步 chunk 队列。
  rspack.push([["unisignal"], {}, (require) => wrapModules(require.m)]);

  function addEmptyListStyle() {
    const style = document.createElement("style");
    // GMGN 的空状态在列表外；只在该列表实际包含 Telegram 行时解除遮挡。
    style.textContent = `
      [data-testid="x-tracker-root"] .h-full:has(+ .flex-1 > .absolute.inset-0 > [data-unisignal-mixed-active]) {
        height: auto;
        padding-block: 8px;
      }
      .absolute.inset-0:has(> [data-unisignal-mixed-active]) {
        opacity: 1 !important;
        pointer-events: auto !important;
      }
      .absolute.inset-0:has(> [data-unisignal-mixed-active]) ~ [data-sentry-component="EmptyMessageView"] {
        display: none !important;
      }
    `;
    document.documentElement.append(style);
  }
  if (document.documentElement) addEmptyListStyle();
  else document.addEventListener("DOMContentLoaded", addEmptyListStyle, { once: true });
})();
