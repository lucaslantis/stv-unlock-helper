// ==UserScript==
// @name         STV Chapter Unlock Helper
// @namespace    https://sangtacviet.app/
// @version      1.0.5
// @description  Queue locked VIP chapters on sangtacviet.app, skip non-numbered/author notes, track daily free quota, and auto-pause on Cloudflare Turnstile (#captcha).
// @match        https://sangtacviet.app/truyen/*
// @match        https://*.sangtacviet.app/truyen/*
// @match        https://sangtacviet.com/truyen/*
// @match        https://*.sangtacviet.com/truyen/*
// @downloadURL  https://raw.githubusercontent.com/lucaslantis/stv-unlock-helper/main/stv-unlock-helper.user.js
// @updateURL    https://raw.githubusercontent.com/lucaslantis/stv-unlock-helper/main/stv-unlock-helper.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
  "use strict";

  const STORAGE_KEY = "stv_unlock_helper_v1";
  const UI_KEY = "stv_unlock_helper_ui_v1";
  const DEFAULT_DAILY_LIMIT = 100;
  const DEFAULT_MAX_QUEUE = 20;
  const DEFAULT_DELAY_MIN_MS = 5000;
  const DEFAULT_DELAY_MAX_MS = 12000;
  const POLL_INTERVAL_MS = 500;
  const DEFAULT_LOAD_TIMEOUT_SEC = 60;
  const MIN_CONTENT_CHARS = 100;
  const NUMBERED_CHAPTER_RE = /^chương\s+\d+/i;
  const LOADING_TEXT = "Đang tải nội dung chương...";
  const CLICK_LOAD_TEXT = "Nhấp vào để tải chương...";
  const CAPTCHA_PAUSED_STATUS =
    "Paused: CAPTCHA detected — Waiting for CAPTCHA — click Resume after solving";

  function getTodayLocal() {
    const now = new Date();
    const y = String(now.getFullYear());
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function parseRoute(pathname) {
    const tocMatch = pathname.match(/^\/truyen\/([^/]+)\/([^/]+)\/([^/]+)\/?$/);
    if (tocMatch) {
      return {
        mode: "toc",
        bookKey: `${tocMatch[1]}/${tocMatch[2]}/${tocMatch[3]}`,
        chapId: null,
      };
    }
    const readerMatch = pathname.match(
      /^\/truyen\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)\/?$/
    );
    if (readerMatch) {
      return {
        mode: "reader",
        bookKey: `${readerMatch[1]}/${readerMatch[2]}/${readerMatch[3]}`,
        chapId: readerMatch[4],
      };
    }
    return null;
  }

  function getRandomDelayMs(min, max) {
    let lo = Math.max(1000, Math.floor(Number(min) || DEFAULT_DELAY_MIN_MS));
    let hi = Math.max(1000, Math.floor(Number(max) || DEFAULT_DELAY_MAX_MS));
    if (lo > hi) {
      const tmp = lo;
      lo = hi;
      hi = tmp;
    }
    return Math.floor(Math.random() * (hi - lo + 1)) + lo;
  }

  function createDefaultState(bookKey) {
    return {
      date: getTodayLocal(),
      usedToday: 0,
      dailyLimit: DEFAULT_DAILY_LIMIT,
      maxQueue: DEFAULT_MAX_QUEUE,
      delayMinMs: DEFAULT_DELAY_MIN_MS,
      delayMaxMs: DEFAULT_DELAY_MAX_MS,
      loadTimeoutSec: DEFAULT_LOAD_TIMEOUT_SEC,
      running: false,
      bookKey: bookKey || "",
      queue: [],
      doneIds: [],
      skippedCount: 0,
    };
  }

  function normalizeState(raw, fallbackBookKey) {
    const base = createDefaultState(fallbackBookKey);
    if (!raw || typeof raw !== "object") {
      return base;
    }
    const today = getTodayLocal();
    const sameDate = raw.date === today;
    const dailyLimit = Number(raw.dailyLimit);
    const maxQueue = Number(raw.maxQueue);
    const rawMin = Number(raw.delayMinMs);
    const rawMax = Number(raw.delayMaxMs);
    const rawTimeout = Number(raw.loadTimeoutSec);
    let delayMinMs =
      Number.isFinite(rawMin) && rawMin >= 1000
        ? Math.floor(rawMin)
        : DEFAULT_DELAY_MIN_MS;
    let delayMaxMs =
      Number.isFinite(rawMax) && rawMax >= 1000
        ? Math.floor(rawMax)
        : DEFAULT_DELAY_MAX_MS;
    if (delayMinMs > delayMaxMs) {
      const tmp = delayMinMs;
      delayMinMs = delayMaxMs;
      delayMaxMs = tmp;
    }
    const usedToday = Number(raw.usedToday);
    const skippedCount = Number(raw.skippedCount);

    return {
      date: today,
      usedToday:
        sameDate && Number.isFinite(usedToday) && usedToday >= 0
          ? Math.floor(usedToday)
          : 0,
      dailyLimit:
        Number.isFinite(dailyLimit) && dailyLimit >= 1
          ? Math.floor(dailyLimit)
          : DEFAULT_DAILY_LIMIT,
      maxQueue:
        raw.maxQueue !== undefined &&
        raw.maxQueue !== null &&
        raw.maxQueue !== "" &&
        Number.isFinite(maxQueue) &&
        maxQueue >= 0
          ? Math.floor(maxQueue)
          : DEFAULT_MAX_QUEUE,
      delayMinMs,
      delayMaxMs,
      loadTimeoutSec:
        raw.loadTimeoutSec !== undefined &&
        raw.loadTimeoutSec !== null &&
        raw.loadTimeoutSec !== "" &&
        Number.isFinite(rawTimeout) &&
        rawTimeout > 0
          ? Math.max(15, Math.floor(rawTimeout))
          : DEFAULT_LOAD_TIMEOUT_SEC,
      running: Boolean(raw.running),
      bookKey: typeof raw.bookKey === "string" ? raw.bookKey : base.bookKey,
      queue: Array.isArray(raw.queue)
        ? raw.queue
            .filter(
              (item) =>
                item &&
                typeof item.id === "string" &&
                typeof item.href === "string"
            )
            .map((item) => ({
              id: item.id,
              title: typeof item.title === "string" ? item.title : item.id,
              href: item.href,
            }))
        : [],
      doneIds: Array.isArray(raw.doneIds)
        ? raw.doneIds.filter((id) => typeof id === "string")
        : [],
      skippedCount:
        Number.isFinite(skippedCount) && skippedCount >= 0
          ? Math.floor(skippedCount)
          : 0,
    };
  }

  function loadState(fallbackBookKey) {
    let raw = null;
    try {
      const text = localStorage.getItem(STORAGE_KEY);
      if (text) {
        raw = JSON.parse(text);
      }
    } catch (_err) {
      raw = null;
    }
    const today = getTodayLocal();
    const state = normalizeState(raw, fallbackBookKey);
    if (!raw || raw.date !== today) {
      saveState(state);
    }
    return state;
  }

  function readStoredState(fallbackBookKey) {
    try {
      const text = localStorage.getItem(STORAGE_KEY);
      if (!text) return null;
      const raw = JSON.parse(text);
      return normalizeState(raw, fallbackBookKey);
    } catch (_err) {
      return null;
    }
  }

  function syncStateFromStorage(targetState, fallbackBookKey) {
    const latest = readStoredState(fallbackBookKey || targetState.bookKey);
    if (latest) {
      Object.assign(targetState, latest);
      return true;
    }
    const today = getTodayLocal();
    if (targetState.date && targetState.date !== today) {
      targetState.date = today;
      targetState.usedToday = 0;
    }
    return false;
  }

  function mutateAndSaveState(targetState, fallbackBookKey, mutator) {
    syncStateFromStorage(targetState, fallbackBookKey);
    if (typeof mutator === "function") {
      mutator(targetState);
    }
    saveState(targetState);
  }

  function saveState(state) {
    let cleanMin = Math.max(
      1000,
      Math.floor(Number(state.delayMinMs) || DEFAULT_DELAY_MIN_MS)
    );
    let cleanMax = Math.max(
      1000,
      Math.floor(Number(state.delayMaxMs) || DEFAULT_DELAY_MAX_MS)
    );
    if (cleanMin > cleanMax) {
      const tmp = cleanMin;
      cleanMin = cleanMax;
      cleanMax = tmp;
    }
    const today = getTodayLocal();
    const rolledOver = Boolean(state.date && state.date !== today);
    const clean = {
      date: today,
      usedToday: rolledOver
        ? 0
        : Math.max(0, Math.floor(Number(state.usedToday) || 0)),
      dailyLimit: Math.max(
        1,
        Math.floor(Number(state.dailyLimit) || DEFAULT_DAILY_LIMIT)
      ),
      maxQueue: Math.max(0, Math.floor(Number(state.maxQueue) || 0)),
      delayMinMs: cleanMin,
      delayMaxMs: cleanMax,
      loadTimeoutSec: Math.max(
        15,
        Math.floor(Number(state.loadTimeoutSec) || DEFAULT_LOAD_TIMEOUT_SEC)
      ),
      running: Boolean(state.running),
      bookKey: typeof state.bookKey === "string" ? state.bookKey : "",
      queue: Array.isArray(state.queue) ? state.queue : [],
      doneIds: Array.isArray(state.doneIds) ? state.doneIds : [],
      skippedCount: Math.max(0, Math.floor(Number(state.skippedCount) || 0)),
    };
    state.date = clean.date;
    state.usedToday = clean.usedToday;
    state.dailyLimit = clean.dailyLimit;
    state.maxQueue = clean.maxQueue;
    state.delayMinMs = clean.delayMinMs;
    state.delayMaxMs = clean.delayMaxMs;
    state.loadTimeoutSec = clean.loadTimeoutSec;
    state.running = clean.running;
    state.bookKey = clean.bookKey;
    state.queue = clean.queue;
    state.doneIds = clean.doneIds;
    state.skippedCount = clean.skippedCount;

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    } catch (_err) {
      // Ignore storage quota errors in restricted contexts.
    }
  }

  function loadUiPrefs() {
    const defaults = {
      collapsed: false,
      skipNonNumbered: true,
      left: null,
      top: null,
    };
    try {
      const text = localStorage.getItem(UI_KEY);
      if (!text) return defaults;
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object") return defaults;
      return {
        collapsed: Boolean(parsed.collapsed),
        skipNonNumbered:
          typeof parsed.skipNonNumbered === "boolean"
            ? parsed.skipNonNumbered
            : true,
        left: typeof parsed.left === "number" ? parsed.left : null,
        top: typeof parsed.top === "number" ? parsed.top : null,
      };
    } catch (_err) {
      return defaults;
    }
  }

  function saveUiPrefs(prefs) {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify(prefs));
    } catch (_err) {
      // Ignore storage errors.
    }
  }

  function cleanText(text) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isElementVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity || "1") === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isCaptchaVisible() {
    const captchaEl = document.querySelector("#captcha");
    if (captchaEl) {
      if (isElementVisible(captchaEl)) {
        return true;
      }
      const innerWidgets = Array.from(
        captchaEl.querySelectorAll(
          ".cf-turnstile, iframe[src*='challenges.cloudflare.com']"
        )
      );
      if (innerWidgets.some(isElementVisible)) {
        return true;
      }
    }
    const strayWidgets = Array.from(
      document.querySelectorAll("iframe[src*='challenges.cloudflare.com']")
    );
    return strayWidgets.some(isElementVisible);
  }

  function getChapterContentText() {
    const el = document.querySelector("#content-container .contentbox");
    if (!el || el.closest("#stv-unlock-helper-panel")) {
      return "";
    }
    return cleanText(el.innerText || el.textContent || "");
  }

  function isChapterLoaded() {
    if (isCaptchaVisible()) {
      return false;
    }
    const text = getChapterContentText();
    if (!text) return false;
    if (text.includes(LOADING_TEXT) || text.includes(CLICK_LOAD_TEXT)) {
      return false;
    }
    return text.length > MIN_CONTENT_CHARS;
  }

  function scanLockedChapters(bookKey) {
    const container =
      document.querySelector("#chaptercontainerinner") || document;
    const links = Array.from(container.querySelectorAll("a.listchapitem.vip"));
    const all = [];
    const numbered = [];
    const nonNumbered = [];
    const seenIds = new Set();

    for (const link of links) {
      const id = cleanText(link.getAttribute("id") || "");
      if (!id || seenIds.has(id)) {
        continue;
      }
      seenIds.add(id);
      const title = cleanText(
        link.textContent || link.getAttribute("title") || id
      );
      const entry = {
        id,
        title,
        href: `/truyen/${bookKey}/${id}/`,
      };
      all.push(entry);
      if (NUMBERED_CHAPTER_RE.test(title)) {
        numbered.push(entry);
      } else {
        nonNumbered.push(entry);
      }
    }
    return { all, numbered, nonNumbered };
  }

  function injectStyles() {
    if (document.getElementById("stv-uh-styles")) {
      return;
    }
    const style = document.createElement("style");
    style.id = "stv-uh-styles";
    style.textContent = `
      #stv-unlock-helper-panel {
        position: fixed;
        right: 16px;
        bottom: 16px;
        width: 276px;
        background: #1a1d24;
        color: #e8ecf1;
        border: 1px solid #394150;
        border-radius: 8px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        font: 12px/1.4 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
        z-index: 2147483647;
        user-select: none;
        overflow: hidden;
      }
      #stv-unlock-helper-panel * {
        box-sizing: border-box;
      }
      .stv-uh-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 7px 10px;
        background: #232833;
        border-bottom: 1px solid #394150;
        cursor: move;
        font-weight: 600;
        font-size: 12px;
      }
      .stv-uh-header-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .stv-uh-toc-link {
        color: #7cc4ff;
        text-decoration: none;
        font-size: 11px;
        font-weight: 500;
      }
      .stv-uh-toc-link:hover {
        text-decoration: underline;
      }
      .stv-uh-toggle {
        background: transparent;
        color: #cbd5e1;
        border: 1px solid #475569;
        border-radius: 4px;
        width: 20px;
        height: 20px;
        line-height: 16px;
        text-align: center;
        cursor: pointer;
        padding: 0;
        font-size: 13px;
      }
      .stv-uh-toggle:hover {
        background: #334155;
      }
      .stv-uh-body {
        padding: 9px 10px 10px;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      #stv-unlock-helper-panel.stv-uh-collapsed .stv-uh-body {
        display: none;
      }
      .stv-uh-stats {
        background: #13161c;
        border: 1px solid #2c3340;
        border-radius: 5px;
        padding: 6px 8px;
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 2px 8px;
        font-size: 11.5px;
      }
      .stv-uh-stats-label {
        color: #9aa4b2;
      }
      .stv-uh-stats-val {
        color: #f1f5f9;
        font-weight: 600;
        text-align: right;
      }
      .stv-uh-row {
        display: grid;
        grid-template-columns: 1fr 1fr 1fr;
        gap: 6px;
      }
      .stv-uh-field {
        display: flex;
        flex-direction: column;
        gap: 2px;
        font-size: 11px;
        color: #cbd5e1;
      }
      .stv-uh-field input[type="number"] {
        width: 100%;
        padding: 4px 6px;
        border-radius: 4px;
        border: 1px solid #475569;
        background: #0f1217;
        color: #f1f5f9;
        font-size: 12px;
      }
      .stv-uh-check {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 11.5px;
        color: #cbd5e1;
        cursor: pointer;
      }
      .stv-uh-btns {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 5px;
      }
      .stv-uh-btns-3 {
        display: grid;
        grid-template-columns: 1fr 1fr 1fr;
        gap: 5px;
      }
      .stv-uh-btn {
        border: 1px solid #475569;
        border-radius: 4px;
        padding: 5px 6px;
        background: #2b3240;
        color: #f1f5f9;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
      }
      .stv-uh-btn:hover {
        background: #3a4456;
      }
      .stv-uh-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
        pointer-events: none;
      }
      .stv-uh-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 6px;
        border-radius: 999px;
        border: 1px solid #64748b;
        background: #334155;
        color: #e2e8f0;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.02em;
        white-space: nowrap;
      }
      .stv-uh-badge-running {
        background: #14532d;
        border-color: #22c55e;
        color: #bbf7d0;
      }
      .stv-uh-badge-paused {
        background: #78350f;
        border-color: #f59e0b;
        color: #fde68a;
      }
      .stv-uh-badge-captcha {
        background: #7f1d1d;
        border-color: #ef4444;
        color: #fecaca;
      }
      .stv-uh-badge-done {
        background: #1e3a8a;
        border-color: #3b82f6;
        color: #bfdbfe;
      }
      .stv-uh-badge-idle {
        background: #334155;
        border-color: #64748b;
        color: #e2e8f0;
      }
      .stv-uh-title-wrap {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .stv-uh-btn-primary {
        background: #1d4ed8;
        border-color: #2563eb;
      }
      .stv-uh-btn-primary:hover {
        background: #2563eb;
      }
      .stv-uh-btn-warn {
        background: #92400e;
        border-color: #b45309;
      }
      .stv-uh-btn-warn:hover {
        background: #b45309;
      }
      .stv-uh-btn-danger {
        background: #7f1d1d;
        border-color: #991b1b;
      }
      .stv-uh-btn-danger:hover {
        background: #991b1b;
      }
      .stv-uh-status {
        font-size: 11px;
        color: #cbd5e1;
        background: #13161c;
        border: 1px solid #2c3340;
        border-radius: 4px;
        padding: 5px 7px;
        word-break: break-word;
      }
      .stv-uh-status.stv-uh-alert {
        border-color: #d97706;
        background: #2b1f0e;
        color: #fde68a;
      }
      .stv-uh-status.stv-uh-ok {
        border-color: #16a34a;
        background: #0f2418;
        color: #bbf7d0;
      }
    `;
    document.head.appendChild(style);
  }

  function makeEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function addStatRow(grid, label) {
    const labelEl = makeEl("div", "stv-uh-stats-label", label);
    const valEl = makeEl("div", "stv-uh-stats-val", "0");
    grid.appendChild(labelEl);
    grid.appendChild(valEl);
    return valEl;
  }

  function attachDrag(panel, header, uiPrefs) {
    if (uiPrefs.left !== null && uiPrefs.top !== null) {
      const maxLeft = Math.max(0, window.innerWidth - 60);
      const maxTop = Math.max(0, window.innerHeight - 36);
      panel.style.left = `${Math.min(Math.max(0, uiPrefs.left), maxLeft)}px`;
      panel.style.top = `${Math.min(Math.max(0, uiPrefs.top), maxTop)}px`;
      panel.style.right = "auto";
      panel.style.bottom = "auto";
    }

    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    header.addEventListener("mousedown", (ev) => {
      if (ev.target.closest("button, a, input")) {
        return;
      }
      const rect = panel.getBoundingClientRect();
      dragging = true;
      offsetX = ev.clientX - rect.left;
      offsetY = ev.clientY - rect.top;
      panel.style.left = `${rect.left}px`;
      panel.style.top = `${rect.top}px`;
      panel.style.right = "auto";
      panel.style.bottom = "auto";
      ev.preventDefault();
    });

    window.addEventListener("mousemove", (ev) => {
      if (!dragging) return;
      const maxLeft = Math.max(0, window.innerWidth - panel.offsetWidth);
      const maxTop = Math.max(0, window.innerHeight - panel.offsetHeight);
      const nextLeft = Math.min(Math.max(0, ev.clientX - offsetX), maxLeft);
      const nextTop = Math.min(Math.max(0, ev.clientY - offsetY), maxTop);
      panel.style.left = `${nextLeft}px`;
      panel.style.top = `${nextTop}px`;
    });

    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      const rect = panel.getBoundingClientRect();
      uiPrefs.left = Math.round(rect.left);
      uiPrefs.top = Math.round(rect.top);
      saveUiPrefs(uiPrefs);
    });
  }

  function createPanelShell(titleText, tocHref, uiPrefs) {
    injectStyles();
    const existing = document.getElementById("stv-unlock-helper-panel");
    if (existing) existing.remove();

    const panel = makeEl("div");
    panel.id = "stv-unlock-helper-panel";
    if (uiPrefs.collapsed) {
      panel.classList.add("stv-uh-collapsed");
    }

    const header = makeEl("div", "stv-uh-header");
    const titleWrap = makeEl("div", "stv-uh-title-wrap");
    titleWrap.appendChild(makeEl("span", "", titleText));
    const badgeEl = makeEl("span", "stv-uh-badge stv-uh-badge-idle", "● IDLE");
    titleWrap.appendChild(badgeEl);
    header.appendChild(titleWrap);

    const actions = makeEl("div", "stv-uh-header-actions");
    if (tocHref) {
      const tocLink = makeEl("a", "stv-uh-toc-link", "TOC");
      tocLink.href = tocHref;
      actions.appendChild(tocLink);
    }
    const toggleBtn = makeEl(
      "button",
      "stv-uh-toggle",
      uiPrefs.collapsed ? "+" : "–"
    );
    toggleBtn.type = "button";
    toggleBtn.title = "Collapse / expand";
    toggleBtn.addEventListener("click", () => {
      uiPrefs.collapsed = !uiPrefs.collapsed;
      panel.classList.toggle("stv-uh-collapsed", uiPrefs.collapsed);
      toggleBtn.textContent = uiPrefs.collapsed ? "+" : "–";
      saveUiPrefs(uiPrefs);
    });
    actions.appendChild(toggleBtn);
    header.appendChild(actions);

    const body = makeEl("div", "stv-uh-body");
    panel.appendChild(header);
    panel.appendChild(body);
    document.body.appendChild(panel);
    attachDrag(panel, header, uiPrefs);

    return { panel, body, badgeEl };
  }

  const TITLE_PREFIX_RE = /^\[(?:▶ [^\]]+|❚❚ PAUSED|⚠ CAPTCHA|✓ DONE)\]\s*/;
  const BASE_DOC_TITLE = document.title.replace(TITLE_PREFIX_RE, "");

  const BADGE_CONFIG = {
    running: { cls: "stv-uh-badge-running", label: "● RUNNING" },
    paused: { cls: "stv-uh-badge-paused", label: "❚❚ PAUSED" },
    captcha: { cls: "stv-uh-badge-captcha", label: "⚠ CAPTCHA" },
    done: { cls: "stv-uh-badge-done", label: "✓ DONE" },
    idle: { cls: "stv-uh-badge-idle", label: "● IDLE" },
  };

  function applyIndicator(badgeEl, mode, state) {
    const key = BADGE_CONFIG[mode] ? mode : "idle";
    const cfg = BADGE_CONFIG[key];
    badgeEl.className = `stv-uh-badge ${cfg.cls}`;
    badgeEl.textContent = cfg.label;
    if (key === "running") {
      document.title = `[▶ ${state.usedToday}/${state.dailyLimit}] ${BASE_DOC_TITLE}`;
    } else if (key === "paused") {
      document.title = `[❚❚ PAUSED] ${BASE_DOC_TITLE}`;
    } else if (key === "captcha") {
      document.title = `[⚠ CAPTCHA] ${BASE_DOC_TITLE}`;
    } else if (key === "done") {
      document.title = `[✓ DONE] ${BASE_DOC_TITLE}`;
    } else {
      document.title = BASE_DOC_TITLE;
    }
  }

  function setStatus(el, text, tone) {
    el.textContent = text;
    el.className = "stv-uh-status";
    if (tone === "alert") el.classList.add("stv-uh-alert");
    if (tone === "ok") el.classList.add("stv-uh-ok");
  }

  function initTocMode(route, state, uiPrefs) {
    const { body, badgeEl } = createPanelShell("STV Helper", null, uiPrefs);

    const stats = makeEl("div", "stv-uh-stats");
    const lockedVal = addStatRow(stats, "Locked VIP total");
    const numberedVal = addStatRow(stats, "Numbered chapters");
    const skippedVal = addStatRow(stats, "Auto-skipped notes");
    const quotaVal = addStatRow(stats, "Used today");
    const queueVal = addStatRow(stats, "In queue");
    body.appendChild(stats);

    const inputsRow = makeEl("div", "stv-uh-row");
    inputsRow.style.gridTemplateColumns = "1fr 1fr";
    const limitWrap = makeEl("label", "stv-uh-field", "Daily limit");
    const limitInput = makeEl("input");
    limitInput.type = "number";
    limitInput.min = "1";
    limitInput.step = "1";
    limitInput.value = String(state.dailyLimit);
    limitWrap.appendChild(limitInput);

    const maxQueueWrap = makeEl("label", "stv-uh-field", "Max queue");
    const maxQueueInput = makeEl("input");
    maxQueueInput.type = "number";
    maxQueueInput.min = "0";
    maxQueueInput.step = "1";
    maxQueueInput.title = "0 = unlimited / all";
    maxQueueInput.value = String(state.maxQueue);
    maxQueueWrap.appendChild(maxQueueInput);

    inputsRow.appendChild(limitWrap);
    inputsRow.appendChild(maxQueueWrap);
    body.appendChild(inputsRow);

    const delayRow = makeEl("div", "stv-uh-row");
    delayRow.style.gridTemplateColumns = "1fr 1fr 1fr";
    const delayMinWrap = makeEl("label", "stv-uh-field", "Min ms");
    const delayMinInput = makeEl("input");
    delayMinInput.type = "number";
    delayMinInput.min = "1000";
    delayMinInput.step = "100";
    delayMinInput.value = String(state.delayMinMs);
    delayMinWrap.appendChild(delayMinInput);

    const delayMaxWrap = makeEl("label", "stv-uh-field", "Max ms");
    const delayMaxInput = makeEl("input");
    delayMaxInput.type = "number";
    delayMaxInput.min = "1000";
    delayMaxInput.step = "100";
    delayMaxInput.value = String(state.delayMaxMs);
    delayMaxWrap.appendChild(delayMaxInput);

    const timeoutWrap = makeEl("label", "stv-uh-field", "Timeout (s)");
    const timeoutInput = makeEl("input");
    timeoutInput.type = "number";
    timeoutInput.min = "15";
    timeoutInput.step = "5";
    timeoutInput.value = String(state.loadTimeoutSec);
    timeoutWrap.appendChild(timeoutInput);

    delayRow.appendChild(delayMinWrap);
    delayRow.appendChild(delayMaxWrap);
    delayRow.appendChild(timeoutWrap);
    body.appendChild(delayRow);

    const checkWrap = makeEl("label", "stv-uh-check");
    const skipCheck = makeEl("input");
    skipCheck.type = "checkbox";
    skipCheck.checked = uiPrefs.skipNonNumbered;
    checkWrap.appendChild(skipCheck);
    checkWrap.appendChild(makeEl("span", "", "Skip non-numbered chapters"));
    body.appendChild(checkWrap);

    const btns = makeEl("div", "stv-uh-btns");
    const buildBtn = makeEl("button", "stv-uh-btn", "Build Queue");
    const startBtn = makeEl(
      "button",
      "stv-uh-btn stv-uh-btn-primary",
      "Start / Resume"
    );
    const pauseBtn = makeEl("button", "stv-uh-btn stv-uh-btn-warn", "Pause");
    const resetBtn = makeEl(
      "button",
      "stv-uh-btn stv-uh-btn-danger",
      "Reset Queue"
    );
    buildBtn.type = "button";
    startBtn.type = "button";
    pauseBtn.type = "button";
    resetBtn.type = "button";
    btns.appendChild(buildBtn);
    btns.appendChild(startBtn);
    btns.appendChild(pauseBtn);
    btns.appendChild(resetBtn);
    body.appendChild(btns);

    const statusEl = makeEl("div", "stv-uh-status", "Idle");
    body.appendChild(statusEl);

    function syncInputsToState() {
      syncStateFromStorage(state, route.bookKey);
      const lim = Math.floor(Number(limitInput.value));
      const maxQRaw = maxQueueInput.value.trim();
      const maxQ = Math.floor(Number(maxQRaw));
      let dMin = Math.floor(Number(delayMinInput.value));
      let dMax = Math.floor(Number(delayMaxInput.value));
      const tOut = Math.floor(Number(timeoutInput.value));
      if (Number.isFinite(lim) && lim >= 1) state.dailyLimit = lim;
      if (maxQRaw !== "" && Number.isFinite(maxQ) && maxQ >= 0) {
        state.maxQueue = maxQ;
      }
      if (Number.isFinite(dMin) && dMin >= 1000) state.delayMinMs = dMin;
      if (Number.isFinite(dMax) && dMax >= 1000) state.delayMaxMs = dMax;
      if (Number.isFinite(tOut) && tOut > 0) {
        state.loadTimeoutSec = Math.max(15, tOut);
      }
      if (state.delayMinMs > state.delayMaxMs) {
        const tmp = state.delayMinMs;
        state.delayMinMs = state.delayMaxMs;
        state.delayMaxMs = tmp;
      }
      limitInput.value = String(state.dailyLimit);
      maxQueueInput.value = String(state.maxQueue);
      delayMinInput.value = String(state.delayMinMs);
      delayMaxInput.value = String(state.delayMaxMs);
      timeoutInput.value = String(state.loadTimeoutSec);
      uiPrefs.skipNonNumbered = Boolean(skipCheck.checked);
      saveUiPrefs(uiPrefs);
      saveState(state);
    }

    function refreshCounts() {
      const scan = scanLockedChapters(route.bookKey);
      lockedVal.textContent = String(scan.all.length);
      numberedVal.textContent = String(scan.numbered.length);
      skippedVal.textContent = skipCheck.checked
        ? String(scan.nonNumbered.length)
        : "0";
      quotaVal.textContent = `${state.usedToday} / ${state.dailyLimit}`;
      queueVal.textContent = String(state.queue.length);
      pauseBtn.disabled = !state.running;
      return scan;
    }

    function buildQueue() {
      syncInputsToState();
      const scan = scanLockedChapters(route.bookKey);
      if (state.bookKey !== route.bookKey) {
        state.bookKey = route.bookKey;
        state.doneIds = [];
      }
      const doneSet = new Set(state.doneIds);
      const source = skipCheck.checked ? scan.numbered : scan.all;
      const filtered = source.filter((item) => !doneSet.has(item.id));
      const alreadyDoneCount = source.length - filtered.length;
      const capped = state.maxQueue > 0 && filtered.length > state.maxQueue;
      state.queue = capped ? filtered.slice(0, state.maxQueue) : filtered;
      state.skippedCount = skipCheck.checked ? scan.nonNumbered.length : 0;
      saveState(state);
      refreshCounts();
      const capNote = capped
        ? ` (capped to ${state.maxQueue} of ${filtered.length})`
        : "";
      const doneNote =
        alreadyDoneCount > 0 ? `, ${alreadyDoneCount} already done` : "";
      setStatus(
        statusEl,
        `Queue built: ${state.queue.length} queued${capNote}, ${state.skippedCount} skipped${doneNote}.`,
        "ok"
      );
    }

    limitInput.addEventListener("change", () => {
      syncInputsToState();
      refreshCounts();
    });
    maxQueueInput.addEventListener("change", () => {
      syncInputsToState();
      refreshCounts();
    });
    delayMinInput.addEventListener("change", () => {
      syncInputsToState();
      refreshCounts();
    });
    delayMaxInput.addEventListener("change", () => {
      syncInputsToState();
      refreshCounts();
    });
    timeoutInput.addEventListener("change", () => {
      syncInputsToState();
      refreshCounts();
    });
    skipCheck.addEventListener("change", () => {
      uiPrefs.skipNonNumbered = Boolean(skipCheck.checked);
      saveUiPrefs(uiPrefs);
      refreshCounts();
    });

    buildBtn.addEventListener("click", buildQueue);

    startBtn.addEventListener("click", () => {
      syncInputsToState();
      if (isCaptchaVisible()) {
        state.running = false;
        saveState(state);
        pauseBtn.disabled = true;
        applyIndicator(badgeEl, "captcha", state);
        setStatus(statusEl, CAPTCHA_PAUSED_STATUS, "alert");
        return;
      }
      if (state.bookKey !== route.bookKey || state.queue.length === 0) {
        buildQueue();
      } else {
        const doneSet = new Set(state.doneIds);
        const filtered = state.queue.filter((item) => !doneSet.has(item.id));
        if (filtered.length !== state.queue.length) {
          state.queue = filtered;
          saveState(state);
          refreshCounts();
        }
      }
      if (state.usedToday >= state.dailyLimit) {
        state.running = false;
        saveState(state);
        pauseBtn.disabled = true;
        applyIndicator(badgeEl, "done", state);
        setStatus(statusEl, "Done / Daily limit reached", "ok");
        return;
      }
      if (state.queue.length === 0) {
        state.running = false;
        saveState(state);
        pauseBtn.disabled = true;
        applyIndicator(badgeEl, "done", state);
        setStatus(statusEl, "No locked chapters left to queue.", "ok");
        return;
      }
      state.running = true;
      saveState(state);
      pauseBtn.disabled = false;
      applyIndicator(badgeEl, "running", state);
      const next = state.queue[0];
      setStatus(statusEl, `Opening ${next.title}...`, "ok");
      window.location.href = next.href;
    });

    pauseBtn.addEventListener("click", () => {
      mutateAndSaveState(state, route.bookKey, (s) => {
        s.running = false;
      });
      pauseBtn.disabled = true;
      refreshCounts();
      applyIndicator(badgeEl, "paused", state);
      setStatus(statusEl, "Paused", null);
    });

    resetBtn.addEventListener("click", () => {
      mutateAndSaveState(state, route.bookKey, (s) => {
        s.running = false;
        s.bookKey = route.bookKey;
        s.maxQueue = DEFAULT_MAX_QUEUE;
        s.delayMinMs = DEFAULT_DELAY_MIN_MS;
        s.delayMaxMs = DEFAULT_DELAY_MAX_MS;
        s.loadTimeoutSec = DEFAULT_LOAD_TIMEOUT_SEC;
        s.queue = [];
        s.doneIds = [];
        s.skippedCount = 0;
      });
      maxQueueInput.value = String(state.maxQueue);
      delayMinInput.value = String(state.delayMinMs);
      delayMaxInput.value = String(state.delayMaxMs);
      timeoutInput.value = String(state.loadTimeoutSec);
      refreshCounts();
      applyIndicator(badgeEl, "idle", state);
      setStatus(statusEl, "Queue reset.", null);
    });

    refreshCounts();
    if (isCaptchaVisible()) {
      mutateAndSaveState(state, route.bookKey, (s) => {
        s.running = false;
      });
      pauseBtn.disabled = true;
      applyIndicator(badgeEl, "captcha", state);
      setStatus(statusEl, CAPTCHA_PAUSED_STATUS, "alert");
    } else if (state.running && state.queue.length > 0) {
      mutateAndSaveState(state, route.bookKey, (s) => {
        s.running = false;
      });
      pauseBtn.disabled = true;
      applyIndicator(badgeEl, "paused", state);
      setStatus(
        statusEl,
        `Active queue (${state.queue.length} left). Click Start / Resume to continue.`,
        "ok"
      );
    } else if (state.usedToday >= state.dailyLimit) {
      applyIndicator(badgeEl, "done", state);
      setStatus(statusEl, "Done / Daily limit reached", "ok");
    } else {
      applyIndicator(badgeEl, "idle", state);
    }

    window.addEventListener("storage", (ev) => {
      if (ev.key !== STORAGE_KEY) return;
      if (ev.newValue === null) {
        Object.assign(state, createDefaultState(route.bookKey));
      } else {
        syncStateFromStorage(state, route.bookKey);
      }
      limitInput.value = String(state.dailyLimit);
      maxQueueInput.value = String(state.maxQueue);
      delayMinInput.value = String(state.delayMinMs);
      delayMaxInput.value = String(state.delayMaxMs);
      timeoutInput.value = String(state.loadTimeoutSec);
      refreshCounts();
      if (isCaptchaVisible()) {
        applyIndicator(badgeEl, "captcha", state);
      } else if (state.running && state.queue.length > 0) {
        applyIndicator(badgeEl, "running", state);
      } else if (state.usedToday >= state.dailyLimit) {
        applyIndicator(badgeEl, "done", state);
        setStatus(statusEl, "Done / Daily limit reached", "ok");
      } else if (state.queue.length > 0) {
        applyIndicator(badgeEl, "paused", state);
      } else {
        applyIndicator(badgeEl, "idle", state);
      }
    });

    const observerTarget = document.querySelector("#chaptercontainerinner");
    if (observerTarget) {
      const obs = new MutationObserver(() => {
        refreshCounts();
      });
      obs.observe(observerTarget, { childList: true, subtree: true });
    }
  }

  function initReaderMode(route, state, uiPrefs) {
    const tocHref = `/truyen/${route.bookKey}/`;
    const { body, badgeEl } = createPanelShell("STV Helper", tocHref, uiPrefs);

    const stats = makeEl("div", "stv-uh-stats");
    const quotaVal = addStatRow(stats, "Used today");
    const remainingVal = addStatRow(stats, "Remaining in queue");
    const skippedVal = addStatRow(stats, "Skipped");
    const chapVal = addStatRow(stats, "Chapter ID");
    body.appendChild(stats);

    const btns = makeEl("div", "stv-uh-btns-3");
    const resumeBtn = makeEl(
      "button",
      "stv-uh-btn stv-uh-btn-primary",
      "Resume"
    );
    const pauseBtn = makeEl("button", "stv-uh-btn stv-uh-btn-warn", "Pause");
    const skipBtn = makeEl("button", "stv-uh-btn", "Skip This");
    resumeBtn.type = "button";
    pauseBtn.type = "button";
    skipBtn.type = "button";
    btns.appendChild(resumeBtn);
    btns.appendChild(pauseBtn);
    btns.appendChild(skipBtn);
    body.appendChild(btns);

    const statusEl = makeEl("div", "stv-uh-status", "Idle");
    body.appendChild(statusEl);

    let pollTimer = null;
    let navTimer = null;
    let countdownTimer = null;

    function stopTimers() {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (navTimer !== null) {
        clearTimeout(navTimer);
        navTimer = null;
      }
      if (countdownTimer !== null) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    }

    function isCurrentChapterQueued() {
      return (
        state.bookKey === route.bookKey &&
        Boolean(route.chapId) &&
        state.queue.some((i) => i.id === route.chapId)
      );
    }

    function syncButtons() {
      resumeBtn.disabled = Boolean(state.running) || state.queue.length === 0;
      pauseBtn.disabled = !state.running;
    }

    function refreshStats() {
      quotaVal.textContent = `${state.usedToday} / ${state.dailyLimit}`;
      remainingVal.textContent = String(state.queue.length);
      skippedVal.textContent = String(state.skippedCount);
      chapVal.textContent = route.chapId || "-";
      syncButtons();
    }

    function pauseForCaptcha() {
      stopTimers();
      mutateAndSaveState(state, route.bookKey, (s) => {
        s.running = false;
      });
      refreshStats();
      applyIndicator(badgeEl, "captcha", state);
      setStatus(statusEl, CAPTCHA_PAUSED_STATUS, "alert");
    }

    function scheduleNextNavigation() {
      stopTimers();
      syncStateFromStorage(state, route.bookKey);
      if (state.usedToday >= state.dailyLimit || state.queue.length === 0) {
        mutateAndSaveState(state, route.bookKey, (s) => {
          s.running = false;
        });
        refreshStats();
        applyIndicator(badgeEl, "done", state);
        setStatus(statusEl, "Done / Daily limit reached", "ok");
        return;
      }
      const next = state.queue[0];
      const waitMs = getRandomDelayMs(state.delayMinMs, state.delayMaxMs);
      const deadline = Date.now() + waitMs;
      applyIndicator(badgeEl, "running", state);
      syncButtons();

      const updateWaitText = () => {
        if (!state.running) {
          stopTimers();
          return;
        }
        if (isCaptchaVisible()) {
          pauseForCaptcha();
          return;
        }
        const secsLeft = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        setStatus(
          statusEl,
          `Unlocked! Next (${next.id}) in ${secsLeft}s...`,
          "ok"
        );
      };

      updateWaitText();
      countdownTimer = setInterval(updateWaitText, 1000);
      navTimer = setTimeout(() => {
        stopTimers();
        syncStateFromStorage(state, route.bookKey);
        if (!state.running) {
          refreshStats();
          applyIndicator(badgeEl, "paused", state);
          return;
        }
        if (isCaptchaVisible()) {
          pauseForCaptcha();
          return;
        }
        if (state.usedToday >= state.dailyLimit || state.queue.length === 0) {
          mutateAndSaveState(state, route.bookKey, (s) => {
            s.running = false;
          });
          refreshStats();
          applyIndicator(badgeEl, "done", state);
          setStatus(statusEl, "Done / Daily limit reached", "ok");
          return;
        }
        if (state.bookKey !== route.bookKey) {
          refreshStats();
          applyIndicator(badgeEl, "idle", state);
          setStatus(
            statusEl,
            "Idle — active queue belongs to another book.",
            null
          );
          return;
        }
        window.location.href = state.queue[0].href;
      }, waitMs);
    }

    function markCurrentDoneAndAdvance() {
      syncStateFromStorage(state, route.bookKey);
      if (!isCurrentChapterQueued()) {
        stopTimers();
        if (state.bookKey === route.bookKey) {
          mutateAndSaveState(state, route.bookKey, (s) => {
            s.running = false;
          });
        }
        refreshStats();
        applyIndicator(badgeEl, "paused", state);
        setStatus(
          statusEl,
          "Paused: chapter is not in active queue for this book.",
          "alert"
        );
        return;
      }
      mutateAndSaveState(state, route.bookKey, (s) => {
        const chapId = route.chapId;
        if (chapId && !s.doneIds.includes(chapId)) {
          s.doneIds.push(chapId);
          s.usedToday += 1;
        }
        if (chapId) {
          s.queue = s.queue.filter((item) => item.id !== chapId);
        }
      });
      refreshStats();
      scheduleNextNavigation();
    }

    function startPolling() {
      stopTimers();
      syncStateFromStorage(state, route.bookKey);
      if (isCaptchaVisible()) {
        pauseForCaptcha();
        return;
      }
      if (state.usedToday >= state.dailyLimit) {
        mutateAndSaveState(state, route.bookKey, (s) => {
          s.running = false;
        });
        refreshStats();
        applyIndicator(badgeEl, "done", state);
        setStatus(statusEl, "Done / Daily limit reached", "ok");
        return;
      }

      // If this chapter was already processed and queue still has items, move on.
      if (
        state.bookKey === route.bookKey &&
        route.chapId &&
        state.doneIds.includes(route.chapId) &&
        !state.queue.some((item) => item.id === route.chapId)
      ) {
        scheduleNextNavigation();
        return;
      }

      const timeoutSec = Math.max(
        15,
        Math.floor(Number(state.loadTimeoutSec) || DEFAULT_LOAD_TIMEOUT_SEC)
      );
      const timeoutMs = timeoutSec * 1000;
      const startedAt = Date.now();
      let lastShownSec = -1;
      applyIndicator(badgeEl, "running", state);
      syncButtons();

      const tick = () => {
        if (!state.running) {
          stopTimers();
          return;
        }
        if (isCaptchaVisible()) {
          pauseForCaptcha();
          return;
        }
        if (isChapterLoaded()) {
          stopTimers();
          markCurrentDoneAndAdvance();
          return;
        }
        const elapsed = Date.now() - startedAt;
        if (elapsed >= timeoutMs) {
          stopTimers();
          mutateAndSaveState(state, route.bookKey, (s) => {
            s.running = false;
          });
          refreshStats();
          applyIndicator(badgeEl, "paused", state);
          setStatus(
            statusEl,
            `Paused: timed out after ${timeoutSec}s — click Resume to re-check.`,
            "alert"
          );
          return;
        }
        const elapsedSec = Math.min(timeoutSec, Math.floor(elapsed / 1000));
        if (elapsedSec !== lastShownSec) {
          lastShownSec = elapsedSec;
          setStatus(
            statusEl,
            `Loading chapter... ${elapsedSec}s / ${timeoutSec}s`,
            null
          );
        }
      };

      tick();
      if (state.running && navTimer === null && pollTimer === null) {
        pollTimer = setInterval(tick, POLL_INTERVAL_MS);
      }
    }

    resumeBtn.addEventListener("click", () => {
      syncStateFromStorage(state, route.bookKey);
      if (isCaptchaVisible()) {
        if (isCurrentChapterQueued()) {
          pauseForCaptcha();
        } else {
          refreshStats();
          applyIndicator(badgeEl, "captcha", state);
          setStatus(statusEl, CAPTCHA_PAUSED_STATUS, "alert");
        }
        return;
      }
      if (state.queue.length === 0) {
        refreshStats();
        applyIndicator(badgeEl, "idle", state);
        setStatus(statusEl, "Queue empty — open TOC to build queue.", null);
        return;
      }
      if (!isCurrentChapterQueued()) {
        refreshStats();
        applyIndicator(badgeEl, "paused", state);
        setStatus(
          statusEl,
          state.bookKey !== route.bookKey
            ? "Cannot resume: active queue belongs to another book."
            : "Cannot resume: this chapter is not in the active queue.",
          "alert"
        );
        return;
      }
      if (state.usedToday >= state.dailyLimit) {
        mutateAndSaveState(state, route.bookKey, (s) => {
          s.running = false;
        });
        refreshStats();
        applyIndicator(badgeEl, "done", state);
        setStatus(statusEl, "Done / Daily limit reached", "ok");
        return;
      }
      mutateAndSaveState(state, route.bookKey, (s) => {
        s.running = true;
      });
      refreshStats();
      startPolling();
    });

    pauseBtn.addEventListener("click", () => {
      stopTimers();
      mutateAndSaveState(state, route.bookKey, (s) => {
        s.running = false;
      });
      refreshStats();
      applyIndicator(badgeEl, "paused", state);
      setStatus(statusEl, "Paused", null);
    });

    skipBtn.addEventListener("click", () => {
      syncStateFromStorage(state, route.bookKey);
      if (!isCurrentChapterQueued()) {
        refreshStats();
        setStatus(
          statusEl,
          state.bookKey !== route.bookKey
            ? "Cannot skip: active queue belongs to another book."
            : "Cannot skip: this chapter is not in the active queue.",
          "alert"
        );
        return;
      }
      stopTimers();
      mutateAndSaveState(state, route.bookKey, (s) => {
        if (route.chapId) {
          s.queue = s.queue.filter((item) => item.id !== route.chapId);
        }
        s.skippedCount += 1;
      });
      refreshStats();
      if (state.queue.length > 0 && state.usedToday < state.dailyLimit) {
        applyIndicator(badgeEl, state.running ? "running" : "paused", state);
        setStatus(statusEl, `Skipped. Opening ${state.queue[0].id}...`, null);
        window.location.href = state.queue[0].href;
      } else {
        mutateAndSaveState(state, route.bookKey, (s) => {
          s.running = false;
        });
        refreshStats();
        applyIndicator(badgeEl, "done", state);
        setStatus(statusEl, "Done / Daily limit reached", "ok");
      }
    });

    window.addEventListener("storage", (ev) => {
      if (ev.key !== STORAGE_KEY) return;
      const wasRunning = state.running;
      if (ev.newValue === null) {
        Object.assign(state, createDefaultState(route.bookKey));
      } else {
        syncStateFromStorage(state, route.bookKey);
      }
      if (!state.running || !isCurrentChapterQueued()) {
        stopTimers();
      }
      refreshStats();
      if (isCaptchaVisible()) {
        applyIndicator(badgeEl, "captcha", state);
        setStatus(statusEl, CAPTCHA_PAUSED_STATUS, "alert");
      } else if (!state.running && wasRunning) {
        applyIndicator(badgeEl, "paused", state);
        setStatus(statusEl, "Paused from another tab.", null);
      } else if (state.usedToday >= state.dailyLimit) {
        applyIndicator(badgeEl, "done", state);
        setStatus(statusEl, "Done / Daily limit reached", "ok");
      } else if (state.queue.length === 0) {
        applyIndicator(badgeEl, "idle", state);
        setStatus(statusEl, "Queue empty — open TOC to build queue.", null);
      } else if (state.running && isCurrentChapterQueued()) {
        applyIndicator(badgeEl, "running", state);
      } else if (!isCurrentChapterQueued()) {
        applyIndicator(badgeEl, "idle", state);
      } else {
        applyIndicator(badgeEl, "paused", state);
      }
    });

    window.addEventListener("beforeunload", stopTimers);
    window.addEventListener("pagehide", stopTimers);

    refreshStats();

    if (isCaptchaVisible()) {
      if (isCurrentChapterQueued()) {
        pauseForCaptcha();
      } else {
        applyIndicator(badgeEl, "captcha", state);
        setStatus(statusEl, CAPTCHA_PAUSED_STATUS, "alert");
      }
    } else if (state.running && isCurrentChapterQueued()) {
      startPolling();
    } else if (state.usedToday >= state.dailyLimit) {
      applyIndicator(badgeEl, "done", state);
      setStatus(statusEl, "Done / Daily limit reached", "ok");
    } else if (state.queue.length === 0) {
      applyIndicator(badgeEl, "idle", state);
      setStatus(statusEl, "Queue empty — open TOC to build queue.", null);
    } else if (!isCurrentChapterQueued()) {
      applyIndicator(badgeEl, "idle", state);
      setStatus(
        statusEl,
        state.bookKey !== route.bookKey
          ? "Idle — active queue belongs to another book."
          : "Idle — this chapter is not in the active queue.",
        null
      );
    } else {
      applyIndicator(badgeEl, "paused", state);
      setStatus(statusEl, "Paused — click Resume to continue.", null);
    }
  }

  function main() {
    const route = parseRoute(window.location.pathname);
    if (!route) return;
    const state = loadState(route.bookKey);
    const uiPrefs = loadUiPrefs();

    if (route.mode === "toc") {
      initTocMode(route, state, uiPrefs);
    } else if (route.mode === "reader") {
      initReaderMode(route, state, uiPrefs);
    }
  }

  main();
})();
