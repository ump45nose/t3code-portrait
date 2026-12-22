import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const PAGE_JS_PATH = new URL("../src/page.js", import.meta.url);
const PAGE_SOURCE = readFileSync(PAGE_JS_PATH, "utf8");

function makeStyle() {
  const map = new Map();
  return {
    setProperty(name, value) {
      map.set(name, String(value));
    },
    getPropertyValue(name) {
      return map.get(name) ?? "";
    },
    removeProperty(name) {
      map.delete(name);
    },
    _map: map,
  };
}

function makeDataset(el) {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        const attr = "data-" + prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
        return el.getAttribute(attr) ?? undefined;
      },
      set(_target, prop, value) {
        const attr = "data-" + prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
        el.setAttribute(attr, String(value));
        return true;
      },
    },
  );
}

// Minimal CSS selector matcher covering the selectors used by src/page.js.
function splitTopLevel(str, sep) {
  const out = [];
  let cur = "";
  let depthParen = 0;
  let depthBracket = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket--;
    if (depthParen === 0 && depthBracket === 0 && ch === sep) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function matchesSimple(el, sel, scope) {
  let rest = sel.trim();
  if (!rest) return false;
  if (rest === ":scope") return el === scope;
  const tagMatch = /^[a-zA-Z0-9-]+/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith(":scope")) {
      if (el !== scope) return false;
      rest = rest.slice(6);
      continue;
    }
    if (rest.startsWith("#")) {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith(".")) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith(":not(")) {
      let depth = 0;
      let end = -1;
      for (let i = 4; i < rest.length; i++) {
        if (rest[i] === "(") depth++;
        else if (rest[i] === ")") {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      const inner = rest.slice(5, end);
      if (matchesSelector(el, inner, scope)) return false;
      rest = rest.slice(end + 1);
      continue;
    }
    if (rest.startsWith("[")) {
      const end = rest.indexOf("]");
      const body = rest.slice(1, end);
      const opMatch = /^([^=*~|^$]+)(?:(\*?=)"?([^"]*)"?)?$/.exec(body);
      if (!opMatch) return false;
      const [, attr, op, val] = opMatch;
      if (!el.hasAttribute(attr)) return false;
      if (op === "=") {
        if (el.getAttribute(attr) !== val) return false;
      } else if (op === "*=") {
        if (!(el.getAttribute(attr) || "").includes(val)) return false;
      }
      rest = rest.slice(end + 1);
      continue;
    }
    return false;
  }
  return true;
}

function tokenizeCompound(sel) {
  const tokens = [];
  let i = 0;
  const s = sel.trim();
  while (i < s.length) {
    while (i < s.length && s[i] === " ") i++;
    if (i >= s.length) break;
    if (s[i] === ">") {
      tokens.push(">");
      i++;
      continue;
    }
    let start = i;
    let depthParen = 0;
    let depthBracket = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "(") depthParen++;
      else if (ch === ")") depthParen--;
      else if (ch === "[") depthBracket++;
      else if (ch === "]") depthBracket--;
      else if (depthParen === 0 && depthBracket === 0 && (ch === " " || ch === ">")) break;
      i++;
    }
    const part = s.slice(start, i);
    if (tokens.length > 0 && tokens[tokens.length - 1] !== ">") {
      tokens.push(" ");
    }
    tokens.push(part);
  }
  return tokens;
}

