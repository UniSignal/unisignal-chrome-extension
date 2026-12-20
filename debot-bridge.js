(() => {
  const MONITOR_SELECTOR = '[data-twitter-copyable-content="true"]';
  const TOKEN_PATH = /^\/token\/[a-z0-9_-]+\/0x[0-9a-f]{40}$/i;
  const UNISIGNAL_ROW = Symbol("unisignalRow");
  const REACT_ELEMENT_FALLBACK = Symbol.for("react.element");
  const REACT_TRANSITIONAL_ELEMENT = Symbol.for("react.transitional.element");

  const wrappedTypes = new WeakSet();
  const wrappedCallbacks = new WeakSet();
  const entriesByRef = new WeakMap();
  const instances = new Map();
  let fallbackEntry = null;

  let reactElementType = REACT_ELEMENT_FALLBACK;
  let messages = [];
  let mixedEnabled = true;
  let signature = "1:[]";
  let scanScheduled = false;

  document.addEventListener("unisignal:navigate", () => {
    const path = document.documentElement.dataset.unisignalNavigate;
    delete document.documentElement.dataset.unisignalNavigate;
    if (!TOKEN_PATH.test(path || "") || location.pathname === path) return;

    // Reuse DeBot's React Router navigator so navigation preserves the page and feed.
    for (const link of document.querySelectorAll('a[href^="/"]')) {
      const fiberKey = Object.keys(link).find((key) => key.startsWith("__reactFiber$"));
      for (let fiber = link[fiberKey]; fiber; fiber = fiber.return) {
        const navigator = fiber.memoizedProps?.value?.navigator;
        if (typeof navigator?.push === "function") {
          navigator.push(path);
          return;
        }
      }
    }
    console.warn(`UniSignal: ${location.hostname} 路由尚未就绪，无法打开代币页面`);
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
      scanContainers(false);
      syncAllInstances();
    } catch {
      return;
    }
  });

  function isUniSignalRow(row) {
    return Boolean(row && row[UNISIGNAL_ROW]);
  }

  function isDeBotTweetItem(item) {
    if (!item || typeof item !== "object" || isUniSignalRow(item)) return false;
    return (
      typeof item.doc_id === "string" ||
      typeof item.index_time === "string" ||
      typeof item.publish_timestamp === "number" ||
      typeof item.tweet?.tweet_id === "string" ||
      typeof item.tweet_id === "string"
    );
  }

  function isTwitterMonitorProps(props) {
    if (!props || !Array.isArray(props.data) || typeof props.itemContent !== "function") {
      return false;
    }
    if (typeof props.computeItemKey === "function" && String(props.computeItemKey).includes("doc_id")) {
      return true;
    }
    return props.data.some(isDeBotTweetItem);
  }

  function isVirtuosoRealm(value) {
    return Boolean(
      value &&
      typeof value === "object" &&
      typeof value.data === "function" &&
      typeof value.itemContent === "function" &&
      typeof value.computeItemKey === "function",
    );
  }

  function getNativeTimestamp(item) {
    if (!item || typeof item !== "object") return 0;
    for (const value of [
      item.index_time,
      item.publish_timestamp,
      item.tweet_time,
      item.created_at,
    ]) {
      if (typeof value === "number" && Number.isFinite(value)) {
        return value >= 1e12 ? value : value * 1000;
      }
      if (typeof value === "string" && value.trim()) {
        const numeric = Number(value);
        if (Number.isFinite(numeric)) {
          return numeric >= 1e12 ? numeric : numeric * 1000;
        }
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return 0;
  }

  function getActiveMessages(entry) {
    if (!mixedEnabled || messages.length === 0) {
      if (!mixedEnabled || !entry.nativeProps?.data?.length) entry.readingKeys = null;
      return [];
    }
    if (!entry.readingKeys) return messages;
    const active = messages.filter((message) => entry.readingKeys.has(message.key));
    if (active.length === 0 && !entry.nativeProps?.data?.length) {
      entry.readingKeys = null;
      return messages;
    }
    return active;
  }

  function mergeMessages(nativeItems, telegramMessages) {
    const cleanNative = Array.isArray(nativeItems)
      ? nativeItems.filter((item) => !isUniSignalRow(item))
      : [];
    if (telegramMessages.length === 0) return cleanNative;

    const merged = cleanNative.map((item, order) => ({
      item,
      timestamp: getNativeTimestamp(item),
      order,
    }));
    telegramMessages.forEach((message, index) => {
      merged.push({
        item: { [UNISIGNAL_ROW]: true, message },
        timestamp: message.timestamp,
        order: cleanNative.length + index,
      });
    });
    merged.sort((a, b) => (b.timestamp - a.timestamp) || (a.order - b.order));
    return merged.map((entry) => entry.item);
  }

  function mountCard(element) {
    if (element) element.dispatchEvent(new Event("unisignal:render-row", { bubbles: true }));
  }

  function createTelegramRowElement(key) {
    const props = { "data-unisignal-key": key };
    if (reactElementType === REACT_TRANSITIONAL_ELEMENT) {
      props.ref = mountCard;
      return {
        $$typeof: reactElementType,
        type: "unisignal-telegram-feed",
        key: null,
        props,
        _owner: null,
      };
    }
    return {
      $$typeof: reactElementType,
      type: "unisignal-telegram-feed",
      key: null,
      ref: mountCard,
      props,
      _owner: null,
    };
  }

  function createEntry(container = null) {
    return {
      container,
      scroller: null,
      scrollerController: null,
      realm: null,
      nativeProps: null,
      isHovered: false,
      atTop: true,
      readingKeys: null,
    };
  }

  function updatePauseState(entry, pushOnResume = true) {
    if (!mixedEnabled) {
      entry.readingKeys = null;
      return;
    }
    const paused = entry.isHovered || !entry.atTop;
    if (paused) {
      const hasReadableList = messages.length > 0 || Boolean(entry.nativeProps?.data?.length);
      if (!entry.readingKeys && hasReadableList) {
        entry.readingKeys = new Set(messages.map((message) => message.key));
      }
      return;
    }
    if (entry.readingKeys) {
      entry.readingKeys = null;
      if (pushOnResume) pushToRealm(entry);
    }
  }

  function bindScroller(entry, scroller) {
    if (!scroller || entry.scroller === scroller) return;
    entry.scrollerController?.abort();
    entry.scrollerController = null;
    entry.scroller = scroller;
    if (typeof scroller.addEventListener !== "function") return;

    const controller = new AbortController();
    entry.scrollerController = controller;
    const options = { signal: controller.signal, passive: true };
    const readAtTop = () => {
      const threshold = Number(entry.nativeProps?.atTopThreshold) || 0;
      return (scroller.scrollTop ?? 0) <= threshold;
    };

    scroller.addEventListener("mouseenter", () => {
      if (entry.isHovered) return;
      entry.isHovered = true;
      updatePauseState(entry);
    }, options);
    scroller.addEventListener("mouseleave", () => {
      if (!entry.isHovered) return;
      entry.isHovered = false;
      updatePauseState(entry);
    }, options);
    scroller.addEventListener("scroll", () => {
      const nextAtTop = readAtTop();
      if (entry.atTop === nextAtTop) return;
      entry.atTop = nextAtTop;
      updatePauseState(entry);
    }, options);

    entry.isHovered = Boolean(scroller.matches?.(":hover"));
    if (typeof scroller.scrollTop === "number") {
      entry.atTop = readAtTop();
    }
    updatePauseState(entry, false);
  }

  function attachRealm(entry, realm) {
    if (entry.realm && entry.realm !== realm) {
      instances.delete(entry.realm);
      entry.scrollerController?.abort();
      entry.scrollerController = null;
      entry.scroller = null;
      entry.isHovered = false;
      entry.atTop = true;
      entry.readingKeys = null;
    }
    const existing = instances.get(realm);
    if (existing && existing !== entry) {
      entry.container = entry.container || existing.container;
      if (!entry.scroller && existing.scroller) {
        bindScroller(entry, existing.scroller);
      }
      existing.scrollerController?.abort();
      existing.scrollerController = null;
    }
    entry.realm = realm;
    instances.set(realm, entry);
  }

  function isEntryDisconnected(realm, entry) {
    return (
      entry.realm !== realm ||
      Boolean(entry.container && !entry.container.isConnected) ||
      Boolean(entry.scroller && !entry.scroller.isConnected)
    );
  }

  function buildMixedProps(entry, nativeProps) {
    const activeMessages = getActiveMessages(entry);
    const hasMixed = activeMessages.length > 0;

    const onMouseEnter = (event) => {
      entry.isHovered = true;
      updatePauseState(entry);
      return nativeProps.onMouseEnter?.(event);
    };
    const onMouseLeave = (event) => {
      entry.isHovered = false;
      updatePauseState(entry);
      return nativeProps.onMouseLeave?.(event);
    };
    const atTopStateChange = (nextAtTop) => {
      entry.atTop = Boolean(nextAtTop);
      updatePauseState(entry);
      return nativeProps.atTopStateChange?.(nextAtTop);
    };
    wrappedCallbacks.add(onMouseEnter);
    wrappedCallbacks.add(onMouseLeave);
    wrappedCallbacks.add(atTopStateChange);

    if (!hasMixed) {
      return {
        ...nativeProps,
        onMouseEnter,
        onMouseLeave,
        atTopStateChange,
      };
    }

    const data = mergeMessages(nativeProps.data, activeMessages);
    const itemContent = (index, row, context) => {
      if (isUniSignalRow(row)) return createTelegramRowElement(row.message.key);
      return nativeProps.itemContent(index, row, context);
    };
    const computeItemKey = (index, row, context) => {
      if (isUniSignalRow(row)) return `unisignal:${row.message.key}`;
      return typeof nativeProps.computeItemKey === "function"
        ? nativeProps.computeItemKey(index, row, context)
        : index;
    };
    wrappedCallbacks.add(itemContent);
    wrappedCallbacks.add(computeItemKey);

    return {
      ...nativeProps,
      data,
      itemContent,
      computeItemKey,
      onMouseEnter,
      onMouseLeave,
      atTopStateChange,
    };
  }

  function captureNativeProps(entry, props) {
    const previous = entry.nativeProps || {};
    const nextData = Array.isArray(props.data)
      ? props.data.filter((item) => !isUniSignalRow(item))
      : previous.data || [];
    entry.nativeProps = {
      ...props,
      data: nextData,
      itemContent: wrappedCallbacks.has(props.itemContent)
        ? previous.itemContent
        : props.itemContent,
      computeItemKey: wrappedCallbacks.has(props.computeItemKey)
        ? previous.computeItemKey
        : props.computeItemKey,
      onMouseEnter: wrappedCallbacks.has(props.onMouseEnter)
        ? previous.onMouseEnter
        : props.onMouseEnter,
      onMouseLeave: wrappedCallbacks.has(props.onMouseLeave)
        ? previous.onMouseLeave
        : props.onMouseLeave,
      atTopStateChange: wrappedCallbacks.has(props.atTopStateChange)
        ? previous.atTopStateChange
        : props.atTopStateChange,
    };
  }

  function pushToRealm(entry) {
    const { realm, nativeProps } = entry;
    if (!isVirtuosoRealm(realm) || !nativeProps || typeof nativeProps.itemContent !== "function") {
      return;
    }

    const mixed = buildMixedProps(entry, nativeProps);
    if (typeof realm.propsReady === "function") realm.propsReady(0, false);
    if (typeof mixed.computeItemKey === "function") realm.computeItemKey(0, mixed.computeItemKey);
    realm.itemContent(0, mixed.itemContent);
    realm.data(0, mixed.data);
    if (typeof realm.propsReady === "function") realm.propsReady(0, true);
  }

  function syncAllInstances() {
    for (const [realm, entry] of instances) {
      if (isEntryDisconnected(realm, entry)) {
        entry.scrollerController?.abort();
        instances.delete(realm);
        continue;
      }
      pushToRealm(entry);
    }
  }

  function getOrCreateEntryForRef(ref) {
    if (ref && (typeof ref === "object" || typeof ref === "function")) {
      let entry = entriesByRef.get(ref);
      if (!entry) {
        entry = createEntry();
        entriesByRef.set(ref, entry);
      }
      return entry;
    }
    if (!fallbackEntry) fallbackEntry = createEntry();
    return fallbackEntry;
  }

  function installVirtuosoWrapper(virtuosoType) {
    if (!virtuosoType || typeof virtuosoType.render !== "function" || wrappedTypes.has(virtuosoType)) {
      return;
    }
    const originalRender = virtuosoType.render;
    wrappedTypes.add(virtuosoType);

    virtuosoType.render = function (props, ref) {
      if (!isTwitterMonitorProps(props)) {
        return originalRender.call(this, props, ref);
      }

      const entry = getOrCreateEntryForRef(ref);
      const element = (() => {
        captureNativeProps(entry, props);
        const mixed = buildMixedProps(entry, entry.nativeProps);
        return originalRender.call(this, mixed, ref);
      })();
      if (element?.$$typeof) reactElementType = element.$$typeof;

      const realm = element?.props?.value;
      if (isVirtuosoRealm(realm)) {
        const realmChanged = Boolean(entry.realm && entry.realm !== realm);
        attachRealm(entry, realm);
        if (realmChanged && messages.length > 0 && mixedEnabled) {
          pushToRealm(entry);
        }
      }

      return element;
    };
  }

  function getFiberFromElement(element) {
    if (!element) return null;
    const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
    return key ? element[key] : null;
  }

  function findVirtuosoFiber(container) {
    const candidates = [
      container.querySelector("[data-virtuoso-scroller]"),
      container.firstElementChild,
      container,
    ].filter(Boolean);

    for (const node of candidates) {
      for (let fiber = getFiberFromElement(node); fiber; fiber = fiber.return) {
        const type = fiber.type;
        const props = fiber.memoizedProps;
        const realm = fiber.child?.memoizedProps?.value;
        if (
          typeof type?.render === "function" &&
          props &&
          Array.isArray(props.data) &&
          typeof props.itemContent === "function" &&
          isVirtuosoRealm(realm)
        ) {
          return { fiber, realm };
        }
      }
    }
    return null;
  }

  function scanContainers(pushNew = true) {
    for (const [realm, entry] of instances) {
      if (isEntryDisconnected(realm, entry)) {
        entry.scrollerController?.abort();
        instances.delete(realm);
      }
    }

    const containers = document.querySelectorAll(MONITOR_SELECTOR);
    for (const container of containers) {
      const scroller = container.querySelector("[data-virtuoso-scroller]");
      let activeForScroller = false;
      if (scroller) {
        for (const [realm, existing] of instances) {
          if (existing.realm === realm && existing.container === container &&
              existing.scroller === scroller && existing.nativeProps) {
            activeForScroller = true;
            break;
          }
        }
      }
      if (activeForScroller) continue;

      const found = findVirtuosoFiber(container);
      if (!found) continue;

      const { fiber, realm } = found;
      const childType = fiber.child?.memoizedProps?.children?.$$typeof;
      if (childType === REACT_ELEMENT_FALLBACK || childType === REACT_TRANSITIONAL_ELEMENT) {
        reactElementType = childType;
      }
      installVirtuosoWrapper(fiber.type);

      let entry = instances.get(realm);
      const isNew = !entry;
      if (!entry) {
        entry = fiber.ref ? getOrCreateEntryForRef(fiber.ref) : createEntry(container);
      }
      entry.container = container;
      if (fiber.ref && (typeof fiber.ref === "object" || typeof fiber.ref === "function")) {
        entriesByRef.set(fiber.ref, entry);
      }
      attachRealm(entry, realm);
      if (isNew || !entry.nativeProps) {
        captureNativeProps(entry, fiber.memoizedProps);
      }
      bindScroller(entry, scroller);
      if (pushNew && isNew && messages.length > 0 && mixedEnabled) {
        pushToRealm(entry);
      }
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    queueMicrotask(() => {
      scanScheduled = false;
      scanContainers();
    });
  }

  function startObserver() {
    if (!document.documentElement) return;
    new MutationObserver(scheduleScan).observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    scanContainers();
  }

  if (document.documentElement) startObserver();
  else document.addEventListener("DOMContentLoaded", startObserver, { once: true });
})();