function matchesTokens(el, tokens, idx, scope) {
  if (!el) return false;
  if (!matchesSimple(el, tokens[idx], scope)) return false;
  if (idx === 0) return true;
  const comb = tokens[idx - 1];
  if (comb === ">") {
    return matchesTokens(el.parentElement, tokens, idx - 2, scope);
  }
  let cur = el.parentElement;
  while (cur) {
    if (matchesTokens(cur, tokens, idx - 2, scope)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function matchesSelector(el, selector, scope = null) {
  const parts = splitTopLevel(selector, ",");
  for (const part of parts) {
    const tokens = tokenizeCompound(part);
    if (tokens.length > 0 && matchesTokens(el, tokens, tokens.length - 1, scope)) return true;
  }
  return false;
}

class MockElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentElement = null;
    this.attrs = new Map();
    this.style = makeStyle();
    this.listeners = new Map();
    this.textContent = "";
    this.innerHTML = "";
    this.title = "";
    this.type = "";
    this.scrollTop = 0;
    this.offsetHeight = 36;
    this._rectFn = null;
    this.dataset = makeDataset(this);
    this.classList = {
      contains: (cls) => (this.getAttribute("class") || "").split(/\s+/).includes(cls),
      add: (cls) => {
        const set = new Set((this.getAttribute("class") || "").split(/\s+/).filter(Boolean));
        set.add(cls);
        this.setAttribute("class", [...set].join(" "));
      },
      remove: (cls) => {
        const set = new Set((this.getAttribute("class") || "").split(/\s+/).filter(Boolean));
        set.delete(cls);
        this.setAttribute("class", [...set].join(" "));
      },
    };
  }

  get id() {
    return this.getAttribute("id") || "";
  }
  set id(v) {
    this.setAttribute("id", String(v));
  }
  get className() {
    return this.getAttribute("class") || "";
  }
  set className(v) {
    this.setAttribute("class", String(v));
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 ? this.parentElement.children[idx + 1] || null : null;
  }

  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  hasAttribute(name) {
    return this.attrs.has(name);
  }
  removeAttribute(name) {
    this.attrs.delete(name);
  }
  toggleAttribute(name, force) {
    const next = force === undefined ? !this.hasAttribute(name) : !!force;
    if (next) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return next;
  }

  appendChild(child) {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  prepend(child) {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.unshift(child);
    return child;
  }
  insertBefore(child, ref) {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    const idx = this.children.indexOf(ref);
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }
  insertAdjacentElement(pos, child) {
    if (pos === "afterend" && this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (child.parentElement) child.remove();
      child.parentElement = this.parentElement;
      this.parentElement.children.splice(idx + 1, 0, child);
    }
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  querySelectorAll(selector) {
    const res = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector, this)) res.push(child);
        walk(child);
      }
    };
    walk(this);
    return res;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (matchesSelector(cur, selector, null)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  getBoundingClientRect() {
    if (this._rectFn) return this._rectFn();
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev) {
    const event = {
      button: 0,
      buttons: 1,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
      preventDefault() {},
      stopPropagation() {},
      target: this,
      ...ev,
    };
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() {
    return false;
  }
}

function createHarness({
  width = 900,
  height = 1000,
  sidebarState = "expanded",
  panelMode = null, // null | "inline" | "sheet"
  panelMaximized = false,
  panelUnavailable = false,
  savedState = null,
  bridge = undefined, // undefined => no desktopBridge; null => {}; function => setWindowBottomExtension
  zoomFactor = undefined, // number | function | undefined => desktopBridge.getWindowZoomFactor
} = {}) {
  const storage = new Map();
  if (savedState) storage.set("t3portrait:v1", JSON.stringify(savedState));

  const windowListeners = new Map();
  const docListeners = new Map();
  const mqListeners = new Set();
  const moInstances = [];
  const rafQueue = new Map();
  let nextRafId = 1;
  const intervals = new Map();
  let nextIntervalId = 1;

  const doc = {
    hidden: false,
    documentElement: null,
    head: null,
    body: null,
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    querySelector(sel) {
      return doc.documentElement.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };

  const htmlEl = new MockElement("html", doc);
  const headEl = new MockElement("head", doc);
  const bodyEl = new MockElement("body", doc);
  htmlEl.appendChild(headEl);
  htmlEl.appendChild(bodyEl);
  doc.documentElement = htmlEl;
  doc.head = headEl;
  doc.body = bodyEl;

  const desktopBridge =
    bridge === undefined
      ? undefined
      : bridge === null
        ? {}
        : {
            setWindowBottomExtension(extraHeight) {
              return bridge(extraHeight, win);
            },
            ...(zoomFactor !== undefined
              ? {
                  getWindowZoomFactor() {
                    return typeof zoomFactor === "function" ? zoomFactor() : zoomFactor;
                  },
                }
              : {}),
          };

  const win = {
    innerWidth: width,
    innerHeight: height,
    desktopBridge,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const event = {
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: 0,
        clientY: 0,
        preventDefault() {},
        stopPropagation() {},
        ...ev,
      };
      for (const fn of [...(windowListeners.get(event.type) || [])]) fn(event);
    },
    open() {},
  };

  // Build realistic T3 DOM tree
  const wrapper = doc.createElement("div");
  wrapper.setAttribute("data-slot", "sidebar-wrapper");
  bodyEl.appendChild(wrapper);

  const sidebar = doc.createElement("div");
  sidebar.setAttribute("data-slot", "sidebar");
  sidebar.setAttribute("data-state", sidebarState);
  wrapper.appendChild(sidebar);

  const container = doc.createElement("div");
  container.setAttribute("data-slot", "sidebar-container");
  sidebar.appendChild(container);

  const inner = doc.createElement("div");
  inner.setAttribute("data-slot", "sidebar-inner");
  container.appendChild(inner);

  const wrap = doc.createElement("div");
  inner.appendChild(wrap);

  const head = doc.createElement("div");
  const navWrap = doc.createElement("div");
  const navBtn = doc.createElement("button");
  navBtn.setAttribute("data-slot", "button");
  navWrap.appendChild(navBtn);
  head.appendChild(navWrap);
  wrap.appendChild(head);

  const list = doc.createElement("div");
  const viewport = doc.createElement("div");
  viewport.setAttribute("data-slot", "scroll-area-viewport");
  const sidebarContent = doc.createElement("div");
  sidebarContent.setAttribute("data-slot", "sidebar-content");
  const sidebarGroup = doc.createElement("div");
  sidebarGroup.setAttribute("data-slot", "sidebar-group");
  const ul = doc.createElement("ul");
  for (let i = 0; i < 3; i++) {
    const li = doc.createElement("li");
    li.offsetHeight = 40;
    ul.appendChild(li);
  }
  sidebarGroup.appendChild(ul);
  sidebarContent.appendChild(sidebarGroup);
  viewport.appendChild(sidebarContent);
  list.appendChild(viewport);
  wrap.appendChild(list);

  const search = doc.createElement("div");
  const searchInput = doc.createElement("input");
  searchInput.setAttribute("data-slot", "input");
  search.appendChild(searchInput);
  wrap.appendChild(search);

  const foot = doc.createElement("div");
  foot.setAttribute("data-slot", "sidebar-footer");
  wrap.appendChild(foot);

  const inset = doc.createElement("div");
  inset.setAttribute("data-slot", "sidebar-inset");
  wrapper.appendChild(inset);

  const insetInner = doc.createElement("div");
  inset.appendChild(insetInner);

  const chatCol = doc.createElement("div");
  chatCol.setAttribute("data-chat-column", "");
  insetInner.appendChild(chatCol);

  const chatHeader = doc.createElement("div");
  chatHeader.setAttribute("data-chat-header", "");
  chatCol.appendChild(chatHeader);

  const panelControls = doc.createElement("div");
  panelControls.setAttribute("data-panel-layout-controls", "");
  chatHeader.appendChild(panelControls);

  const inlinePanel = doc.createElement("div");
  inlinePanel.setAttribute("data-preview-panel-mode", "inline");
  inlinePanel.setAttribute("data-preview-panel-maximized", String(panelMaximized));
  if (panelMode !== "inline" || panelUnavailable) {
    inlinePanel.setAttribute("data-workspace-unavailable", "true");
  }
  insetInner.appendChild(inlinePanel);

  const sheetPortal = doc.createElement("div");
  sheetPortal.setAttribute("data-slot", "sheet-portal");
  const sheetViewport = doc.createElement("div");
  sheetViewport.setAttribute("data-slot", "sheet-viewport");
  const sheetPopup = doc.createElement("div");
  sheetPopup.setAttribute("data-slot", "sheet-popup");
  if (panelMode === "sheet") sheetPopup.setAttribute("data-open", "");
  const sheetPanel = doc.createElement("div");
  sheetPanel.setAttribute("data-preview-panel-mode", "sheet");
  if (panelMaximized) sheetPanel.setAttribute("data-preview-panel-maximized", "true");
  sheetPopup.appendChild(sheetPanel);
  sheetViewport.appendChild(sheetPopup);
  sheetPortal.appendChild(sheetViewport);
  bodyEl.appendChild(sheetPortal);

  const computedSidebarH = () => {
    if (htmlEl.getAttribute("data-t3p") !== "top") return 0;
    if (sidebar.getAttribute("data-state") === "collapsed") return 0;
    if (htmlEl.hasAttribute("data-t3p-bp-ext")) {
      return parseFloat(htmlEl.style.getPropertyValue("--t3p-sidebar-px")) || 0;
    }
    const hPct = parseFloat(htmlEl.style.getPropertyValue("--t3p-h")) || 35;
    return Math.round((win.innerHeight * hPct) / 100);
  };

  const computedPanelH = (mode) => {
    if (mode === "inline") {
      if (inlinePanel.getAttribute("data-workspace-unavailable") === "true") return 0;
      if (inlinePanel.getAttribute("data-preview-panel-maximized") === "true") {
        return Math.max(0, win.innerHeight - computedSidebarH());
      }
      if (htmlEl.hasAttribute("data-t3p-bp-ext")) {
        return parseFloat(htmlEl.style.getPropertyValue("--t3p-bp-px")) || 0;
      }
      const insetH = Math.max(0, win.innerHeight - computedSidebarH());
      const bpPct = parseFloat(htmlEl.style.getPropertyValue("--t3p-bp-h")) || 42;
      return Math.round((insetH * bpPct) / 100);
    }
    if (!sheetPopup.hasAttribute("data-open")) return 0;
    if (htmlEl.hasAttribute("data-t3p-bp-ext")) {
      return parseFloat(htmlEl.style.getPropertyValue("--t3p-bp-px")) || 0;
    }
    const bpPct = parseFloat(htmlEl.style.getPropertyValue("--t3p-bp-h")) || 42;
    return Math.round((win.innerHeight * bpPct) / 100);
  };

  viewport._rectFn = () => {
    const sh = computedSidebarH();
    const top = 36;
    const bottom = Math.max(top, sh - 44);
    return { top, left: 0, right: win.innerWidth, bottom, width: win.innerWidth, height: bottom - top };
  };
  list._rectFn = () => viewport.getBoundingClientRect();
  ul._rectFn = () => {
    const vr = viewport.getBoundingClientRect();
    return { top: vr.top, left: 8, right: win.innerWidth - 8, bottom: vr.bottom, width: win.innerWidth - 16, height: vr.height };
  };
  insetInner._rectFn = () => {
    const sh = computedSidebarH();
    return { top: sh, left: 0, right: win.innerWidth, bottom: win.innerHeight, width: win.innerWidth, height: win.innerHeight - sh };
  };
  chatHeader._rectFn = () => {
    const sh = computedSidebarH();
    return { top: sh, left: 0, right: win.innerWidth, bottom: sh + 52, width: win.innerWidth, height: 52 };
  };
  inlinePanel._rectFn = () => {
    const h = computedPanelH("inline");
    return { top: win.innerHeight - h, left: 0, right: win.innerWidth, bottom: win.innerHeight, width: win.innerWidth, height: h };
  };
  sheetPanel._rectFn = () => {
    const h = computedPanelH("sheet");
    return { top: win.innerHeight - h, left: 0, right: win.innerWidth, bottom: win.innerHeight, width: win.innerWidth, height: h };
  };

  let exported = null;

  const sandbox = {
    window: win,
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    matchMedia: () => ({
      matches: win.innerHeight > win.innerWidth,
      addEventListener: (_type, fn) => mqListeners.add(fn),
      removeEventListener: (_type, fn) => mqListeners.delete(fn),
    }),
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        this.active = false;
        moInstances.push(this);
      }
      observe() {
        this.active = true;
      }
      disconnect() {
        this.active = false;
      }
    },
    ResizeObserver: class {
      constructor(cb) {
        this.cb = cb;
      }
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ paddingBottom: "0px", display: "flex", flexDirection: "row" }),
    requestAnimationFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      rafQueue.delete(id);
    },
    setInterval: (cb) => {
      const id = nextIntervalId++;
      intervals.set(id, cb);
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    setTimeout,
    clearTimeout,
    URL,
    console,
    __t3pExport: (fns) => {
      exported = fns;
    },
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(PAGE_SOURCE, sandbox, { filename: "src/page.js" });

  const flushRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };

  const triggerMutation = ({ flush = true } = {}) => {
    for (const mo of moInstances) {
      if (mo.active) mo.cb([]);
    }
    if (flush) flushRaf();
  };

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  return {
    win,
    doc,
    htmlEl,
    bodyEl,
    sidebar,
    inlinePanel,
    sheetPopup,
    sheetPanel,
    ul,
    storage,
    exported,
    rafQueue,
    flushRaf,
    flushMicrotasks,
    triggerMutation,
    triggerResize(nextW, nextH, { flush = true } = {}) {
      if (nextW != null) win.innerWidth = nextW;
      if (nextH != null) win.innerHeight = nextH;
      win.dispatchEvent({ type: "resize" });
      if (flush) flushRaf();
    },
    cleanup() {
      if (typeof doc.__t3pCleanup === "function") doc.__t3pCleanup();
    },
  };
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("pure layout calculation: plenty of space below does not squeeze sidebar or inset", () => {
  const h = createHarness();
  try {
    assert.ok(h.exported, "page.js should expose pure calculation helpers to test hook");
    const { computeInitialBottomExtMetrics, computeBottomExtensionLayout } = h.exported;

    const init = computeInitialBottomExtMetrics({
      baseWinH: 1000,
      sidebarHPercent: 35,
      bpHPercent: 42,
      sidebarExpanded: true,
    });
    assert.deepEqual(
      { ...init },
      {
        baseWinH: 1000,
        baseSidebarPx: 350,
        baseInsetH: 650,
        desiredBpPx: 273,
      },
    );

    const layout = computeBottomExtensionLayout({
      desiredBpPx: init.desiredBpPx,
      appliedDelta: 273,
      baseHeight: 1000,
      baseSidebarPx: init.baseSidebarPx,
      sidebarExpanded: true,
    });
    assert.equal(layout.shortfall, 0);
    assert.equal(layout.sidebarYield, 0);
    assert.equal(layout.insetYield, 0);
    assert.equal(layout.sidebarPx, 350);
    assert.equal(layout.bpPx, 273);
    assert.equal(layout.insetPx, 650);
  } finally {
    h.cleanup();
  }
});

test("pure layout calculation: desiredBpPx clamps to [220, round(baseWinH * 0.75)]", () => {
  const h = createHarness();
  try {
    const { computeInitialBottomExtMetrics } = h.exported;

    const low = computeInitialBottomExtMetrics({
      baseWinH: 900,
      sidebarHPercent: 60,
      bpHPercent: 20,
      sidebarExpanded: true,
    });
    // baseInsetH = 900 - 540 = 360, 20% = 72 -> clamped to 220
    assert.equal(low.desiredBpPx, 220);

    const high = computeInitialBottomExtMetrics({
      baseWinH: 1000,
      sidebarHPercent: 35,
      bpHPercent: 75,
      sidebarExpanded: false,
    });
    // baseInsetH = 1000, 75% = 750 -> round(1000 * 0.75) = 750
    assert.equal(high.desiredBpPx, 750);

    const clampMax = h.exported.clampBpExtPx(900, 1000);
    assert.equal(clampMax, 750);
  } finally {
    h.cleanup();
  }
});

test("pure layout calculation: hitting screen bottom yields top sidebar first without going below 180px", () => {
  const h = createHarness();
  try {
    const { computeBottomExtensionLayout } = h.exported;
    const layout = computeBottomExtensionLayout({
      desiredBpPx: 300,
      appliedDelta: 200,
      baseHeight: 1000,
      baseSidebarPx: 350,
      sidebarExpanded: true,
    });
    assert.equal(layout.shortfall, 100);
    assert.equal(layout.sidebarYield, 100);
    assert.equal(layout.sidebarPx, 250);
    assert.equal(layout.insetYield, 0);
    assert.equal(layout.insetPx, 650);
    assert.equal(layout.bpPx, 300);
  } finally {
    h.cleanup();
  }
});

test("pure layout calculation: after sidebar reaches 180px floor, remaining shortfall is absorbed by inset", () => {
  const h = createHarness();
  try {
    const { computeBottomExtensionLayout } = h.exported;
    const layout = computeBottomExtensionLayout({
      desiredBpPx: 300,
      appliedDelta: 50,
      baseHeight: 1000,
      baseSidebarPx: 350,
      sidebarExpanded: true,
    });
    assert.equal(layout.shortfall, 250);
    assert.equal(layout.sidebarYield, 170);
    assert.equal(layout.sidebarPx, 180);
    assert.equal(layout.insetYield, 80);
    assert.equal(layout.insetPx, 570);
    assert.equal(layout.bpPx, 300);

    // Design contract: if user already configured sidebar < 180px (e.g., 15% of 1000 = 150px),
    // do not borrow further from it and do not artificially expand it to 180px; inset absorbs all shortfall.
    const narrowSidebar = computeBottomExtensionLayout({
      desiredBpPx: 300,
      appliedDelta: 100,
      baseHeight: 1000,
      baseSidebarPx: 150,
      sidebarExpanded: true,
    });
    assert.equal(narrowSidebar.sidebarYield, 0);
    assert.equal(narrowSidebar.sidebarPx, 150);
    assert.equal(narrowSidebar.insetYield, 200);
    assert.equal(narrowSidebar.insetPx, 650);
  } finally {
    h.cleanup();
  }
});

test("pure layout calculation: when sidebar is collapsed, sidebarPx is 0 and inset absorbs shortfall", () => {
  const h = createHarness();
  try {
    const { computeBottomExtensionLayout } = h.exported;
    const layout = computeBottomExtensionLayout({
      desiredBpPx: 420,
      appliedDelta: 120,
      baseHeight: 1000,
      baseSidebarPx: 350,
      sidebarExpanded: false,
    });
    assert.equal(layout.shortfall, 300);
    assert.equal(layout.sidebarYield, 0);
    assert.equal(layout.sidebarPx, 0);
    assert.equal(layout.insetYield, 300);
    assert.equal(layout.insetPx, 700);
    assert.equal(layout.bpPx, 420);
  } finally {
    h.cleanup();
  }
});

test("runtime: enters extension mode with full space, injects ext CSS rules, avoids duplicate IPC on mutation/resize", async () => {
  const calls = [];
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: async (extra, win) => {
      calls.push(extra);
      win.innerHeight = 1000 + extra;
      return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
    },
  });
  try {
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), true);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "273px");

    // Repeated MutationObserver and resize events must NOT re-send identical IPC or bloat sidebar
    h.triggerResize(900, 1273);
    h.triggerMutation();
    h.triggerResize(900, 1273);
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273]);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "273px");

    // Verify stylesheet contains scoped extension rules for sidebar, nav, control, divider, inline, and sheet
    const cssText = h.doc.querySelector("#t3p-style").textContent;
    assert.match(cssText, /html\[data-t3p="top"\]\[data-t3p-bp-ext\][^{]*\[data-slot="sidebar"\]/);
    assert.match(cssText, /html\[data-t3p="top"\]\[data-t3p-bp-ext\][^{]*\[data-slot="sidebar-container"\]/);
    assert.match(cssText, /html\[data-t3p="top"\]\[data-t3p-bp-ext\][^{]*\[data-sidebar-control\]/);
    assert.match(cssText, /html\[data-t3p="top"\]\[data-t3p-bp-ext\][^{]*\[data-t3p-part="nav"\]/);
    assert.match(cssText, /html\[data-t3p="top"\]\[data-t3p-bp-ext\][^{]*#t3p-divider/);
    assert.match(cssText, /html\[data-t3p="top"\]\[data-t3p-bp-ext\][^{]*\[data-preview-panel-mode="inline"\]/);
    assert.match(cssText, /html\[data-t3p="top"\]\[data-t3p-bp-ext\]\[data-t3p-sheet-open\][^{]*\[data-slot="sidebar-inset"\]/);
    assert.match(cssText, /html\[data-t3p="top"\]\[data-t3p-bp-ext\]\[data-t3p-sheet-open\][^{]*\[data-slot="sheet-viewport"\]/);
  } finally {
    h.cleanup();
  }
});

test("runtime: shortfall shrinks sidebar to floor 180px and updates placeThreads()", async () => {
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: async (extra, win) => {
      const appliedDelta = Math.min(extra, 50);
      win.innerHeight = 1000 + appliedDelta;
      return { appliedDelta, availableBelow: 50, baseHeight: 1000, height: 1000 + appliedDelta };
    },
  });
  try {
    await h.flushMicrotasks();
    // Auto-open caps desired height to floor 220px when appliedDelta = 50 -> shortfall = 170 -> sidebarPx = 180
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "180px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "220px");
    // placeThreads() must reflect the yielded 180px sidebar height (viewport = 180 - 44 - 36 = 100px)
    assert.equal(h.ul.style.getPropertyValue("--t3p-list-h"), "100px");

    // Dragging #t3p-bp-divider upward explicitly allows squeezing past floor 220px
    const bpDivider = h.doc.querySelector("#t3p-bp-divider");
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 830, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 777, buttons: 1 }); // +53 -> 273
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "180px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "273px");
  } finally {
    h.cleanup();
  }
});

test("runtime: out-of-order IPC responses are ignored via monotonic request token", async () => {
  const deferreds = [];
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: (extra) => {
      const d = makeDeferred();
      deferreds.push({ extra, ...d });
      return d.promise;
    },
  });
  try {
    assert.equal(deferreds.length, 1);
    assert.equal(deferreds[0].extra, 273);

    // Drag divider upward to trigger a second request before first resolves
    const bpDivider = h.doc.querySelector("#t3p-bp-divider");
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 700, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 573, buttons: 1 });
    h.flushRaf();
    assert.equal(deferreds.length, 2);
    assert.equal(deferreds[1].extra, 400);

    // Resolve request #2 first (plenty of space)
    deferreds[1].resolve({ appliedDelta: 400, availableBelow: 600, baseHeight: 1000, height: 1400 });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "400px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");

    // Now resolve stale request #1 with heavy shortfall -> MUST be ignored!
    deferreds[0].resolve({ appliedDelta: 0, availableBelow: 0, baseHeight: 1000, height: 1000 });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "400px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");

    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });
  } finally {
    h.cleanup();
  }
});

test("runtime: dragging #t3p-bp-divider throttles via rAF, saves & syncs on release, dblclick resets", async () => {
  const calls = [];
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: async (extra, win) => {
      calls.push(extra);
      win.innerHeight = 1000 + extra;
      return { appliedDelta: extra, availableBelow: 800, baseHeight: 1000, height: 1000 + extra };
    },
  });
  try {
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273]);

    const bpDivider = h.doc.querySelector("#t3p-bp-divider");
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 1000, button: 0 });
    // Multiple moves within one animation frame should collapse to 1 rAF IPC
    h.win.dispatchEvent({ type: "pointermove", clientY: 960, buttons: 1 }); // +40 -> 313
    h.win.dispatchEvent({ type: "pointermove", clientY: 900, buttons: 1 }); // +100 -> 373
    assert.deepEqual(calls, [273], "should not call IPC before rAF fires");
    h.flushRaf();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 373]);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "373px");

    // Drag downward to shrink
    h.win.dispatchEvent({ type: "pointermove", clientY: 1050, buttons: 1 }); // -50 -> 223
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });
    await h.flushMicrotasks();
    assert.equal(calls[calls.length - 1], 223);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "223px");
    const persisted = JSON.parse(h.storage.get("t3portrait:v1"));
    // 223 / 650 * 100 = 34.3 -> 34
    assert.equal(persisted.bpH, 34);

    // Double click resets to DEFAULT_BP_H (42% of 650 = 273px) and syncs extension
    bpDivider.dispatchEvent({ type: "dblclick" });
    await h.flushMicrotasks();
    assert.equal(calls[calls.length - 1], 273);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "273px");
    assert.equal(JSON.parse(h.storage.get("t3portrait:v1")).bpH, 42);
  } finally {
    h.cleanup();
  }
});

test("runtime: dragging #t3p-divider in extension mode uses baseWinH and refreshes layout", async () => {
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: async (extra, win) => {
      win.innerHeight = 1000 + extra;
      return { appliedDelta: extra, availableBelow: 800, baseHeight: 1000, height: 1000 + extra };
    },
  });
  try {
    await h.flushMicrotasks();
    assert.equal(h.win.innerHeight, 1273);

    const topDivider = h.doc.querySelector("#t3p-divider");
    topDivider.dispatchEvent({ type: "pointerdown", clientY: 350, button: 0 });
    // Drag to 500px -> should be 50% of baseWinH (1000), NOT 500/1273 = 39%
    h.win.dispatchEvent({ type: "pointermove", clientY: 500, buttons: 1 });
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });

    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-h"), "50");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "500px");
    // placeThreads updated for 500px sidebar (500 - 44 - 36 = 420)
    assert.equal(h.ul.style.getPropertyValue("--t3p-list-h"), "420px");

    // Double click resets top sidebar to 35% of baseWinH (350px)
    topDivider.dispatchEvent({ type: "dblclick" });
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-h"), "35");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");
    assert.equal(h.ul.style.getPropertyValue("--t3p-list-h"), "270px");
  } finally {
    h.cleanup();
  }
});

test("runtime: collapsing & expanding sidebar in extension mode recalculates --t3p-sidebar-px and placeThreads()", async () => {
  const calls = [];
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: async (extra, win) => {
      calls.push(extra);
      const appliedDelta = Math.min(extra, 173); // shortfall = 100
      win.innerHeight = 1000 + appliedDelta;
      return { appliedDelta, availableBelow: 173, baseHeight: 1000, height: 1000 + appliedDelta };
    },
  });
  try {
    await h.flushMicrotasks();
    // Auto-open caps desired to floor 220px when appliedDelta = 173 -> shortfall = 47 -> sidebarPx = 350 - 47 = 303px -> list-h = 223px
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "303px");
    assert.equal(h.ul.style.getPropertyValue("--t3p-list-h"), "223px");

    // Collapse top sidebar
    h.sidebar.setAttribute("data-state", "collapsed");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "0px");
    assert.equal(h.ul.style.getPropertyValue("--t3p-list-h"), "0px");
    assert.deepEqual(calls, [273], "toggling sidebar should not re-send identical extension IPC");

    // Expand top sidebar again
    h.sidebar.setAttribute("data-state", "expanded");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "303px");
    assert.equal(h.ul.style.getPropertyValue("--t3p-list-h"), "223px");
    assert.deepEqual(calls, [273]);
  } finally {
    h.cleanup();
  }
});

test("runtime: exits extension mode and sends 0 on close, maximize, portrait off, landscape/narrow, beforeunload, and cleanup", async () => {
  // 1. Close inline panel
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), true);
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "");
    h.cleanup();
  }

  // 1b. Close & maximize sheet panel
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "sheet",
      bridge: async (extra, win) => {
        calls.push(extra);
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), true);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-sheet-open"), true);
    h.sheetPopup.removeAttribute("data-open");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);

    // Reopen sheet, then maximize sheet -> should exit extension mode
    h.sheetPopup.setAttribute("data-open", "");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0, 273]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), true);
    h.sheetPanel.setAttribute("data-preview-panel-maximized", "true");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0, 273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    h.cleanup();
  }

  // 2. Maximize inline panel
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    h.inlinePanel.setAttribute("data-preview-panel-maximized", "true");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    h.cleanup();
  }

  // 3. Turn off portrait mode (state.on = false)
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "sheet",
      bridge: async (extra, win) => {
        calls.push(extra);
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), true);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-sheet-open"), true);
    const toggleBtn = h.doc.querySelector('[data-t3p-btn-wrap] button');
    toggleBtn.dispatchEvent({ type: "click" });
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    h.cleanup();
  }

  // 4a. Landscape resize (even when innerWidth > baseWinH while extended)
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    h.triggerResize(1150, 1273);
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    h.cleanup();
  }

  // 4b. Narrower than MIN_WIDTH (768)
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    h.triggerResize(700, 1273);
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    h.cleanup();
  }

  // 5. beforeunload event invokes setWindowBottomExtension(0) synchronously
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra) => {
        calls.push(extra);
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    h.win.dispatchEvent({ type: "beforeunload" });
    // Synchronous check BEFORE awaiting microtasks!
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    h.cleanup();
  }

  // 6. document.__t3pCleanup() invokes setWindowBottomExtension(0) synchronously
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra) => {
        calls.push(extra);
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    h.doc.__t3pCleanup();
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "");
  }
});

test("runtime: entering extension mode when sidebar is already collapsed uses baseWinH as baseInsetH", async () => {
  const calls = [];
  const h = createHarness({
    width: 900,
    height: 1000,
    sidebarState: "collapsed",
    panelMode: "inline",
    bridge: async (extra, win) => {
      calls.push(extra);
      const appliedDelta = Math.min(extra, 120); // shortfall = 300
      win.innerHeight = 1000 + appliedDelta;
      return { appliedDelta, availableBelow: 120, baseHeight: 1000, height: 1000 + appliedDelta };
    },
  });
  try {
    await h.flushMicrotasks();
    // Collapsed: baseInsetH = 1000, requests 42% = 420px; with appliedDelta = 120, auto-open caps panel to floor 220px
    assert.deepEqual(calls, [420]);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "0px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "220px");

    // Expanding sidebar later uses recorded baseSidebarPx (350) - shortfall (220 - 120 = 100) = 250px
    h.sidebar.setAttribute("data-state", "expanded");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "250px");
    assert.equal(h.ul.style.getPropertyValue("--t3p-list-h"), "170px");
  } finally {
    h.cleanup();
  }
});

test("runtime: late IPC response arriving after closing panel is ignored", async () => {
  const deferreds = [];
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: (extra) => {
      const d = makeDeferred();
      deferreds.push({ extra, ...d });
      return d.promise;
    },
  });
  try {
    assert.equal(deferreds.length, 1);
    assert.equal(deferreds[0].extra, 273);
    // Close panel BEFORE first IPC resolves
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation();
    assert.equal(deferreds.length, 2);
    assert.equal(deferreds[1].extra, 0);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);

    // First IPC resolves late -> MUST NOT re-enable extension mode!
    deferreds[0].resolve({ appliedDelta: 273, availableBelow: 500, baseHeight: 1000, height: 1273 });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "");
  } finally {
    h.cleanup();
  }
});

test("runtime: graceful fallback without desktopBridge or setWindowBottomExtension", async () => {
  for (const bridgeOpt of [undefined, null]) {
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: bridgeOpt,
    });
    try {
      await h.flushMicrotasks();
      assert.equal(h.htmlEl.getAttribute("data-t3p"), "top");
      assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
      assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "");
      assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "");
      assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-h"), "42");

      // Legacy drag on bottom divider works in percentage mode
      const bpDivider = h.doc.querySelector("#t3p-bp-divider");
      assert.equal(bpDivider.hasAttribute("data-on"), true);
      bpDivider.dispatchEvent({ type: "pointerdown", clientY: 727, button: 0 });
      // insetInner height is 650 (top 350, bottom 1000); clientY = 675 => hPx = 325 => 50%
      h.win.dispatchEvent({ type: "pointermove", clientY: 675, buttons: 1 });
      h.win.dispatchEvent({ type: "pointerup", buttons: 0 });
      assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-h"), "50");

      // Legacy dblclick resets to 42%
      bpDivider.dispatchEvent({ type: "dblclick" });
      assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-h"), "42");

      // Close, beforeunload, and cleanup produce zero errors
      h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
      h.triggerMutation();
      h.win.dispatchEvent({ type: "beforeunload" });
    } finally {
      h.cleanup();
    }
  }
});

test("runtime: rejected bridge call cleanly exits extension mode and does not spam IPC until panel reopens", async () => {
  const d = makeDeferred();
  const calls = [];
  let failFirst = true;
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: (extra, win) => {
      calls.push(extra);
      if (extra > 0 && failFirst) return d.promise;
      win.innerHeight = 1000 + extra;
      return Promise.resolve({ appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra });
    },
  });
  try {
    assert.deepEqual(calls, [273]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), true);
    d.reject(new Error("IPC failed"));
    await h.flushMicrotasks();
    // Best-effort reset(0) is attempted on rejection, and extension mode is exited
    assert.deepEqual(calls, [273, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "");

    // Subsequent DOM mutations while panel remains open must NOT spam failing IPC
    h.triggerMutation();
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);

    // Closing and reopening the panel clears suppression and can succeed again
    failFirst = false;
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation();
    h.inlinePanel.removeAttribute("data-workspace-unavailable");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0, 273]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), true);
  } finally {
    h.cleanup();
  }
});

test("regression 1 (Cmd+R reload race): beforeunload and __t3pCleanup cancel queued rAF and never re-extend [273, 0, 273]", async () => {
  // 1a. beforeunload with queued rAF from MutationObserver/resize
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273]);

    // Queue a schedule() rAF right before unload, then trigger beforeunload without flushing first
    h.triggerMutation({ flush: false });
    assert.ok(h.rafQueue.size > 0, "expected a queued rAF before unload");
    h.win.dispatchEvent({ type: "beforeunload" });
    assert.equal(h.rafQueue.size, 0, "beforeunload must cancel queued schedule rAF");
    assert.deepEqual(calls, [273, 0]);

    // Even if a late resize or rAF flush occurs during teardown, must NOT send another 273
    h.triggerResize(900, 1000, { flush: true });
    h.flushRaf();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);
    h.cleanup();
  }

  // 1b. __t3pCleanup with queued rAF
  {
    const calls = [];
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 500, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    h.triggerMutation({ flush: false });
    assert.ok(h.rafQueue.size > 0);
    h.doc.__t3pCleanup();
    assert.equal(h.rafQueue.size, 0, "__t3pCleanup must cancel queued schedule rAF");
    h.flushRaf();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 0]);
  }
});

test("regression 2 (zoomFactor 0.8 / 1.0 / 1.2): CSS px <-> DIP conversion keeps inset CSS height at 0px deviation", async () => {
  for (const zoom of [0.8, 1.0, 1.2]) {
    const baseCssH = 1000;
    const baseDipH = Math.round(baseCssH * zoom);
    const calls = [];
    const h = createHarness({
      width: 900,
      height: baseCssH,
      panelMode: "inline",
      zoomFactor: zoom,
      bridge: async (extraDip, win) => {
        calls.push(extraDip);
        const appliedDip = extraDip;
        const heightDip = baseDipH + appliedDip;
        // Browser viewport height in CSS px after Electron resizes by DIP (exact float, matching Chromium)
        win.innerHeight = heightDip / zoom;
        return {
          appliedDelta: appliedDip,
          availableBelow: 800,
          baseHeight: baseDipH,
          height: heightDip,
        };
      },
    });
    try {
      await h.flushMicrotasks();
      // desiredBpPx = 273 CSS px -> sent as round(273 * zoom) DIP; bpPx matches exact appliedDip / zoom
      const expectedDip = Math.round(273 * zoom);
      const expectedBpCss = Math.round((expectedDip / zoom) * 1000) / 1000;
      assert.deepEqual(calls, [expectedDip], `zoom=${zoom} should send DIP=${expectedDip}`);
      assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");
      assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), `${expectedBpCss}px`);

      // Verify pure layout helper with zoomFactor also reports 0px deviation on inset (650px)
      const layout = h.exported.computeBottomExtensionLayout({
        desiredBpPx: 273,
        appliedDelta: expectedDip,
        baseHeight: baseDipH,
        baseSidebarPx: 350,
        sidebarExpanded: true,
        zoomFactor: zoom,
      });
      assert.equal(layout.shortfall, 0, `zoom=${zoom} shortfall`);
      assert.equal(layout.sidebarPx, 350, `zoom=${zoom} sidebarPx`);
      assert.equal(layout.insetPx, 650, `zoom=${zoom} insetPx should have 0px deviation`);

      // Verify actual rendered CSS inset height = innerHeight - sidebarPx - bpPx == 650px (0px drift)
      const actualInsetCss =
        h.win.innerHeight -
        parseFloat(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px")) -
        parseFloat(h.htmlEl.style.getPropertyValue("--t3p-bp-px"));
      assert.ok(Math.abs(actualInsetCss - 650) < 0.002, `zoom=${zoom} actual CSS inset height ${actualInsetCss}`);

      // Closing still sends 0 DIP
      h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
      h.triggerMutation();
      await h.flushMicrotasks();
      assert.deepEqual(calls, [expectedDip, 0]);
    } finally {
      h.cleanup();
    }
  }

  // Invalid / non-positive zoomFactor gracefully falls back to 1
  for (const badZoom of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
    const h = createHarness({ zoomFactor: badZoom });
    try {
      assert.equal(h.exported.normalizeZoomFactor(badZoom), 1);
    } finally {
      h.cleanup();
    }
  }
});

test("regression 3 (top divider drag under shortfall): dragging down 10px moves 280px -> 290px without reverse jump", async () => {
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: async (extra, win) => {
      // Only 150px available below -> auto-open caps to floor 220 => shortfall 70 => sidebar yields 70: 350 -> 280px
      const appliedDelta = Math.min(extra, 150);
      win.innerHeight = 1000 + appliedDelta;
      return { appliedDelta, availableBelow: 150, baseHeight: 1000, height: 1000 + appliedDelta };
    },
  });
  try {
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "280px");

    const topDivider = h.doc.querySelector("#t3p-divider");
    // Grab divider at shown position 280 and drag DOWN by 10px to 290
    topDivider.dispatchEvent({ type: "pointerdown", clientY: 280, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 290, buttons: 1 });
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });

    // Base becomes 350 + 10 = 360 (36%), minus 70 yield => shown precisely 290px!
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "290px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-h"), "36");
    assert.equal(JSON.parse(h.storage.get("t3portrait:v1")).h, 36);

    // Closing bottom panel restores un-yielded sidebar height = 36% of 1000 = 360px
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-h"), "36");
  } finally {
    h.cleanup();
  }
});

test("regression 4 (mid-session reject): attempts best-effort reset(0), and retries reset(0) on close/portrait-off/unload if reset also failed", async () => {
  // 4a. Second extension call rejects -> best-effort reset(0) succeeds immediately
  {
    const calls = [];
    let failDrag = false;
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        if (extra > 0 && failDrag) throw new Error("IPC drag failed");
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 800, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273]);

    failDrag = true;
    const bpDivider = h.doc.querySelector("#t3p-bp-divider");
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 1000, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 923, buttons: 1 }); // +77 -> 350
    h.flushRaf();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 350, 0]);
    assert.equal(h.win.innerHeight, 1000);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });

    // Closing panel afterwards should NOT send redundant 0 since reset already resolved
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 350, 0]);
    h.cleanup();
  }

  // 4b. Second extension call rejects AND best-effort reset(0) also rejects -> closing panel retries reset(0) and retracts window
  {
    const calls = [];
    let failAll = false;
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        if (failAll) throw new Error("IPC transiently down");
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 800, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273]);
    assert.equal(h.win.innerHeight, 1273);

    failAll = true;
    const bpDivider = h.doc.querySelector("#t3p-bp-divider");
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 1000, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 923, buttons: 1 }); // 350
    h.flushRaf();
    await h.flushMicrotasks();
    // Sent 350 (rejected) -> best-effort 0 (also rejected), exited ext DOM
    assert.deepEqual(calls, [273, 350, 0]);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), false);
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });

    // Streaming DOM mutations while panel remains open must NOT spam 0
    h.triggerMutation();
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 350, 0]);

    // Bridge recovers -> user closes panel -> retries setWindowBottomExtension(0) and succeeds!
    failAll = false;
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 350, 0, 0]);
    assert.equal(h.win.innerHeight, 1000);

    // Further mutations while closed do NOT send another 0
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 350, 0, 0]);
    h.cleanup();
  }

  // 4c. Same transient failure while panel stays open -> beforeunload retries reset(0)
  {
    const calls = [];
    let failAll = false;
    const h = createHarness({
      width: 900,
      height: 1000,
      panelMode: "inline",
      bridge: async (extra, win) => {
        calls.push(extra);
        if (failAll) throw new Error("IPC down");
        win.innerHeight = 1000 + extra;
        return { appliedDelta: extra, availableBelow: 800, baseHeight: 1000, height: 1000 + extra };
      },
    });
    await h.flushMicrotasks();
    failAll = true;
    const bpDivider = h.doc.querySelector("#t3p-bp-divider");
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 1000, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 923, buttons: 1 });
    h.flushRaf();
    await h.flushMicrotasks();
    assert.deepEqual(calls, [273, 350, 0]);
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });

    failAll = false;
    h.win.dispatchEvent({ type: "beforeunload" });
    assert.deepEqual(calls, [273, 350, 0, 0]);
    h.cleanup();
  }
});

test("edge: bottom-panel max drag height matches saved MAX_BP_H of baseInsetH so reopening has zero jump", async () => {
  const calls = [];
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: async (extra, win) => {
      calls.push(extra);
      win.innerHeight = 1000 + extra;
      return { appliedDelta: extra, availableBelow: 900, baseHeight: 1000, height: 1000 + extra };
    },
  });
  try {
    await h.flushMicrotasks();
    // baseWinH = 1000, baseSidebarPx = 350, baseInsetH = 650 => max = round(650 * 75 / 100) = 488px
    const bpDivider = h.doc.querySelector("#t3p-bp-divider");
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 1000, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 0, buttons: 1 });
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });
    await h.flushMicrotasks();

    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "488px");
    assert.equal(JSON.parse(h.storage.get("t3portrait:v1")).bpH, 75);

    // Close and reopen -> must open at the exact same 488px (no jump!)
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation();
    await h.flushMicrotasks();
    h.inlinePanel.removeAttribute("data-workspace-unavailable");
    h.triggerMutation();
    await h.flushMicrotasks();

    assert.equal(calls[calls.length - 1], 488);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "488px");
  } finally {
    h.cleanup();
  }
});

test("edge: fast close and reopen before window finishes shrinking calibrates baseWinH from main-process baseHeight", async () => {
  const calls = [];
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    zoomFactor: 1.2,
    bridge: async (extraDip, win) => {
      calls.push(extraDip);
      const baseDip = 1200; // true unextended DIP = 1000 CSS px at 1.2x
      // Simulate delayed shrink on 0: do NOT shrink win.innerHeight synchronously when extraDip === 0
      if (extraDip > 0) {
        win.innerHeight = Math.round((baseDip + extraDip) / 1.2);
      }
      return {
        appliedDelta: extraDip,
        availableBelow: 800,
        baseHeight: baseDip,
        height: baseDip + extraDip,
      };
    },
  });
  try {
    await h.flushMicrotasks();
    assert.equal(h.win.innerHeight, 1273);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "273.333px");

    // Close panel (window transiently still at 1273 CSS px), then immediately reopen!
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation();
    assert.equal(h.win.innerHeight, 1273, "window has not shrunk yet");
    h.inlinePanel.removeAttribute("data-workspace-unavailable");
    h.triggerMutation();
    await h.flushMicrotasks();

    // Main-process baseHeight (1200 / 1.2 = 1000) calibrates baseWinH, baseSidebarPx, baseInsetH, and desiredBpPx!
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "273.333px");
    assert.equal(calls[calls.length - 1], Math.round(273 * 1.2));
  } finally {
    h.cleanup();
  }
});

test("regression: 80% zoom at 960px compensates subpixel DIP->CSS rounding so inset height has 0px drift", () => {
  const h = createHarness();
  try {
    const { computeInitialBottomExtMetrics, computeBottomExtensionLayout, cssPxToDip } = h.exported;
    const zoom = 0.8;
    const init = computeInitialBottomExtMetrics({
      baseWinH: 960,
      sidebarHPercent: 35,
      bpHPercent: 42,
      sidebarExpanded: true,
    });
    // baseSidebarPx = 336, baseInsetH = 624, desiredBpPx = 262
    const dipDelta = cssPxToDip(init.desiredBpPx, zoom); // round(262 * 0.8) = 210 DIP -> 262.5 CSS px
    const layout = computeBottomExtensionLayout({
      desiredBpPx: init.desiredBpPx,
      appliedDelta: dipDelta,
      baseHeight: cssPxToDip(960, zoom),
      baseWinH: 960,
      baseSidebarPx: init.baseSidebarPx,
      sidebarExpanded: true,
      zoomFactor: zoom,
    });
    assert.equal(layout.bpPx, 262.5);
    assert.equal(layout.sidebarPx, 336);
    assert.equal(layout.insetPx, 624);
  } finally {
    h.cleanup();
  }
});

test("anti-flash: holds panel hidden in pending state until window finishes growing, then reveals on resize", async () => {
  const d = makeDeferred();
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: () => d.promise,
  });
  try {
    // Before IPC resolves, extension is pending so panel must not squeeze chat for a frame
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-ext"), true);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-pending"), true);
    assert.equal(h.doc.querySelector("#t3p-bp-divider").hasAttribute("data-on"), false);

    // IPC resolves BEFORE Electron fires resize (win.innerHeight still 1000): stay pending
    d.resolve({ appliedDelta: 273, availableBelow: 500, baseHeight: 1000, height: 1273 });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-pending"), true);

    // Once resize arrives with the grown height (1273), reveal immediately on the same frame
    h.triggerResize(900, 1273, { flush: false });
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-pending"), false);
    assert.equal(h.doc.querySelector("#t3p-bp-divider").hasAttribute("data-on"), true);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "273px");
  } finally {
    h.cleanup();
  }
});

test("anti-flash: closing holds closing-pad until window finishes shrinking so chat never drops for a frame", async () => {
  let resetDeferred = null;
  const h = createHarness({
    width: 900,
    height: 1000,
    panelMode: "inline",
    bridge: (extra, win) => {
      if (extra > 0) {
        win.innerHeight = 1000 + extra;
        return Promise.resolve({
          appliedDelta: extra,
          availableBelow: 500,
          baseHeight: 1000,
          height: 1000 + extra,
        });
      }
      resetDeferred = makeDeferred();
      return resetDeferred.promise;
    },
  });
  try {
    await h.flushMicrotasks();
    assert.equal(h.win.innerHeight, 1273);
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-pending"), false);

    // Close panel while window is still 1273 -> MutationObserver synchronously locks closing-pad
    h.inlinePanel.setAttribute("data-workspace-unavailable", "true");
    h.triggerMutation({ flush: false });
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-closing"), true);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-closing-pad"), "273px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "350px");

    // Once Electron shrinks the window back to 1000, closing guard clears cleanly
    h.triggerResize(900, 1000, { flush: false });
    assert.equal(h.htmlEl.hasAttribute("data-t3p-bp-closing"), false);
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-closing-pad"), "");
    resetDeferred.resolve({ appliedDelta: 0, availableBelow: 500, baseHeight: 1000, height: 1000 });
    await h.flushMicrotasks();
  } finally {
    h.cleanup();
  }
});

test("auto-open non-squeeze: fits panel into availableBelow (>= 220px) with 0px squeeze on sidebar and chat even when bpH=75", async () => {
  const calls = [];
  const h = createHarness({
    width: 954,
    height: 1299,
    savedState: { on: true, h: 30, bpH: 75 },
    panelMode: "sheet",
    bridge: async (extra, win) => {
      calls.push(extra);
      const appliedDelta = Math.min(extra, 367);
      win.innerHeight = 1299 + appliedDelta;
      return { appliedDelta, availableBelow: 367, baseHeight: 1299, height: 1299 + appliedDelta };
    },
  });
  try {
    await h.flushMicrotasks();
    // baseSidebarPx = round(1299 * 0.30) = 390, baseInsetH = 909, desiredBpPx = round(909 * 0.75) = 682
    assert.deepEqual(calls, [682]);
    assert.equal(h.win.innerHeight, 1666);
    // Panel fits into 367px of newly extended space; sidebar (390px) and chat (909px) suffer 0px compression!
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "390px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "367px");
    const chatH =
      h.win.innerHeight -
      parseFloat(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px")) -
      parseFloat(h.htmlEl.style.getPropertyValue("--t3p-bp-px"));
    assert.equal(chatH, 909);

    const bpDivider = h.doc.querySelector("#t3p-bp-divider");
    // Dragging DOWN starts from shown height 367 (not 682): -50px -> 317px, shrinks window cleanly
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 1299, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 1349, buttons: 1 });
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "317px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "390px");
    assert.equal(h.win.innerHeight, 1616);

    // Dragging UP past availableBelow (317 -> 467) enables userSqueezed and takes 100px from top sidebar (390 -> 290)
    bpDivider.dispatchEvent({ type: "pointerdown", clientY: 1299, button: 0 });
    h.win.dispatchEvent({ type: "pointermove", clientY: 1149, buttons: 1 }); // +150 -> 467
    h.win.dispatchEvent({ type: "pointerup", buttons: 0 });
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "467px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "290px");

    // Closing & reopening resets userSqueezed so it again opens at 367px with 0px squeeze
    h.sheetPopup.removeAttribute("data-open");
    h.triggerMutation();
    await h.flushMicrotasks();
    h.sheetPopup.setAttribute("data-open", "");
    h.triggerMutation();
    await h.flushMicrotasks();
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-sidebar-px"), "390px");
    assert.equal(h.htmlEl.style.getPropertyValue("--t3p-bp-px"), "367px");
  } finally {
    h.cleanup();
  }
});
