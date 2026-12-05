// ==UserScript==
// @name         B站屏蔽助手
// @namespace    https://github.com/Diliving/Bilibili_block
// @version      1.0.0
// @description  按关键词/正则屏蔽 B 站视频卡片、UP 主、弹幕、评论、直播和广告，支持页面内管理面板
// @author       Bilibili Block contributors
// @match        *://*.bilibili.com/*
// @match        *://bilibili.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @grant        unsafeWindow
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * B站屏蔽助手
   *
   * 设计原则：
   * 1. 只做本地 DOM 过滤，不修改网络请求，不接触账号。
   * 2. 视频卡片/弹幕/评论均采用“适配器 + MutationObserver”方式，
   *    B站改版后只需要集中修改下面的选择器。
   * 3. 评论（尤其是 2026 年后的 bili-comments Lit 组件）大量使用
   *    Shadow DOM，脚本会递归发现并监听开放的 shadowRoot。
   * 4. 面板使用 Shadow DOM 隔离样式，不污染 B 站页面。
   * ------------------------------------------------------------------ */

  const VERSION = '1.0.0';
  const STORAGE_KEY = 'bb_config_v1';
  const PANEL_HOST_ID = 'bb-panel-host';
  const BLOCK_ATTR = 'data-bb-blocked';
  const REASON_ATTR = 'data-bb-reason';
  const MAX_RULES = 500;
  const MAX_WHITELIST = 100;
  const MAX_PATTERN_LEN = 200;

  const pageWindow = (() => {
    try {
      return typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    } catch (err) {
      return window;
    }
  })();

  // 防止同一页面被重复注入（例如脚本管理器热更新或 SPA 重载）
  try {
    if (pageWindow.__bbInstalled || document.getElementById(PANEL_HOST_ID)) return;
    pageWindow.__bbInstalled = true;
  } catch (err) {
    if (document.getElementById(PANEL_HOST_ID)) return;
  }

  /* ------------------------------------------------------------------ *
   * 常量与选择器
   * ------------------------------------------------------------------ */

  const SCOPES = {
    all: '全部位置',
    video: '视频卡片',
    title: '仅标题',
    uploader: '仅 UP 主',
    live: '仅直播',
    danmaku: '仅弹幕',
    comment: '仅评论'
  };

  const MODES = {
    keyword: '关键词',
    regex: '正则'
  };

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    cards: true,
    uploader: true,
    danmaku: true,
    comments: true,
    liveCards: true,
    ads: true,
    action: 'hide',
    showBadge: true,
    debug: false
  });

  const DEFAULT_STATUS = 'Alt+B 快速开关面板';

  // 视频 / 直播卡片适配器。
  // root 会被整体隐藏，title / author 只用于读取文本。
  const CARD_ADAPTERS = [
    {
      key: 'feed',
      name: '首页信息流',
      root: '.feed-card, .bili-feed-card',
      title: ['.bili-video-card__info--tit', '.title'],
      author: ['.bili-video-card__info--author', '.up-name'],
      kind: 'video'
    },
    {
      key: 'bili-video-card',
      name: '视频卡片',
      root: '.bili-video-card',
      title: ['.bili-video-card__info--tit', '.bili-video-card__info--title'],
      author: ['.bili-video-card__info--author', '.bili-video-card__info--name'],
      kind: 'video'
    },
    {
      key: 'search',
      name: '搜索列表',
      root: '.video-list-item',
      title: ['.bili-video-card__info--tit', '.title'],
      author: ['.bili-video-card__info--author', '.up-name'],
      kind: 'video'
    },
    {
      key: 'rec',
      name: '视频页相关推荐',
      root: '.video-page-card-small',
      title: ['.info .title', '.title'],
      author: ['.upname', '.up-name', '.name'],
      kind: 'video'
    },
    {
      key: 'rank',
      name: '排行榜',
      root: '.rank-item',
      title: ['.info .title', '.title'],
      author: ['.up-name', '.upname'],
      kind: 'video'
    },
    {
      key: 'media',
      name: '番剧 / 影视卡片',
      root: '.media-item-col, .media-card',
      title: ['.media-card-content-head-title a', '.media-card-content-head-title'],
      author: [],
      kind: 'video',
      requireVideoLink: true
    },
    {
      key: 'game',
      name: '游戏 / 活动卡片',
      root: '.activity-game-list-item, .game-card, .activity-card',
      title: ['.game-card-content-head-title', '.activity-card-content-head-title', '.title'],
      author: [],
      kind: 'video'
    },
    {
      key: 'user-video',
      name: '用户视频卡片',
      root: '.b-user-video-card',
      title: ['.user-name', '.user-video-desc', '.user-video-desc-text'],
      author: ['.user-name'],
      kind: 'video',
      allowContainer: true
    },
    {
      key: 'dynamic',
      name: '动态视频',
      root: '.bili-dyn-card-video',
      title: ['.bili-dyn-card-video__title', '.bili-dyn-card-video__title-text'],
      author: ['.bili-dyn-card-video__author', '.bili-dyn-title__text'],
      kind: 'video'
    },
    {
      key: 'list',
      name: '稍后再看 / 收藏夹',
      root: '.av-item, .video-card-common, .watch-later-video',
      title: ['.title', '.av-title', '.meta-title'],
      author: ['.up-name', '.name', '.author'],
      kind: 'video',
      requireVideoLink: true
    },
    {
      key: 'space',
      name: '空间 / 旧版卡片',
      root: '.small-item',
      title: ['.title', '.meta-title'],
      author: ['.up-name', '.name', '.author'],
      kind: 'video',
      requireVideoLink: true
    },
    {
      key: 'live',
      name: '直播卡片',
      root: '.bili-live-card, .b-user-live-card',
      title: ['.bili-live-card__info--tit', '.bili-live-card__info--text', '.live-title', '.title'],
      author: ['.bili-live-card__info--uname', '.bili-live-card__info--author', '.live-desc', '.uname'],
      kind: 'live'
    }
  ];

  const CARD_ROOT_SELECTOR = CARD_ADAPTERS.map((adapter) => adapter.root).join(',');
  const LIVE_ADAPTER = CARD_ADAPTERS.find((adapter) => adapter.kind === 'live');

  const AD_SELECTORS = [
    '.bili-video-card__info--ad',
    '.bili-video-card__info--ad-tag',
    '.bili-video-card__stats--ad',
    '.ad-report',
    '.ad-card',
    '.ad-floor',
    '#slide_ad',
    '.slide-ad-exp',
    '.video-page-ad',
    '.video-page-special-card',
    '.banner-ad',
    '.popup-ad',
    '.brand-ad-list',
    '.brand-ad-pic-card',
    '.floor-single-card',
    '[data-ad-report]',
    '[class*="ad-report"]',
    '[class*="ad-floor"]',
    '[class*="video-page-ad"]',
    'a[href*="cm.bilibili.com"]',
    'a[href*="ad.bilibili.com"]'
  ];

  // 搜索结果页、视频页等位置的独立品牌广告 / 横幅广告容器
  const PROMO_SELECTOR = [
    '.ad-report',
    '[class*="ad-report"]',
    '.ad-floor',
    '[class*="ad-floor"]',
    '#slide_ad',
    '.slide-ad-exp',
    '.video-page-ad',
    '[class*="video-page-ad"]',
    '.video-page-special-card',
    '.video-resource-list',
    '.video-resource-list__item',
    '.brand-ad-list',
    '.brand-ad-pic-card',
    '.ad-pic-card-content',
    '.floor-single-card',
    '.ad-card',
    '.banner-ad',
    '.popup-ad'
  ].join(',');

  const DANMAKU_SELECTOR = '.bili-danmaku-x-dm, .danmaku-item, .bpx-player-dm-item';

  // 新版评论区是 Lit Web Components，内容在开放 Shadow DOM 中。
  const SHADOW_HOST_SELECTOR = [
    'bili-comments',
    'bili-comment-thread-renderer',
    'bili-comment-renderer',
    'bili-comment-replies-renderer',
    'bili-comment-reply-renderer',
    'bili-rich-text'
  ].join(',');

  const NEW_THREAD_SELECTOR = 'bili-comment-thread-renderer';
  const NEW_REPLY_SELECTOR = 'bili-comment-reply-renderer';
  const COMMENT_ANY_SELECTOR = [
    NEW_THREAD_SELECTOR,
    NEW_REPLY_SELECTOR,
    '.reply-item',
    '.sub-reply-item'
  ].join(',');

  /* ------------------------------------------------------------------ *
   * 运行时状态
   * ------------------------------------------------------------------ */

  let config = null;
  let compiledRules = [];
  let compiledWhitelist = [];
  let configRevision = 0;

  const stats = {
    video: 0,
    live: 0,
    ad: 0,
    danmaku: 0,
    comment: 0
  };

  let host = null;
  let shadow = null;
  let panelEl = null;
  let fabEl = null;
  let badgeEl = null;
  let statusEl = null;
  let editingRuleId = null;
  let activeTab = 'rules';

  let observer = null;
  let pendingNodes = new Set();
  let flushTimer = null;
  let uiTimer = null;
  let statusTimer = null;
  let rescanTimer = null;

  const observedShadowRoots = new WeakSet();
  const shadowRoots = new Set();
  const shadowBlocked = new Map(); // shadow 内被屏蔽元素 -> 原始内联样式备份

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */

  function normalizeText(value) {
    return String(value == null ? '' : value)
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => {
      return {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      }[char];
    });
  }

  function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function makeId() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch (err) {
      // ignore
    }
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  }

  function $(selector) {
    return shadow ? shadow.querySelector(selector) : null;
  }

  function $all(selector) {
    return shadow ? Array.from(shadow.querySelectorAll(selector)) : [];
  }

  function setElementMessage(element, text, isError) {
    if (!element) return;
    element.textContent = text || '';
    element.classList.toggle('is-error', Boolean(isError));
    element.classList.toggle('is-ok', Boolean(text) && !isError);
  }

  /* ------------------------------------------------------------------ *
   * 配置存储
   * ------------------------------------------------------------------ */

  function getExtensionStorage() {
    try {
      if (
        typeof chrome !== 'undefined' &&
        chrome.runtime &&
        chrome.runtime.id &&
        chrome.storage &&
        chrome.storage.local
      ) {
        return chrome.storage.local;
      }
    } catch (err) {
      // ignore
    }
    return null;
  }

  function storageGet(key, fallback) {
    const extensionStore = getExtensionStorage();
    if (extensionStore) {
      return new Promise((resolve) => {
        try {
          extensionStore.get([key], (result) => {
            try {
              if (chrome.runtime.lastError) {
                resolve(fallback);
                return;
              }
            } catch (err) {
              // ignore
            }
            resolve(result && hasOwn(result, key) ? result[key] : fallback);
          });
        } catch (err) {
          resolve(fallback);
        }
      });
    }

    try {
      if (typeof GM_getValue === 'function') {
        return Promise.resolve(GM_getValue(key, fallback));
      }
    } catch (err) {
      // 尝试下一个存储实现
    }

    try {
      if (typeof GM !== 'undefined' && GM && typeof GM.getValue === 'function') {
        return Promise.resolve(GM.getValue(key, fallback));
      }
    } catch (err) {
      // ignore
    }

    try {
      const raw = localStorage.getItem('bb:' + key);
      return Promise.resolve(raw == null ? fallback : JSON.parse(raw));
    } catch (err) {
      return Promise.resolve(fallback);
    }
  }

  function storageSet(key, value) {
    const extensionStore = getExtensionStorage();
    if (extensionStore) {
      return new Promise((resolve) => {
        try {
          extensionStore.set({ [key]: value }, () => {
            try {
              void (chrome.runtime && chrome.runtime.lastError);
            } catch (err) {
              // ignore
            }
            resolve();
          });
        } catch (err) {
          resolve();
        }
      });
    }

    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return Promise.resolve();
      }
    } catch (err) {
      // 尝试下一个存储实现
    }

    try {
      if (typeof GM !== 'undefined' && GM && typeof GM.setValue === 'function') {
        return Promise.resolve(GM.setValue(key, value));
      }
    } catch (err) {
      // ignore
    }

    try {
      localStorage.setItem('bb:' + key, JSON.stringify(value));
    } catch (err) {
      // ignore
    }
    return Promise.resolve();
  }

  function defaultConfig() {
    return {
      version: 1,
      rules: [],
      whitelist: [],
      settings: Object.assign({}, DEFAULT_SETTINGS)
    };
  }

  function sanitizeConfig(raw) {
    const out = defaultConfig();
    if (!raw || typeof raw !== 'object') return out;

    if (raw.settings && typeof raw.settings === 'object') {
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        const fallback = DEFAULT_SETTINGS[key];
        const value = raw.settings[key];
        if (key === 'action') {
          out.settings.action = value === 'blur' ? 'blur' : 'hide';
        } else {
          out.settings[key] = typeof value === 'boolean' ? value : fallback;
        }
      }
    }

    if (Array.isArray(raw.rules)) {
      const seenIds = new Set();
      for (const item of raw.rules) {
        if (!item || typeof item !== 'object') continue;
        const text = typeof item.text === 'string' ? item.text.trim() : '';
        if (!text || text.length > MAX_PATTERN_LEN) continue;

        const mode = item.mode === 'regex' ? 'regex' : 'keyword';
        const scope = hasOwn(SCOPES, item.scope) ? item.scope : 'video';

        let id = typeof item.id === 'string' && item.id && item.id.length < 100 && !seenIds.has(item.id)
          ? item.id
          : makeId();
        seenIds.add(id);

        out.rules.push({
          id,
          text,
          mode,
          scope,
          enabled: item.enabled !== false
        });

        if (out.rules.length >= MAX_RULES) break;
      }
    }

    if (Array.isArray(raw.whitelist)) {
      for (const item of raw.whitelist) {
        if (typeof item !== 'string') continue;
        const text = item.trim();
        if (!text || text.length > MAX_PATTERN_LEN) continue;
        out.whitelist.push(text);
        if (out.whitelist.length >= MAX_WHITELIST) break;
      }
    }

    return out;
  }

  function persistConfig() {
    if (!config) return;
    let snapshot;
    try {
      snapshot = JSON.parse(JSON.stringify(config));
    } catch (err) {
      return;
    }
    storageSet(STORAGE_KEY, snapshot).catch((err) => {
      console.warn('[B站屏蔽] 配置保存失败', err);
    });
  }

  async function loadConfig() {
    let raw = null;
    try {
      raw = await storageGet(STORAGE_KEY, null);
    } catch (err) {
      console.warn('[B站屏蔽] 配置读取失败，使用默认配置', err);
    }

    // 扩展版可以通过 preset.js 提供首次运行的默认配置。
    // 用户一旦在面板里修改过，就会优先使用已保存的配置。
    if (raw == null) {
      try {
        const preset = pageWindow.__BB_PRESET_CONFIG__;
        if (preset && typeof preset === 'object') raw = preset;
      } catch (err) {
        // ignore
      }
    }

    return sanitizeConfig(raw);
  }

  /* ------------------------------------------------------------------ *
   * 规则引擎
   * ------------------------------------------------------------------ */

  function compileRule(rule) {
    const text = String(rule.text == null ? '' : rule.text).trim();
    if (!text) throw new Error('屏蔽词不能为空');
    if (text.length > MAX_PATTERN_LEN) throw new Error('屏蔽词不能超过 ' + MAX_PATTERN_LEN + ' 个字符');

    if (rule.mode === 'regex') {
      let source = text;
      let flags = '';
      // 支持 /表达式/flags 与裸表达式两种写法
      const literal = text.match(/^\/([\s\S]+)\/([a-z]*)$/);
      if (literal) {
        source = literal[1];
        flags = literal[2];
      }
      const regex = new RegExp(source, flags);
      return {
        id: rule.id,
        mode: 'regex',
        rule,
        regex
      };
    }

    const needle = normalizeText(text).toLowerCase();
    if (!needle) throw new Error('屏蔽词不能为空');
    return {
      id: rule.id,
      mode: 'keyword',
      rule,
      needle
    };
  }

  function compileWhitelistEntry(text) {
    const value = String(text == null ? '' : text).trim();
    if (!value) return null;
    if (value.length > MAX_PATTERN_LEN) {
      throw new Error('白名单条目不能超过 ' + MAX_PATTERN_LEN + ' 个字符');
    }

    const literal = value.match(/^\/([\s\S]+)\/([a-z]*)$/);
    if (literal) {
      return {
        kind: 'regex',
        regex: new RegExp(literal[1], literal[2])
      };
    }

    return {
      kind: 'keyword',
      needle: normalizeText(value).toLowerCase()
    };
  }

  function rebuildEngine() {
    compiledRules = [];
    for (const rule of config.rules) {
      try {
        compiledRules.push(compileRule(rule));
      } catch (err) {
        if (config.settings.debug) {
          console.warn('[B站屏蔽] 无效规则已跳过：', rule, err);
        }
      }
    }

    compiledWhitelist = [];
    for (const entry of config.whitelist) {
      try {
        const compiled = compileWhitelistEntry(entry);
        if (compiled) compiledWhitelist.push(compiled);
      } catch (err) {
        if (config.settings.debug) {
          console.warn('[B站屏蔽] 无效白名单已跳过：', entry, err);
        }
      }
    }

    configRevision += 1;
  }

  function getRuleError(rule) {
    try {
      compileRule(rule);
      return '';
    } catch (err) {
      return err && err.message ? err.message : String(err);
    }
  }

  function patternMatches(compiled, text) {
    const normalized = normalizeText(text);
    if (!normalized) return false;

    if (compiled.mode === 'regex') {
      compiled.regex.lastIndex = 0;
      return compiled.regex.test(normalized);
    }

    return normalized.toLowerCase().includes(compiled.needle);
  }

  function whitelistMatches(compiled, text) {
    const normalized = normalizeText(text);
    if (!normalized) return false;

    if (compiled.kind === 'regex') {
      compiled.regex.lastIndex = 0;
      return compiled.regex.test(normalized);
    }

    return normalized.toLowerCase().includes(compiled.needle);
  }

  function isWhitelisted(values) {
    for (const value of values) {
      if (!value) continue;
      for (const entry of compiledWhitelist) {
        if (whitelistMatches(entry, value)) return true;
      }
    }
    return false;
  }

  function ruleApplies(rule, kind) {
    const scope = rule.scope;
    if (scope === 'all') return true;

    if (kind === 'video') {
      return scope === 'video' || scope === 'title' || scope === 'uploader';
    }
    if (kind === 'live') {
      return scope === 'live' || scope === 'title' || scope === 'uploader';
    }
    if (kind === 'danmaku') {
      return scope === 'danmaku';
    }
    if (kind === 'comment') {
      return scope === 'comment';
    }
    return false;
  }

  function textsForRule(compiled, kind, fields) {
    const scope = compiled.rule.scope;

    if (kind === 'danmaku' || kind === 'comment') {
      return [fields.text || ''];
    }

    if (scope === 'title') return [fields.title || ''];
    if (scope === 'uploader') return [fields.author || ''];

    if (scope === 'video') {
      return kind === 'video' ? [fields.title || '', fields.author || ''] : [];
    }
    if (scope === 'live') {
      return kind === 'live' ? [fields.title || '', fields.author || ''] : [];
    }

    return [fields.title || '', fields.author || ''];
  }

  function matchRules(fields, kind) {
    if (!config || !config.settings.enabled) return null;

    const whitelistValues = [fields.title, fields.author, fields.text].filter(Boolean);
    if (isWhitelisted(whitelistValues)) return null;

    for (const compiled of compiledRules) {
      if (!compiled.rule.enabled) continue;
      if (!ruleApplies(compiled.rule, kind)) continue;

      const texts = textsForRule(compiled, kind, fields);
      for (const text of texts) {
        if (text && patternMatches(compiled, text)) {
          return compiled.rule;
        }
      }
    }

    return null;
  }

  /* ------------------------------------------------------------------ *
   * 页面样式
   * ------------------------------------------------------------------ */

  const PAGE_CSS = [
    'html:not([data-bb-mode="blur"]) [data-bb-blocked] { display: none !important; }',
    'html[data-bb-mode="blur"] [data-bb-blocked] { filter: blur(8px) !important; opacity: .35 !important; pointer-events: none !important; }',
    '[data-bb-dense="1"] { grid-auto-flow: dense !important; }',
    '.flexible-roll-btn.refresh { display: none !important; }',
    '.watcher-pip-button, .watchlater-pip-button { display: none !important; }',
    '#slide_ad, .slide-ad-exp { display: none !important; }',
    '.video-resource-list, .video-resource-list__item { display: none !important; }',
    '.bili-video-card:has(.bili-video-card__skeleton:not(.hide)), .feed-card:has(.bili-video-card__skeleton:not(.hide)), .bili-feed-card:has(.bili-video-card__skeleton:not(.hide)), .video-list-item:has(.bili-video-card__skeleton:not(.hide)), .recommended-swipe:has(.bili-video-card__skeleton:not(.hide)) { display: none !important; }',
    '.load-more-anchor:has(.floor-single-card[data-bb-blocked]), .load-more-anchor:has(.bili-video-card[data-bb-blocked]) { grid-column: 1 / -1 !important; height: 1px !important; min-height: 1px !important; margin: 0 !important; padding: 0 !important; overflow: hidden !important; opacity: 0 !important; pointer-events: none !important; }'
  ].join('\n');

  function injectPageCss() {
    try {
      if (typeof GM_addStyle === 'function') {
        GM_addStyle(PAGE_CSS);
        return;
      }
    } catch (err) {
      // ignore
    }

    try {
      const style = document.createElement('style');
      style.id = 'bb-page-style';
      style.textContent = PAGE_CSS;
      (document.head || document.documentElement).appendChild(style);
    } catch (err) {
      console.warn('[B站屏蔽] 样式注入失败', err);
    }
  }

  function applyMode() {
    if (!config) return;
    const mode = config.settings.action === 'blur' ? 'blur' : 'hide';
    try {
      document.documentElement.setAttribute('data-bb-mode', mode);
    } catch (err) {
      // ignore
    }
  }

  /* ------------------------------------------------------------------ *
   * 屏蔽标记 / 统计 / 还原
   * ------------------------------------------------------------------ */

  function isShadowElement(element) {
    try {
      const root = element.getRootNode && element.getRootNode();
      return Boolean(root && root.host);
    } catch (err) {
      return false;
    }
  }

  function captureInlineStyle(element) {
    const read = (property) => [
      element.style.getPropertyValue(property),
      element.style.getPropertyPriority(property)
    ];
    return {
      display: read('display'),
      filter: read('filter'),
      opacity: read('opacity'),
      pointerEvents: read('pointer-events')
    };
  }

  function restoreInlineStyle(element, backup) {
    if (!element || !backup) return;
    const write = (property, pair) => {
      if (pair && pair[0]) {
        element.style.setProperty(property, pair[0], pair[1]);
      } else {
        element.style.removeProperty(property);
      }
    };
    write('display', backup.display);
    write('filter', backup.filter);
    write('opacity', backup.opacity);
    write('pointer-events', backup.pointerEvents);
  }

  function applyShadowBlockStyle(element, blocked) {
    if (!isShadowElement(element)) return;

    if (blocked) {
      if (!shadowBlocked.has(element)) {
        shadowBlocked.set(element, captureInlineStyle(element));
      }

      if (config && config.settings.action === 'blur') {
        element.style.setProperty('filter', 'blur(8px)', 'important');
        element.style.setProperty('opacity', '0.35', 'important');
        element.style.setProperty('pointer-events', 'none', 'important');
      } else {
        element.style.setProperty('display', 'none', 'important');
      }
      return;
    }

    const backup = shadowBlocked.get(element);
    if (backup) {
      restoreInlineStyle(element, backup);
      shadowBlocked.delete(element);
    }
  }

  function ensureDenseGrid(element) {
    let parent = element.parentElement;
    let depth = 0;

    while (parent && parent !== document.documentElement && depth < 12) {
      try {
        const display = window.getComputedStyle(parent).display;
        if (display === 'grid' || display === 'inline-grid') {
          if (parent.getAttribute('data-bb-dense') !== '1') {
            parent.setAttribute('data-bb-dense', '1');
          }
          return;
        }
      } catch (err) {
        // ignore
      }
      parent = parent.parentElement;
      depth += 1;
    }
  }

  function markBlocked(element, reason, kind) {
    if (!element || element.nodeType !== 1) return;

    const previous = element.getAttribute(BLOCK_ATTR);
    const statKind = hasOwn(stats, kind) ? kind : 'video';

    if (reason) {
      element.setAttribute(BLOCK_ATTR, statKind);
      element.setAttribute(REASON_ATTR, String(reason).slice(0, 200));
      applyShadowBlockStyle(element, true);
      ensureDenseGrid(element);

      if (!previous) {
        stats[statKind] += 1;
        scheduleUiRefresh();
        if (config && config.settings.debug) {
          console.debug('[B站屏蔽] 已屏蔽', statKind, '命中：' + reason, element);
        }
      }
      return;
    }

    if (previous || shadowBlocked.has(element)) {
      element.removeAttribute(BLOCK_ATTR);
      element.removeAttribute(REASON_ATTR);
      applyShadowBlockStyle(element, false);
      scheduleUiRefresh();
    }
  }

  function restoreAll() {
    try {
      document.querySelectorAll('[' + BLOCK_ATTR + ']').forEach((element) => {
        element.removeAttribute(BLOCK_ATTR);
        element.removeAttribute(REASON_ATTR);
      });
      document.querySelectorAll('[data-bb-dense]').forEach((element) => {
        element.removeAttribute('data-bb-dense');
      });
    } catch (err) {
      // ignore
    }

    for (const [element, backup] of Array.from(shadowBlocked.entries())) {
      if (!element.isConnected) {
        shadowBlocked.delete(element);
        continue;
      }
      element.removeAttribute(BLOCK_ATTR);
      element.removeAttribute(REASON_ATTR);
      restoreInlineStyle(element, backup);
      shadowBlocked.delete(element);
    }

    for (const key of Object.keys(stats)) stats[key] = 0;
    scheduleUiRefresh();
  }

  function totalBlocked() {
    return Object.keys(stats).reduce((sum, key) => sum + (stats[key] || 0), 0);
  }

  function scheduleUiRefresh() {
    if (uiTimer) return;
    uiTimer = window.setTimeout(() => {
      uiTimer = null;
      refreshBadge();
      refreshStats();
    }, 160);
  }

  /* ------------------------------------------------------------------ *
   * 卡片过滤
   * ------------------------------------------------------------------ */

  function queryIncludingSelf(root, selector) {
    const result = [];
    if (!root) return result;
    try {
      if (root.nodeType === 1 && typeof root.matches === 'function' && root.matches(selector)) {
        result.push(root);
      }
      if (typeof root.querySelectorAll === 'function') {
        result.push.apply(result, root.querySelectorAll(selector));
      }
    } catch (err) {
      // 某些极端节点可能不支持选择器，忽略
    }
    return result;
  }

  function extractText(root, selectors) {
    for (const selector of selectors) {
      let element = null;
      try {
        element = root.querySelector(selector);
      } catch (err) {
        continue;
      }
      if (!element) continue;

      const title = element.getAttribute && element.getAttribute('title');
      if (title && title.trim()) return normalizeText(title);

      const text = (element.innerText || element.textContent || '').trim();
      if (text) return normalizeText(text);
    }
    return '';
  }

  function extractCardTitle(root, adapter) {
    const text = extractText(root, adapter.title);
    if (text) return text;

    // 兜底：从指向视频/直播的链接上读取标题或封面 alt
    const linkSelector = adapter.kind === 'live'
      ? 'a[href*="live.bilibili.com"], a[href*="/blanc/"]'
      : 'a[href*="/video/"], a[href*="/bangumi/play/"]';
    const link = root.querySelector(linkSelector);
    if (link) {
      const title = link.getAttribute('title');
      if (title && title.trim()) return normalizeText(title);
      const image = link.querySelector('img[alt]');
      if (image) {
        const alt = image.getAttribute('alt');
        if (alt && alt.trim()) return normalizeText(alt);
      }
    }
    return '';
  }

  function isAdCard(root) {
    try {
      if (root.matches('.ad-report, .floor-single-card')) return true;
      for (const selector of AD_SELECTORS) {
        if (root.querySelector(selector)) return true;
      }
      // 当前 B 站广告卡片会在封面右下角显示“广告”
      for (const badge of root.querySelectorAll('.bili-video-card__stats--text')) {
        const text = normalizeText(badge.textContent);
        if (text === '广告' || text === '推广' || text === '赞助') return true;
      }

      // 兼容其他使用广告角标 / aria-label 的卡片
      for (const badge of root.querySelectorAll('[class*="ad"], [class*="promo"], [aria-label]')) {
        if (badge.children.length > 0) continue;
        const text = normalizeText(badge.textContent);
        if (text !== '广告' && text !== '推广' && text !== '赞助') continue;

        const className = typeof badge.className === 'string' ? badge.className : '';
        const ariaLabel = badge.getAttribute('aria-label') || '';
        if (
          /(^|[-_])ad([-_]|$)|promo|advert|label|tag|badge|mark/i.test(className) ||
          /广告|推广|赞助/.test(ariaLabel)
        ) {
          return true;
        }
      }
    } catch (err) {
      // ignore
    }
    return false;
  }

  function collectCardItems(root) {
    const map = new Map();

    const consider = (element, adapter) => {
      if (!element || element.nodeType !== 1) return;
      if (element.closest && element.closest('#' + PANEL_HOST_ID)) return;

      let effectiveAdapter = adapter;

      // 搜索直播页等页面会用 .video-list-item 包裹直播卡片。
      // 如果外层只包含直播卡片，就把外层整体当作直播卡片处理，
      // 避免只隐藏内部 .bili-live-card 而留下网格空位。
      if (adapter.kind === 'video' && element.querySelector) {
        let hasLiveCard = false;
        let hasVideoLink = false;
        try {
          hasLiveCard = Boolean(element.querySelector('.bili-live-card, .b-user-live-card'));
          if (hasLiveCard) {
            hasVideoLink = Boolean(element.querySelector('.bili-video-card, a[href*="/video/"]'));
          }
        } catch (err) {
          hasLiveCard = false;
          hasVideoLink = false;
        }

        if (hasLiveCard) {
          if (hasVideoLink) return; // 混合容器，交给内部卡片自己处理
          effectiveAdapter = LIVE_ADAPTER;
        }
      }

      if (effectiveAdapter.requireVideoLink) {
        try {
          if (!element.querySelector('a[href*="/video/"], a[href*="/bangumi/play/"], a[href*="live.bilibili.com"]')) {
            return;
          }
        } catch (err) {
          return;
        }
      }

      // 防止把“包含很多卡片的容器”当成一张卡片整体隐藏；
      // 用户视频卡片等明确的模块允许整体隐藏。
      try {
        if (!effectiveAdapter.allowContainer && element.querySelectorAll(CARD_ROOT_SELECTOR).length > 4) return;
      } catch (err) {
        // ignore
      }

      if (!map.has(element)) map.set(element, effectiveAdapter);
    };

    for (const adapter of CARD_ADAPTERS) {
      for (const element of queryIncludingSelf(root, adapter.root)) {
        consider(element, adapter);
      }
    }

    // 增量扫描时，节点可能位于某张卡片内部，需要把祖先卡片也纳入
    if (root.nodeType === 1) {
      let parent = root;
      let depth = 0;
      while (parent && parent !== document.documentElement && depth < 30) {
        for (const adapter of CARD_ADAPTERS) {
          try {
            if (parent.matches(adapter.root)) consider(parent, adapter);
          } catch (err) {
            // ignore
          }
        }
        parent = parent.parentElement;
        depth += 1;
      }
    }

    const items = Array.from(map.entries()).map(([element, adapter]) => ({ element, adapter }));

    // 只处理最外层卡片，避免隐藏内部 .bili-video-card 后留下外层占位
    const elements = new Set(items.map((item) => item.element));
    return items.filter(({ element }) => {
      let parent = element.parentElement;
      while (parent) {
        if (elements.has(parent)) return false;
        parent = parent.parentElement;
      }
      return true;
    });
  }

  function cardFiltersActive() {
    return Boolean(
      config &&
      config.settings.enabled &&
      (config.settings.cards || config.settings.ads || config.settings.liveCards)
    );
  }

  function isLiveCardContent(root) {
    try {
      return Boolean(root.querySelector(
        '.bili-video-card__info--living, .bili-video-card__info--living__text, .v-inline-live-player'
      ));
    } catch (err) {
      return false;
    }
  }

  function processCard(element, adapter) {
    if (!element || !element.isConnected) return;

    if (!config || !config.settings.enabled) {
      markBlocked(element, null, 'video');
      return;
    }

    // 搜索页的直播结果有时也使用 .bili-video-card，需要识别“直播中”标记
    const isLive = adapter.kind === 'live' || isLiveCardContent(element);
    const isAd = config.settings.ads && isAdCard(element);

    let reason = null;
    let statKind = isLive ? 'live' : 'video';

    if (isAd) {
      reason = '广告';
      statKind = 'ad';
    } else if (isLive && config.settings.liveCards) {
      reason = '直播';
      statKind = 'live';
    } else if (config.settings.cards) {
      const title = extractCardTitle(element, adapter);
      const author = config.settings.uploader ? extractText(element, adapter.author) : '';
      if (title || author) {
        const rule = matchRules({ title, author }, isLive ? 'live' : 'video');
        if (rule) reason = rule.text;
      }
    }

    markBlocked(element, reason, statKind);
  }

  function scanCards(root) {
    if (!cardFiltersActive()) return;
    const items = collectCardItems(root || document);
    for (const { element, adapter } of items) {
      processCard(element, adapter);
    }
  }

  function scanPromoAds(root) {
    if (!config || !config.settings.enabled || !config.settings.ads) return;

    const elements = queryIncludingSelf(root || document, PROMO_SELECTOR);
    for (const element of elements) {
      if (!element.isConnected) continue;
      if (element.closest && element.closest('#' + PANEL_HOST_ID)) continue;

      // 只隐藏最外层广告容器，避免嵌套元素被重复处理
      let outer = null;
      try {
        outer = element.closest(PROMO_SELECTOR);
      } catch (err) {
        outer = null;
      }
      if (outer && outer !== element) continue;

      // 视频卡片里的广告交给 processCard 处理，避免只隐藏广告条留下卡片空壳
      try {
        if (element.closest(CARD_ROOT_SELECTOR)) continue;
      } catch (err) {
        // ignore
      }

      markBlocked(element, '广告', 'ad');
    }
  }

  // 兜底：先隐藏了广告内容、但外层广告卡片仍然存在的页面
  function scanAdBadgeContainers(root) {
    if (!config || !config.settings.enabled || !config.settings.ads) return;

    const elements = queryIncludingSelf(root || document, 'span, div, p, em, i, b, a, strong');
    for (const badge of elements) {
      if (!badge.isConnected || badge.children.length > 0) continue;
      if (badge.closest && badge.closest('#' + PANEL_HOST_ID)) continue;

      const text = normalizeText(badge.textContent);
      if (text !== '广告' && text !== '推广' && text !== '赞助') continue;

      const badgeRect = badge.getBoundingClientRect();
      if (badgeRect.width <= 0 || badgeRect.height <= 0) continue;

      let candidate = null;
      let node = badge;
      let depth = 0;

      while (node && node !== document.body && depth < 9) {
        const rect = node.getBoundingClientRect();
        if (
          rect.width >= 120 &&
          rect.height >= 70 &&
          rect.width <= 1600 &&
          rect.height <= 650
        ) {
          if (!candidate) {
            candidate = node;
          }
          const className = typeof node.className === 'string' ? node.className : '';
          if (/ad|report|promo|banner|advert/i.test(className)) {
            candidate = node;
            break;
          }
        }
        node = node.parentElement;
        depth += 1;
      }

      if (!candidate || !candidate.isConnected) continue;
      markBlocked(candidate, '广告', 'ad');
    }
  }

  /* ------------------------------------------------------------------ *
   * 弹幕过滤
   * ------------------------------------------------------------------ */

  function collectDanmakuCandidates(node) {
    const result = new Set();
    if (!config || !config.settings.enabled || !config.settings.danmaku) return result;

    const consider = (element) => {
      if (!element || element.nodeType !== 1) return;
      try {
        if (element.matches(DANMAKU_SELECTOR)) result.add(element);
      } catch (err) {
        // ignore
      }
    };

    consider(node);
    let current = node;
    while (current) {
      consider(current);
      if (!current.parentNode && !current.host) break;
      current = current.parentNode || current.host;
    }

    if (node.nodeType === 1 && typeof node.querySelectorAll === 'function') {
      try {
        node.querySelectorAll(DANMAKU_SELECTOR).forEach(consider);
      } catch (err) {
        // ignore
      }
    }

    return result;
  }

  function processDanmaku(element) {
    if (!element || !element.isConnected) return;

    if (!config || !config.settings.enabled || !config.settings.danmaku) {
      markBlocked(element, null, 'danmaku');
      return;
    }

    const text = normalizeText(element.textContent || '');
    if (!text) return;

    const rule = matchRules({ text }, 'danmaku');
    markBlocked(element, rule ? rule.text : null, 'danmaku');
  }

  function scanDanmaku(root) {
    if (!config || !config.settings.enabled || !config.settings.danmaku) return;
    const elements = queryIncludingSelf(root || document, DANMAKU_SELECTOR);
    for (const element of elements) processDanmaku(element);
  }

  /* ------------------------------------------------------------------ *
   * 评论过滤：旧版 DOM + 新版 Lit Shadow DOM
   * ------------------------------------------------------------------ */

  function composedParent(node) {
    if (!node) return null;
    if (node.parentNode) return node.parentNode;
    if (node.host) return node.host;
    return null;
  }

  function findComposedAncestor(node, selector, includeSelf) {
    let current = includeSelf ? node : composedParent(node);
    while (current) {
      if (current.nodeType === 1 && typeof current.matches === 'function') {
        try {
          if (current.matches(selector)) return current;
        } catch (err) {
          // ignore
        }
      }
      current = composedParent(current);
    }
    return null;
  }

  function getRichTextFromRoot(root) {
    if (!root || typeof root.querySelector !== 'function') return '';

    let rich = null;
    try {
      rich = root.querySelector('bili-rich-text');
    } catch (err) {
      return '';
    }
    if (!rich) return '';

    let content = null;
    try {
      content = rich.shadowRoot
        ? rich.shadowRoot.querySelector('#contents, p#contents, #content')
        : null;
    } catch (err) {
      content = null;
    }

    if (content) {
      return normalizeText(content.innerText || content.textContent || '');
    }
    return normalizeText(rich.textContent || '');
  }

  function getNewThreadText(thread) {
    if (!thread || !thread.shadowRoot) return '';

    let main = null;
    try {
      main = thread.shadowRoot.querySelector('bili-comment-renderer#comment, bili-comment-renderer');
    } catch (err) {
      main = null;
    }

    if (main && main.shadowRoot) {
      const text = getRichTextFromRoot(main.shadowRoot);
      if (text) return text;
    }

    return getRichTextFromRoot(thread.shadowRoot);
  }

  function getNewReplyText(reply) {
    if (!reply || !reply.shadowRoot) return '';
    return getRichTextFromRoot(reply.shadowRoot);
  }

  function getThreadReplyRenderers(thread) {
    if (!thread || !thread.shadowRoot) return [];
    try {
      const repliesHost = thread.shadowRoot.querySelector('bili-comment-replies-renderer');
      const root = repliesHost && repliesHost.shadowRoot;
      if (!root) return [];
      return Array.from(root.querySelectorAll(NEW_REPLY_SELECTOR));
    } catch (err) {
      return [];
    }
  }

  function processNewThread(thread) {
    if (!thread || !thread.isConnected) return;
    if (!config || !config.settings.enabled || !config.settings.comments) return;

    const text = getNewThreadText(thread);
    if (!text) return;

    const rule = matchRules({ text }, 'comment');
    markBlocked(thread, rule ? rule.text : null, 'comment');

    if (!rule) {
      for (const reply of getThreadReplyRenderers(thread)) {
        processNewReply(reply);
      }
    }
  }

  function processNewReply(reply) {
    if (!reply || !reply.isConnected) return;
    if (!config || !config.settings.enabled || !config.settings.comments) return;

    const thread = findComposedAncestor(reply, NEW_THREAD_SELECTOR, false);
    if (thread && thread.hasAttribute(BLOCK_ATTR)) {
      markBlocked(reply, null, 'comment');
      return;
    }

    const text = getNewReplyText(reply);
    if (!text) return;

    const rule = matchRules({ text }, 'comment');
    markBlocked(reply, rule ? rule.text : null, 'comment');
  }

  function getLegacyReplyContent(item, isSub) {
    if (isSub) {
      return item.querySelector('.sub-reply-content, .reply-content');
    }

    let content = item.querySelector(
      '.root-reply .reply-content, .root-reply-container .reply-content, .root-reply-content'
    );

    if (!content) {
      content = Array.from(item.querySelectorAll('.reply-content')).find((element) => {
        return !element.closest('.sub-reply-item');
      }) || null;
    }

    return content;
  }

  function processLegacyRoot(root) {
    if (!root || !root.isConnected) return;
    if (!config || !config.settings.enabled || !config.settings.comments) return;
    if (root.closest('.reply-item') !== root) return;

    const content = getLegacyReplyContent(root, false);
    const text = normalizeText(content && (content.innerText || content.textContent));
    if (!text) return;

    const rule = matchRules({ text }, 'comment');
    markBlocked(root, rule ? rule.text : null, 'comment');

    const subReplies = Array.from(root.querySelectorAll('.sub-reply-item'));
    if (rule) {
      for (const sub of subReplies) markBlocked(sub, null, 'comment');
    } else {
      for (const sub of subReplies) processLegacySub(sub);
    }
  }

  function processLegacySub(sub) {
    if (!sub || !sub.isConnected) return;
    if (!config || !config.settings.enabled || !config.settings.comments) return;

    const parent = sub.closest('.reply-item');
    if (parent && parent.hasAttribute(BLOCK_ATTR)) {
      markBlocked(sub, null, 'comment');
      return;
    }

    const content = getLegacyReplyContent(sub, true);
    const text = normalizeText(content && (content.innerText || content.textContent));
    if (!text) return;

    const rule = matchRules({ text }, 'comment');
    markBlocked(sub, rule ? rule.text : null, 'comment');
  }

  function collectCommentCandidates(node) {
    const result = new Set();
    if (!config || !config.settings.enabled || !config.settings.comments) return result;

    const consider = (element) => {
      if (!element || element.nodeType !== 1 || typeof element.matches !== 'function') return;
      try {
        if (element.matches(COMMENT_ANY_SELECTOR)) result.add(element);
      } catch (err) {
        // ignore
      }
    };

    consider(node);
    let current = node;
    while (current) {
      consider(current);
      current = composedParent(current);
    }

    if (node.nodeType === 1 && typeof node.querySelectorAll === 'function') {
      try {
        node.querySelectorAll(COMMENT_ANY_SELECTOR).forEach(consider);
      } catch (err) {
        // ignore
      }
    }

    return result;
  }

  function processCommentCandidates(candidates) {
    if (!candidates || !candidates.size) return;

    const threads = [];
    const replies = [];
    const legacyRoots = [];
    const legacySubs = [];

    for (const element of candidates) {
      if (element.matches(NEW_THREAD_SELECTOR)) threads.push(element);
      else if (element.matches(NEW_REPLY_SELECTOR)) replies.push(element);
      else if (element.matches('.sub-reply-item')) legacySubs.push(element);
      else if (element.matches('.reply-item')) legacyRoots.push(element);
    }

    for (const thread of threads) processNewThread(thread);
    for (const reply of replies) processNewReply(reply);
    for (const root of legacyRoots) processLegacyRoot(root);
    for (const sub of legacySubs) processLegacySub(sub);
  }

  function scanCommentsInRoot(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    if (!config || !config.settings.enabled || !config.settings.comments) return;

    try {
      root.querySelectorAll(NEW_THREAD_SELECTOR).forEach(processNewThread);
      root.querySelectorAll(NEW_REPLY_SELECTOR).forEach(processNewReply);
      root.querySelectorAll('.reply-item').forEach((item) => {
        if (item.closest('.reply-item') === item) processLegacyRoot(item);
      });
      root.querySelectorAll('.sub-reply-item').forEach(processLegacySub);
    } catch (err) {
      // ignore
    }
  }

  function scanAllComments() {
    if (!config || !config.settings.enabled || !config.settings.comments) return;

    scanCommentsInRoot(document);

    for (const root of Array.from(shadowRoots)) {
      if (!root.host || !root.host.isConnected) {
        shadowRoots.delete(root);
        continue;
      }
      scanCommentsInRoot(root);
    }
  }

  /* ------------------------------------------------------------------ *
   * Shadow DOM 观察器
   * ------------------------------------------------------------------ */

  function ensureShadowObservers(root) {
    if (!root || !observer) return;

    const hosts = [];
    if (root.nodeType === 1 && typeof root.matches === 'function') {
      try {
        if (root.matches(SHADOW_HOST_SELECTOR)) hosts.push(root);
      } catch (err) {
        // ignore
      }
    }

    if (typeof root.querySelectorAll === 'function') {
      try {
        hosts.push.apply(hosts, root.querySelectorAll(SHADOW_HOST_SELECTOR));
      } catch (err) {
        // ignore
      }
    }

    for (const hostElement of hosts) {
      let shadowRoot = null;
      try {
        shadowRoot = hostElement.shadowRoot;
      } catch (err) {
        shadowRoot = null;
      }
      if (!shadowRoot || observedShadowRoots.has(shadowRoot)) continue;

      observedShadowRoots.add(shadowRoot);
      shadowRoots.add(shadowRoot);

      try {
        observer.observe(shadowRoot, {
          childList: true,
          subtree: true,
          characterData: true
        });
      } catch (err) {
        // ignore
      }

      // 继续发现嵌套的 shadowRoot（bili-comment-renderer 等）
      ensureShadowObservers(shadowRoot);

      // 新挂载的 shadowRoot 里可能已经有渲染好的评论文本，
      // 需要立刻处理一次，否则不会触发 mutation。
      if (config && config.settings.enabled && config.settings.comments) {
        const candidates = collectCommentCandidates(hostElement);
        if (candidates.size) processCommentCandidates(candidates);
        scanCommentsInRoot(shadowRoot);
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * MutationObserver / 扫描调度
   * ------------------------------------------------------------------ */

  function onMutations(mutations) {
    if (!config) return;

    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === 1) {
            pendingNodes.add(node);
          } else if (node.nodeType === 3 && node.parentElement) {
            pendingNodes.add(node.parentElement);
          }
        }
      } else if (mutation.type === 'characterData') {
        const parent = mutation.target.parentElement;
        if (parent) {
          // 只关心 Shadow DOM 内的文字更新（评论区），避免播放器时间等噪音
          try {
            const root = parent.getRootNode && parent.getRootNode();
            if (root && root.host) pendingNodes.add(parent);
          } catch (err) {
            // ignore
          }
        }
      }
    }

    if (pendingNodes.size > 2000) {
      const kept = Array.from(pendingNodes).slice(-500);
      pendingNodes = new Set(kept);
    }

    scheduleFlush();
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = window.setTimeout(flushPending, 100);
  }

  function flushPending() {
    flushTimer = null;

    if (!config) {
      pendingNodes.clear();
      return;
    }

    if (!config.settings.enabled) {
      pendingNodes.clear();
      return;
    }

    const nodes = Array.from(pendingNodes);
    pendingNodes.clear();

    const batchSize = 600;
    const batch = nodes.slice(0, batchSize);
    if (nodes.length > batchSize) {
      for (const node of nodes.slice(batchSize)) pendingNodes.add(node);
    }

    for (const node of batch) {
      if (!node || !node.isConnected) continue;
      if (typeof node.closest === 'function' && node.closest('#' + PANEL_HOST_ID)) continue;

      if (config.settings.comments) ensureShadowObservers(node);

      if (cardFiltersActive()) {
        const items = collectCardItems(node);
        for (const { element, adapter } of items) processCard(element, adapter);
      }

      if (config.settings.ads) {
        scanPromoAds(node);
        scanAdBadgeContainers(node);
      }

      if (config.settings.comments) {
        const commentCandidates = collectCommentCandidates(node);
        if (commentCandidates.size) processCommentCandidates(commentCandidates);
      }

      if (config.settings.danmaku) {
        const danmakuCandidates = collectDanmakuCandidates(node);
        for (const element of danmakuCandidates) processDanmaku(element);
      }
    }

    if (pendingNodes.size) scheduleFlush();
  }

  function startObserver() {
    if (observer) return;

    observer = new MutationObserver(onMutations);
    observer.observe(document, { childList: true, subtree: true });

    if (config && config.settings.comments) {
      ensureShadowObservers(document);
    }
  }

  function scanAll() {
    if (!config || !config.settings.enabled) return;

    if (config.settings.cards || config.settings.ads || config.settings.liveCards) {
      scanCards(document);
    }

    if (config.settings.ads) {
      scanPromoAds(document);
      scanAdBadgeContainers(document);
    }

    if (config.settings.comments) {
      ensureShadowObservers(document);
      scanAllComments();
    }

    if (config.settings.danmaku) {
      scanDanmaku(document);
    }
  }

  function queueRescan(delay) {
    if (rescanTimer) window.clearTimeout(rescanTimer);
    rescanTimer = window.setTimeout(() => {
      rescanTimer = null;
      restoreAll();
      scanAll();
    }, typeof delay === 'number' ? delay : 50);
  }

  let lastHref = location.href;

  function startTimers() {
    window.setInterval(() => {
      if (!config) return;
      if (location.href !== lastHref) {
        lastHref = location.href;
        window.setTimeout(() => {
          if (config && config.settings.enabled) scanAll();
        }, 400);
        window.setTimeout(() => {
          if (config && config.settings.enabled) scanAll();
        }, 1600);
      }
    }, 700);

    // 兜底扫描：防止某些页面只改文本、不触发 childList
    window.setInterval(() => {
      if (!config || !config.settings.enabled || document.hidden) return;
      if (config.settings.cards || config.settings.ads || config.settings.liveCards) {
        scanCards(document);
      }
      if (config.settings.ads) {
        scanPromoAds(document);
        scanAdBadgeContainers(document);
      }
    }, 15000);

    window.addEventListener('popstate', () => {
      window.setTimeout(() => {
        if (config && config.settings.enabled) scanAll();
      }, 300);
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && config && config.settings.enabled) scanAll();
    });
  }

  /* ------------------------------------------------------------------ *
   * 面板 UI
   * ------------------------------------------------------------------ */

  const PANEL_CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }

    .bb-fab {
      position: fixed;
      right: 22px;
      bottom: 22px;
      z-index: 2147483647;
      width: 52px;
      height: 52px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      background: linear-gradient(135deg, #fb7299 0%, #ff9bb8 100%);
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      pointer-events: auto;
      box-shadow: 0 8px 24px rgba(251, 114, 153, .45), 0 2px 6px rgba(0, 0, 0, .25);
      transition: transform .16s ease, filter .16s ease, opacity .16s ease;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .bb-fab:hover { transform: translateY(-2px) scale(1.03); }
    .bb-fab:active { transform: translateY(0) scale(.98); }
    .bb-fab.is-disabled { filter: grayscale(.9); opacity: .6; }
    .bb-fab svg { width: 25px; height: 25px; display: block; }
    .bb-badge {
      position: absolute;
      top: -4px;
      right: -4px;
      min-width: 20px;
      height: 20px;
      padding: 0 5px;
      border-radius: 10px;
      background: #fff;
      color: #fb7299;
      font-size: 11px;
      font-weight: 700;
      line-height: 20px;
      text-align: center;
      box-shadow: 0 2px 6px rgba(0, 0, 0, .28);
      pointer-events: none;
    }
    .bb-badge[hidden] { display: none !important; }

    .bb-panel {
      position: fixed;
      right: 22px;
      bottom: 86px;
      z-index: 2147483647;
      width: 400px;
      max-width: calc(100vw - 32px);
      max-height: min(720px, calc(100vh - 120px));
      display: flex;
      flex-direction: column;
      overflow: hidden;
      pointer-events: auto;
      background: #1b1c1f;
      color: #e3e5e7;
      border: 1px solid #303237;
      border-radius: 14px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, .55), 0 0 0 1px rgba(255, 255, 255, .02) inset;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 13px;
      line-height: 1.5;
      text-align: left;
    }

    .bb-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 14px 8px;
      flex: none;
    }
    .bb-title {
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 14px;
      font-weight: 700;
      color: #f1f2f4;
    }
    .bb-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #fb7299;
      box-shadow: 0 0 9px rgba(251, 114, 153, .8);
      flex: none;
    }
    .bb-ver { font-size: 10px; font-weight: 400; color: #6f747b; }
    .bb-icon-btn {
      width: 28px;
      height: 28px;
      padding: 0;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: #8b9097;
      cursor: pointer;
      font: inherit;
      font-size: 14px;
      line-height: 1;
    }
    .bb-icon-btn:hover { background: #2d3035; color: #fff; }

    .bb-tabs {
      display: flex;
      flex: none;
      padding: 0 12px;
      border-bottom: 1px solid #2b2e33;
    }
    .bb-tab {
      flex: 1;
      padding: 9px 0 10px;
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: #9aa0a8;
      font: inherit;
      font-size: 13px;
      cursor: pointer;
    }
    .bb-tab.is-active { color: #fb7299; border-bottom-color: #fb7299; font-weight: 600; }

    .bb-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 12px 14px 14px;
      scrollbar-width: thin;
      scrollbar-color: #3b3e44 transparent;
    }
    .bb-body::-webkit-scrollbar { width: 7px; }
    .bb-body::-webkit-scrollbar-thumb { background: #3b3e44; border-radius: 4px; }

    .bb-pane { display: none; }
    .bb-pane.is-active { display: block; }

    .bb-input, .bb-select, .bb-textarea {
      width: 100%;
      min-width: 0;
      padding: 8px 10px;
      border: 1px solid #34373d;
      border-radius: 8px;
      background: #25272b;
      color: #e7e9ec;
      font: inherit;
      font-size: 13px;
      outline: none;
    }
    .bb-input::placeholder, .bb-textarea::placeholder { color: #6f747b; }
    .bb-input:focus, .bb-select:focus, .bb-textarea:focus {
      border-color: #fb7299;
      box-shadow: 0 0 0 2px rgba(251, 114, 153, .16);
    }
    .bb-select { cursor: pointer; }
    .bb-textarea { resize: vertical; min-height: 74px; line-height: 1.5; }

    .bb-btn {
      padding: 8px 12px;
      border: 1px solid #3a3d43;
      border-radius: 8px;
      background: #2a2c31;
      color: #e7e9ec;
      font: inherit;
      font-size: 13px;
      cursor: pointer;
      transition: background .15s, border-color .15s, color .15s;
      white-space: nowrap;
    }
    .bb-btn:hover { background: #33363c; border-color: #4a4e55; }
    .bb-btn.primary { background: #fb7299; border-color: #fb7299; color: #fff; font-weight: 600; }
    .bb-btn.primary:hover { background: #fc86a8; border-color: #fc86a8; }
    .bb-btn.small { padding: 6px 10px; font-size: 12px; }
    .bb-btn.bb-danger { color: #ff8b9c; border-color: rgba(255, 90, 110, .35); background: rgba(255, 90, 110, .08); }
    .bb-btn.bb-danger:hover { background: rgba(255, 90, 110, .16); border-color: rgba(255, 90, 110, .55); }
    .bb-mini {
      width: 26px;
      height: 26px;
      padding: 0;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: #8b9097;
      font: inherit;
      font-size: 14px;
      line-height: 1;
      cursor: pointer;
      flex: none;
    }
    .bb-mini:hover { background: #2e3136; color: #fff; }
    .bb-mini.danger:hover { background: rgba(255, 90, 110, .14); color: #ff6b81; }

    .bb-form {
      padding: 10px;
      margin-bottom: 10px;
      border: 1px solid #2f3237;
      border-radius: 10px;
      background: #232529;
    }
    .bb-form-row { display: flex; gap: 8px; }
    .bb-form-row .bb-input { flex: 1; }
    .bb-form-meta { display: flex; gap: 8px; margin-top: 8px; }
    .bb-form-meta .bb-select { flex: 1; }
    .bb-form-msg { display: none; margin-top: 6px; font-size: 11px; line-height: 1.5; }
    .bb-form-msg.is-error, .bb-form-msg.is-ok { display: block; }
    .bb-form-msg.is-error { color: #ff8b9c; }
    .bb-form-msg.is-ok { color: #72d6a5; }
    .bb-hint { margin-top: 6px; font-size: 11px; line-height: 1.5; color: #7f848c; }

    .bb-list-tools { display: flex; align-items: center; gap: 10px; margin-bottom: 4px; }
    .bb-list-tools .bb-input { flex: 1; padding: 7px 10px; }
    .bb-count { flex: none; font-size: 11px; color: #7f848c; }

    .bb-rule-list { margin: 0 -4px; }
    .bb-rule {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 9px 4px;
      border-bottom: 1px solid #27292d;
    }
    .bb-rule:last-child { border-bottom: 0; }
    .bb-rule.is-off { opacity: .45; }
    .bb-rule-main { flex: 1; min-width: 0; }
    .bb-rule-text {
      overflow: hidden;
      color: #e9ebef;
      font-size: 13px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .bb-rule.is-invalid .bb-rule-text { color: #ff8b9c; }
    .bb-rule-tags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 3px; }
    .bb-tag {
      padding: 3px 6px;
      border-radius: 4px;
      background: #2c2f34;
      color: #9aa0a8;
      font-size: 10px;
      line-height: 1;
      white-space: nowrap;
    }
    .bb-tag.regex { background: rgba(0, 174, 236, .14); color: #57c7f2; }
    .bb-tag.error { background: rgba(255, 90, 110, .15); color: #ff8b9c; }

    .bb-switch {
      appearance: none;
      -webkit-appearance: none;
      width: 34px;
      height: 19px;
      margin: 0;
      border: 0;
      border-radius: 10px;
      background: #3a3d43;
      position: relative;
      cursor: pointer;
      flex: none;
      transition: background .15s;
    }
    .bb-switch::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 15px;
      height: 15px;
      border-radius: 50%;
      background: #fff;
      box-shadow: 0 1px 3px rgba(0, 0, 0, .35);
      transition: transform .15s;
    }
    .bb-switch:checked { background: #fb7299; }
    .bb-switch:checked::after { transform: translateX(15px); }

    .bb-group {
      padding: 10px 0 12px;
      border-bottom: 1px solid #27292d;
    }
    .bb-group:first-child { padding-top: 0; }
    .bb-group:last-child { border-bottom: 0; padding-bottom: 0; }
    .bb-group-title {
      display: flex;
      align-items: baseline;
      gap: 6px;
      margin-bottom: 4px;
      color: #f1f2f4;
      font-size: 12px;
      font-weight: 700;
    }
    .bb-group-sub { color: #7f848c; font-size: 10px; font-weight: 400; }
    .bb-group-desc { margin: 0 0 8px; color: #7f848c; font-size: 11px; line-height: 1.6; }
    .bb-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 0;
      cursor: pointer;
    }
    .bb-row-label { display: block; color: #d7dae0; font-size: 13px; }
    .bb-row-desc { display: block; margin-top: 1px; color: #72777e; font-size: 10px; }
    .bb-radio {
      width: 15px;
      height: 15px;
      margin: 0;
      accent-color: #fb7299;
      flex: none;
    }
    .bb-btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }

    .bb-stats { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; }
    .bb-stat {
      padding: 8px 3px;
      border: 1px solid #2f3237;
      border-radius: 8px;
      background: #232529;
      text-align: center;
    }
    .bb-stat b { display: block; color: #fb7299; font-size: 16px; line-height: 1.2; }
    .bb-stat span { color: #8b9097; font-size: 10px; }

    .bb-empty {
      padding: 22px 8px;
      color: #6f747b;
      font-size: 12px;
      text-align: center;
    }

    .bb-status {
      flex: none;
      min-height: 33px;
      padding: 8px 14px;
      border-top: 1px solid #2b2e31;
      color: #7f848c;
      font-size: 11px;
      line-height: 1.5;
    }
    .bb-status.is-error { color: #ff8b9c; }

    @media (max-width: 480px) {
      .bb-fab { right: 14px; bottom: 14px; }
      .bb-panel {
        right: 12px;
        bottom: 76px;
        width: calc(100vw - 24px);
        max-height: calc(100vh - 100px);
      }
    }
  `;

  const PANEL_HTML = `
    <button class="bb-fab" id="bb-fab" type="button" title="B站屏蔽助手（Alt+B）">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path fill="currentColor" d="M12 2 4.5 5v6.1c0 4.8 3.2 8.9 7.5 10.3 4.3-1.4 7.5-5.5 7.5-10.3V5L12 2Zm0 2.2 5.5 2.1v5c0 3.8-2.4 7.1-5.5 8.4-3.1-1.3-5.5-4.6-5.5-8.4v-5L12 4.2Z"/>
      </svg>
      <span class="bb-badge" id="bb-badge" hidden>0</span>
    </button>

    <section class="bb-panel" id="bb-panel" hidden>
      <header class="bb-head">
        <div class="bb-title">
          <span class="bb-dot"></span>
          B站屏蔽助手
          <span class="bb-ver">v${VERSION}</span>
        </div>
        <button class="bb-icon-btn" id="bb-close" type="button" title="关闭">✕</button>
      </header>

      <nav class="bb-tabs">
        <button class="bb-tab is-active" type="button" data-tab="rules">屏蔽词</button>
        <button class="bb-tab" type="button" data-tab="settings">设置</button>
        <button class="bb-tab" type="button" data-tab="data">数据</button>
      </nav>

      <div class="bb-body">
        <div class="bb-pane is-active" data-pane="rules">
          <form class="bb-form" id="bb-rule-form">
            <div class="bb-form-row">
              <input class="bb-input" id="bb-rule-text" type="text" maxlength="${MAX_PATTERN_LEN}"
                placeholder="输入屏蔽词，例如：某个关键词" autocomplete="off" spellcheck="false">
              <button class="bb-btn primary" id="bb-rule-submit" type="submit">添加</button>
            </div>
            <div class="bb-form-meta">
              <select class="bb-select" id="bb-rule-mode">
                <option value="keyword">关键词</option>
                <option value="regex">正则</option>
              </select>
              <select class="bb-select" id="bb-rule-scope">
                <option value="video">视频卡片</option>
                <option value="all">全部位置</option>
                <option value="title">仅标题</option>
                <option value="uploader">仅 UP 主</option>
                <option value="danmaku">仅弹幕</option>
                <option value="comment">仅评论</option>
                <option value="live">仅直播</option>
              </select>
              <button class="bb-btn" id="bb-rule-cancel" type="button" hidden>取消</button>
            </div>
            <div class="bb-hint" id="bb-rule-hint">关键词不区分大小写，包含即匹配；默认匹配标题和 UP 主。</div>
            <div class="bb-form-msg" id="bb-form-msg"></div>
          </form>

          <div class="bb-list-tools">
            <input class="bb-input" id="bb-search" type="search" placeholder="搜索已有屏蔽词" autocomplete="off">
            <span class="bb-count" id="bb-count">0 条</span>
          </div>
          <div class="bb-rule-list" id="bb-rule-list"></div>
        </div>

        <div class="bb-pane" data-pane="settings">
          <div class="bb-group">
            <div class="bb-group-title">总开关</div>
            <label class="bb-row">
              <span>
                <span class="bb-row-label">启用屏蔽</span>
                <span class="bb-row-desc">关闭后立即还原页面内容</span>
              </span>
              <input class="bb-switch" type="checkbox" data-setting="enabled">
            </label>
          </div>

          <div class="bb-group">
            <div class="bb-group-title">过滤范围</div>
            <label class="bb-row">
              <span>
                <span class="bb-row-label">视频卡片</span>
                <span class="bb-row-desc">首页、搜索、相关推荐、排行榜等</span>
              </span>
              <input class="bb-switch" type="checkbox" data-setting="cards">
            </label>
            <label class="bb-row">
              <span>
                <span class="bb-row-label">同时匹配 UP 主名</span>
                <span class="bb-row-desc">关闭后只匹配标题</span>
              </span>
              <input class="bb-switch" type="checkbox" data-setting="uploader">
            </label>
            <label class="bb-row">
              <span class="bb-row-label">弹幕</span>
              <input class="bb-switch" type="checkbox" data-setting="danmaku">
            </label>
            <label class="bb-row">
              <span class="bb-row-label">评论（含楼中楼）</span>
              <input class="bb-switch" type="checkbox" data-setting="comments">
            </label>
            <label class="bb-row">
              <span>
                <span class="bb-row-label">隐藏全部直播推荐</span>
                <span class="bb-row-desc">不需要关键词，直接隐藏直播卡片</span>
              </span>
              <input class="bb-switch" type="checkbox" data-setting="liveCards">
            </label>
            <label class="bb-row">
              <span>
                <span class="bb-row-label">隐藏全部广告卡片</span>
                <span class="bb-row-desc">识别“广告 / 推广”角标和推广链接</span>
              </span>
              <input class="bb-switch" type="checkbox" data-setting="ads">
            </label>
          </div>

          <div class="bb-group">
            <div class="bb-group-title">显示与方式</div>
            <label class="bb-row">
              <span class="bb-row-label">直接隐藏</span>
              <input class="bb-radio" type="radio" name="bb-action" value="hide">
            </label>
            <label class="bb-row">
              <span>
                <span class="bb-row-label">模糊处理</span>
                <span class="bb-row-desc">保留占位，内容不可读</span>
              </span>
              <input class="bb-radio" type="radio" name="bb-action" value="blur">
            </label>
            <label class="bb-row">
              <span class="bb-row-label">悬浮按钮显示屏蔽计数</span>
              <input class="bb-switch" type="checkbox" data-setting="showBadge">
            </label>
            <label class="bb-row">
              <span>
                <span class="bb-row-label">控制台调试日志</span>
                <span class="bb-row-desc">排查选择器问题时使用</span>
              </span>
              <input class="bb-switch" type="checkbox" data-setting="debug">
            </label>
          </div>

          <div class="bb-group">
            <div class="bb-group-title">白名单</div>
            <div class="bb-group-desc">命中白名单的内容不会被关键词屏蔽；每行一条，支持 /正则/ 写法。</div>
            <textarea class="bb-textarea" id="bb-whitelist" rows="4" placeholder="例如：允许保留的内容"></textarea>
            <div class="bb-btn-row">
              <button class="bb-btn" id="bb-whitelist-save" type="button">保存白名单</button>
            </div>
            <div class="bb-form-msg" id="bb-whitelist-msg"></div>
          </div>
        </div>

        <div class="bb-pane" data-pane="data">
          <div class="bb-group">
            <div class="bb-group-title">本次运行统计 <span class="bb-group-sub">累计</span></div>
            <div class="bb-stats">
              <div class="bb-stat"><b id="bb-stat-video">0</b><span>视频</span></div>
              <div class="bb-stat"><b id="bb-stat-live">0</b><span>直播</span></div>
              <div class="bb-stat"><b id="bb-stat-ad">0</b><span>广告</span></div>
              <div class="bb-stat"><b id="bb-stat-danmaku">0</b><span>弹幕</span></div>
              <div class="bb-stat"><b id="bb-stat-comment">0</b><span>评论</span></div>
            </div>
            <div class="bb-group-desc" style="margin-top:8px">共 <b id="bb-stat-total">0</b> 项。修改规则或设置后会重新统计。</div>
          </div>

          <div class="bb-group">
            <div class="bb-group-title">导入 / 导出</div>
            <div class="bb-btn-row">
              <button class="bb-btn" id="bb-export" type="button">导出 JSON</button>
              <button class="bb-btn" id="bb-copy" type="button">复制 JSON</button>
              <button class="bb-btn" id="bb-import-file-btn" type="button">导入文件</button>
              <input id="bb-import-file" type="file" accept=".json,application/json" hidden>
            </div>
            <textarea class="bb-textarea" id="bb-import-text" rows="4"
              placeholder="或粘贴 JSON 后点击下方按钮" spellcheck="false" style="margin-top:8px"></textarea>
            <div class="bb-btn-row">
              <button class="bb-btn" id="bb-import-text-btn" type="button">导入文本</button>
            </div>
            <div class="bb-form-msg" id="bb-import-msg"></div>
          </div>

          <div class="bb-group">
            <button class="bb-btn bb-danger" id="bb-clear-rules" type="button">清空所有屏蔽词</button>
          </div>
        </div>
      </div>

      <footer class="bb-status" id="bb-status">${DEFAULT_STATUS}</footer>
    </section>
  `;

  function buildPanel() {
    if (shadow) return;

    host = document.createElement('div');
    host.id = PANEL_HOST_ID;
    host.style.cssText = [
      'all: initial',
      'display: block',
      'position: fixed',
      'inset: 0',
      'z-index: 2147483647',
      'pointer-events: none'
    ].join(';');

    try {
      shadow = host.attachShadow({ mode: 'open' });
    } catch (err) {
      console.error('[B站屏蔽] 无法创建 Shadow DOM', err);
      return;
    }

    shadow.innerHTML = '<style>' + PANEL_CSS + '</style>' + PANEL_HTML;
    document.documentElement.appendChild(host);

    fabEl = $('#bb-fab');
    badgeEl = $('#bb-badge');
    panelEl = $('#bb-panel');
    statusEl = $('#bb-status');

    bindPanelEvents();
    refreshAll();
  }

  function bindPanelEvents() {
    if (!shadow) return;

    shadow.addEventListener('click', handlePanelClick);
    shadow.addEventListener('change', handlePanelChange);
    shadow.addEventListener('submit', (event) => {
      event.preventDefault();
      addOrUpdateRule();
    });

    const search = $('#bb-search');
    if (search) {
      search.addEventListener('input', renderRules);
    }

    const mode = $('#bb-rule-mode');
    if (mode) {
      mode.addEventListener('change', updateRuleHint);
    }

    const scope = $('#bb-rule-scope');
    if (scope) {
      scope.addEventListener('change', updateRuleHint);
    }
  }

  function handlePanelClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;

    const button = target.closest('button');
    if (!button) return;

    if (button.id === 'bb-fab') {
      togglePanel();
      return;
    }
    if (button.id === 'bb-close') {
      closePanel();
      return;
    }
    if (button.dataset.tab) {
      switchTab(button.dataset.tab);
      return;
    }
    if (button.id === 'bb-rule-cancel') {
      resetRuleForm();
      return;
    }
    if (button.id === 'bb-export') {
      exportConfig();
      return;
    }
    if (button.id === 'bb-copy') {
      copyConfig();
      return;
    }
    if (button.id === 'bb-import-file-btn') {
      const input = $('#bb-import-file');
      if (input) input.click();
      return;
    }
    if (button.id === 'bb-import-text-btn') {
      const textarea = $('#bb-import-text');
      importConfigText(textarea ? textarea.value : '');
      return;
    }
    if (button.id === 'bb-clear-rules') {
      clearRules();
      return;
    }
    if (button.id === 'bb-whitelist-save') {
      saveWhitelist();
      return;
    }

    const ruleRow = target.closest('.bb-rule');
    const ruleId = ruleRow && ruleRow.dataset.id;
    if (!ruleId) return;

    if (button.dataset.act === 'edit') {
      editRule(ruleId);
    } else if (button.dataset.act === 'del') {
      deleteRule(ruleId);
    }
  }

  function handlePanelChange(event) {
    const target = event.target;
    if (!target) return;

    if (target.matches('input[name="bb-action"]')) {
      setSetting('action', target.value === 'blur' ? 'blur' : 'hide');
      return;
    }

    if (target.matches('input[data-setting]')) {
      setSetting(target.dataset.setting, target.checked);
      return;
    }

    if (target.matches('input[data-act="toggle"]')) {
      const row = target.closest('.bb-rule');
      if (row && row.dataset.id) toggleRule(row.dataset.id, target.checked);
      return;
    }

    if (target.id === 'bb-import-file') {
      const file = target.files && target.files[0];
      if (file) importFile(file);
      target.value = '';
    }
  }

  function switchTab(name) {
    if (!['rules', 'settings', 'data'].includes(name)) return;
    activeTab = name;

    for (const tab of $all('.bb-tab')) {
      tab.classList.toggle('is-active', tab.dataset.tab === name);
    }
    for (const pane of $all('.bb-pane')) {
      pane.classList.toggle('is-active', pane.dataset.pane === name);
    }

    if (name === 'settings') {
      refreshSettingsControls();
      loadWhitelistTextarea();
    }
    if (name === 'data') {
      refreshStats();
    }
    if (name === 'rules') {
      renderRules();
    }
  }

  function openPanel(tab) {
    if (!panelEl) return;
    if (tab) switchTab(tab);
    refreshAll();
    panelEl.hidden = false;
    fabEl.classList.add('is-open');

    if (activeTab === 'rules') {
      window.setTimeout(() => {
        const input = $('#bb-rule-text');
        if (input) input.focus({ preventScroll: true });
      }, 30);
    }
  }

  function closePanel() {
    if (!panelEl) return;
    panelEl.hidden = true;
    if (fabEl) fabEl.classList.remove('is-open');
    try {
      if (shadow.activeElement && typeof shadow.activeElement.blur === 'function') {
        shadow.activeElement.blur();
      }
    } catch (err) {
      // ignore
    }
  }

  function togglePanel() {
    if (!panelEl) return;
    if (panelEl.hidden) openPanel();
    else closePanel();
  }

  function setStatus(text, isError) {
    if (!statusEl) return;
    statusEl.textContent = text || DEFAULT_STATUS;
    statusEl.classList.toggle('is-error', Boolean(isError));

    if (statusTimer) window.clearTimeout(statusTimer);
    statusTimer = window.setTimeout(() => {
      if (statusEl) {
        statusEl.textContent = DEFAULT_STATUS;
        statusEl.classList.remove('is-error');
      }
    }, 4000);
  }

  function refreshAll() {
    if (!config) return;
    applyMode();
    refreshSettingsControls();
    renderRules();
    refreshBadge();
    refreshStats();
    loadWhitelistTextarea();
  }

  function refreshSettingsControls() {
    if (!config) return;

    for (const input of $all('input[data-setting]')) {
      const key = input.dataset.setting;
      if (hasOwn(config.settings, key) && typeof config.settings[key] === 'boolean') {
        input.checked = config.settings[key];
      }
    }

    for (const radio of $all('input[name="bb-action"]')) {
      radio.checked = radio.value === config.settings.action;
    }
  }

  function refreshBadge() {
    if (!badgeEl || !config) return;
    const total = totalBlocked();
    badgeEl.textContent = total > 999 ? '999+' : String(total);
    badgeEl.hidden = !config.settings.showBadge || total === 0;

    if (fabEl) {
      fabEl.classList.toggle('is-disabled', !config.settings.enabled);
      fabEl.title = config.settings.enabled
        ? 'B站屏蔽助手（Alt+B）'
        : 'B站屏蔽助手已关闭（Alt+B）';
    }
  }

  function refreshStats() {
    if (!shadow) return;
    const setText = (id, value) => {
      const element = shadow.getElementById(id);
      if (element) element.textContent = String(value);
    };
    setText('bb-stat-video', stats.video);
    setText('bb-stat-live', stats.live);
    setText('bb-stat-ad', stats.ad);
    setText('bb-stat-danmaku', stats.danmaku);
    setText('bb-stat-comment', stats.comment);
    setText('bb-stat-total', totalBlocked());
  }

  function renderRules() {
    if (!shadow || !config) return;

    const searchInput = $('#bb-search');
    const query = searchInput ? normalizeText(searchInput.value).toLowerCase() : '';
    const list = $('#bb-rule-list');
    const count = $('#bb-count');

    if (!list) return;

    const rules = query
      ? config.rules.filter((rule) => normalizeText(rule.text).toLowerCase().includes(query))
      : config.rules;

    if (count) {
      count.textContent = query
        ? '筛选 ' + rules.length + ' / ' + config.rules.length + ' 条'
        : '共 ' + config.rules.length + ' 条';
    }

    if (!rules.length) {
      list.innerHTML = query
        ? '<div class="bb-empty">没有匹配的屏蔽词</div>'
        : '<div class="bb-empty">还没有屏蔽词<br>在上方输入关键词开始</div>';
      return;
    }

    const html = rules.map((rule) => {
      const error = getRuleError(rule);
      const modeLabel = MODES[rule.mode] || rule.mode;
      const scopeLabel = SCOPES[rule.scope] || rule.scope;
      const modeClass = rule.mode === 'regex' ? ' regex' : '';

      return [
        '<div class="bb-rule' + (rule.enabled ? '' : ' is-off') + (error ? ' is-invalid' : '') + '" data-id="' + escapeHtml(rule.id) + '">',
        '  <input class="bb-switch" type="checkbox" data-act="toggle"' + (rule.enabled ? ' checked' : '') + ' title="启用 / 停用">',
        '  <div class="bb-rule-main">',
        '    <div class="bb-rule-text" title="' + escapeHtml(rule.text) + '">' + escapeHtml(rule.text) + '</div>',
        '    <div class="bb-rule-tags">',
        '      <span class="bb-tag' + modeClass + '">' + escapeHtml(modeLabel) + '</span>',
        '      <span class="bb-tag">' + escapeHtml(scopeLabel) + '</span>',
        error ? '      <span class="bb-tag error" title="' + escapeHtml(error) + '">规则错误</span>' : '',
        '    </div>',
        '  </div>',
        '  <button class="bb-mini" type="button" data-act="edit" title="编辑">✎</button>',
        '  <button class="bb-mini danger" type="button" data-act="del" title="删除">✕</button>',
        '</div>'
      ].join('\n');
    }).join('');

    list.innerHTML = html;
  }

  function updateRuleHint() {
    const hint = $('#bb-rule-hint');
    const mode = $('#bb-rule-mode');
    const scope = $('#bb-rule-scope');
    if (!hint || !mode) return;

    const scopeText = {
      video: '作用于视频卡片标题和 UP 主。',
      title: '只匹配视频标题。',
      uploader: '只匹配 UP 主名。',
      all: '作用于视频卡片、弹幕、评论和直播。',
      danmaku: '只匹配弹幕内容。',
      comment: '只匹配评论和楼中楼内容。',
      live: '只匹配直播卡片标题和主播名。'
    };

    const base = mode.value === 'regex'
      ? '正则写法：/关键词|另一个词/i，也可以直接输入表达式。'
      : '关键词不区分大小写，包含即匹配。';

    hint.textContent = base + (scopeText[scope ? scope.value : ''] || '');
  }

  function setRuleFormMessage(text, isError) {
    setElementMessage($('#bb-form-msg'), text, isError);
  }

  function resetRuleForm() {
    editingRuleId = null;
    const input = $('#bb-rule-text');
    const mode = $('#bb-rule-mode');
    const scope = $('#bb-rule-scope');
    const submit = $('#bb-rule-submit');
    const cancel = $('#bb-rule-cancel');

    if (input) input.value = '';
    if (mode) mode.value = 'keyword';
    if (scope) scope.value = 'video';
    if (submit) submit.textContent = '添加';
    if (cancel) cancel.hidden = true;

    setRuleFormMessage('');
    updateRuleHint();
  }

  function addOrUpdateRule() {
    if (!config) return;

    const input = $('#bb-rule-text');
    const modeElement = $('#bb-rule-mode');
    const scopeElement = $('#bb-rule-scope');
    if (!input || !modeElement || !scopeElement) return;

    const text = input.value.trim();
    const mode = modeElement.value === 'regex' ? 'regex' : 'keyword';
    const scope = hasOwn(SCOPES, scopeElement.value) ? scopeElement.value : 'video';

    if (!text) {
      setRuleFormMessage('请输入屏蔽词', true);
      input.focus();
      return;
    }
    if (text.length > MAX_PATTERN_LEN) {
      setRuleFormMessage('屏蔽词不能超过 ' + MAX_PATTERN_LEN + ' 个字符', true);
      return;
    }

    const candidate = {
      id: editingRuleId || makeId(),
      text,
      mode,
      scope,
      enabled: true
    };

    try {
      compileRule(candidate);
    } catch (err) {
      setRuleFormMessage('规则无效：' + (err.message || err), true);
      return;
    }

    const comparable = normalizeText(text).toLowerCase();
    const duplicate = config.rules.find((rule) => {
      if (editingRuleId && rule.id === editingRuleId) return false;
      return rule.mode === mode &&
        rule.scope === scope &&
        normalizeText(rule.text).toLowerCase() === comparable;
    });

    if (duplicate) {
      setRuleFormMessage('已存在相同范围、相同类型的规则', true);
      return;
    }

    let isEditing = false;

    if (editingRuleId) {
      const index = config.rules.findIndex((rule) => rule.id === editingRuleId);
      if (index >= 0) {
        candidate.enabled = config.rules[index].enabled;
        config.rules[index] = candidate;
        isEditing = true;
      }
    }

    if (!isEditing) {
      if (config.rules.length >= MAX_RULES) {
        setRuleFormMessage('最多只能保存 ' + MAX_RULES + ' 条屏蔽词', true);
        return;
      }
      config.rules.unshift(candidate);
    }

    persistConfig();
    rebuildEngine();
    resetRuleForm();
    renderRules();
    queueRescan(30);
    setStatus(isEditing ? '规则已更新' : '已添加屏蔽词');
  }

  function editRule(id) {
    const rule = config.rules.find((item) => item.id === id);
    if (!rule) return;

    editingRuleId = id;
    const input = $('#bb-rule-text');
    const mode = $('#bb-rule-mode');
    const scope = $('#bb-rule-scope');
    const submit = $('#bb-rule-submit');
    const cancel = $('#bb-rule-cancel');

    if (input) {
      input.value = rule.text;
      input.focus();
    }
    if (mode) mode.value = rule.mode;
    if (scope) scope.value = rule.scope;
    if (submit) submit.textContent = '保存';
    if (cancel) cancel.hidden = false;

    setRuleFormMessage('');
    updateRuleHint();
    switchTab('rules');
  }

  function deleteRule(id) {
    const index = config.rules.findIndex((rule) => rule.id === id);
    if (index < 0) return;

    config.rules.splice(index, 1);
    if (editingRuleId === id) resetRuleForm();

    persistConfig();
    rebuildEngine();
    renderRules();
    queueRescan(30);
    setStatus('已删除规则');
  }

  function toggleRule(id, enabled) {
    const rule = config.rules.find((item) => item.id === id);
    if (!rule) return;

    rule.enabled = Boolean(enabled);
    persistConfig();
    rebuildEngine();
    renderRules();
    queueRescan(30);
    setStatus(enabled ? '规则已启用' : '规则已停用');
  }

  function setSetting(key, value) {
    if (!config || !hasOwn(DEFAULT_SETTINGS, key)) return;

    const oldValue = config.settings[key];

    if (key === 'action') {
      config.settings.action = value === 'blur' ? 'blur' : 'hide';
    } else {
      config.settings[key] = Boolean(value);
    }

    persistConfig();

    if (key === 'action') {
      applyMode();
      queueRescan(30);
      setStatus('显示方式已更新');
      return;
    }

    if (key === 'showBadge') {
      refreshBadge();
      setStatus('设置已保存');
      return;
    }

    if (key === 'debug') {
      setStatus('设置已保存');
      if (config.settings.debug) console.info('[B站屏蔽] 调试日志已开启');
      return;
    }

    if (key === 'enabled') {
      applyMode();
      queueRescan(30);
      setStatus(config.settings.enabled ? '屏蔽已开启' : '屏蔽已关闭');
      return;
    }

    if (oldValue !== config.settings[key]) {
      queueRescan(30);
    }
    setStatus('设置已保存');
  }

  function loadWhitelistTextarea() {
    if (!config) return;
    const textarea = $('#bb-whitelist');
    if (!textarea) return;
    try {
      if (shadow.activeElement === textarea) return;
    } catch (err) {
      // ignore
    }
    textarea.value = config.whitelist.join('\n');
  }

  function saveWhitelist() {
    if (!config) return;

    const textarea = $('#bb-whitelist');
    const message = $('#bb-whitelist-msg');
    if (!textarea) return;

    const lines = textarea.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const unique = Array.from(new Set(lines));

    if (unique.length > MAX_WHITELIST) {
      setElementMessage(message, '白名单最多 ' + MAX_WHITELIST + ' 条', true);
      return;
    }

    const invalid = [];
    for (const line of unique) {
      try {
        compileWhitelistEntry(line);
      } catch (err) {
        invalid.push(line + '：' + (err.message || err));
      }
    }

    if (invalid.length) {
      setElementMessage(message, '有无效条目：' + invalid.slice(0, 2).join('；'), true);
      return;
    }

    config.whitelist = unique;
    persistConfig();
    rebuildEngine();
    queueRescan(30);
    setElementMessage(message, '白名单已保存', false);
    setStatus('白名单已保存');
  }

  /* ------------------------------------------------------------------ *
   * 导入 / 导出
   * ------------------------------------------------------------------ */

  function exportConfig() {
    if (!config) return;
    try {
      const text = JSON.stringify(config, null, 2);
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      const date = new Date().toISOString().slice(0, 10);
      anchor.href = url;
      anchor.download = 'bilibili-blocker-config-' + date + '.json';
      anchor.style.display = 'none';
      (document.body || document.documentElement).appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      setStatus('配置已导出');
    } catch (err) {
      console.error('[B站屏蔽] 导出失败', err);
      setStatus('导出失败：' + (err.message || err), true);
    }
  }

  async function copyConfig() {
    if (!config) return;
    const text = JSON.stringify(config, null, 2);
    let success = false;

    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        success = true;
      }
    } catch (err) {
      success = false;
    }

    if (!success) {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        (document.body || document.documentElement).appendChild(textarea);
        textarea.select();
        success = document.execCommand('copy');
        textarea.remove();
      } catch (err) {
        success = false;
      }
    }

    setStatus(success ? '配置已复制到剪贴板' : '复制失败，请改用导出文件', !success);
  }

  function importConfigText(text) {
    if (!config) return;

    const message = $('#bb-import-msg');
    let data = null;

    try {
      data = JSON.parse(String(text || ''));
    } catch (err) {
      setElementMessage(message, 'JSON 解析失败：' + (err.message || err), true);
      setStatus('导入失败', true);
      return;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      setElementMessage(message, '文件内容不是有效的配置对象', true);
      setStatus('导入失败', true);
      return;
    }

    if (!window.confirm('导入会覆盖当前所有屏蔽词、白名单和设置，确定继续？')) {
      return;
    }

    const next = sanitizeConfig(data);
    config = next;
    editingRuleId = null;

    persistConfig();
    rebuildEngine();
    applyMode();
    resetRuleForm();
    refreshAll();
    loadWhitelistTextarea();
    queueRescan(30);

    const dropped = Array.isArray(data.rules) ? Math.max(0, data.rules.length - next.rules.length) : 0;
    const suffix = dropped ? '（忽略 ' + dropped + ' 条无效规则）' : '';
    setElementMessage(message, '导入成功：' + next.rules.length + ' 条规则' + suffix, false);
    setStatus('配置导入成功' + suffix);
  }

  function importFile(file) {
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      importConfigText(String(reader.result || ''));
    };
    reader.onerror = () => {
      setElementMessage($('#bb-import-msg'), '读取文件失败', true);
      setStatus('读取文件失败', true);
    };
    reader.readAsText(file);
  }

  function clearRules() {
    if (!config) return;
    if (!config.rules.length) {
      setStatus('当前没有屏蔽词可清空');
      return;
    }
    if (!window.confirm('确定清空所有屏蔽词？白名单和设置会保留。')) return;

    config.rules = [];
    editingRuleId = null;
    persistConfig();
    rebuildEngine();
    resetRuleForm();
    renderRules();
    queueRescan(30);
    setStatus('所有屏蔽词已清空');
  }

  /* ------------------------------------------------------------------ *
   * 调试 API
   * ------------------------------------------------------------------ */

  function exposeApi() {
    const api = {
      version: VERSION,
      get config() {
        return config ? JSON.parse(JSON.stringify(config)) : null;
      },
      get stats() {
        return Object.assign({ total: totalBlocked() }, stats);
      },
      addRule(text, options) {
        if (!config) throw new Error('尚未初始化');
        const opts = options || {};
        const candidate = {
          id: makeId(),
          text: String(text == null ? '' : text).trim(),
          mode: opts.mode === 'regex' ? 'regex' : 'keyword',
          scope: hasOwn(SCOPES, opts.scope) ? opts.scope : 'video',
          enabled: opts.enabled !== false
        };

        compileRule(candidate);
        if (config.rules.length >= MAX_RULES) throw new Error('规则数量已达上限');

        const duplicate = config.rules.find((rule) => {
          return rule.mode === candidate.mode &&
            rule.scope === candidate.scope &&
            normalizeText(rule.text).toLowerCase() === normalizeText(candidate.text).toLowerCase();
        });
        if (duplicate) return JSON.parse(JSON.stringify(duplicate));

        config.rules.unshift(candidate);
        persistConfig();
        rebuildEngine();
        if (shadow) renderRules();
        queueRescan(20);
        return JSON.parse(JSON.stringify(candidate));
      },
      removeRule(id) {
        if (!config) return false;
        const index = config.rules.findIndex((rule) => rule.id === id);
        if (index < 0) return false;
        config.rules.splice(index, 1);
        persistConfig();
        rebuildEngine();
        if (shadow) renderRules();
        queueRescan(20);
        return true;
      },
      setWhitelist(list) {
        if (!config) throw new Error('尚未初始化');
        if (!Array.isArray(list)) throw new Error('白名单必须是数组');
        const values = list.map((item) => String(item).trim()).filter(Boolean);
        for (const value of values) compileWhitelistEntry(value);
        config.whitelist = values.slice(0, MAX_WHITELIST);
        persistConfig();
        rebuildEngine();
        if (shadow) loadWhitelistTextarea();
        queueRescan(20);
        return config.whitelist.slice();
      },
      setSettings(partial) {
        if (!config) throw new Error('尚未初始化');
        if (!partial || typeof partial !== 'object') return;
        let changed = false;
        for (const key of Object.keys(partial)) {
          if (!hasOwn(DEFAULT_SETTINGS, key)) continue;
          if (key === 'action') {
            config.settings.action = partial[key] === 'blur' ? 'blur' : 'hide';
          } else {
            config.settings[key] = Boolean(partial[key]);
          }
          changed = true;
        }
        if (!changed) return;
        persistConfig();
        applyMode();
        if (shadow) {
          refreshSettingsControls();
          refreshBadge();
        }
        queueRescan(20);
      },
      rescan() {
        restoreAll();
        scanAll();
        return totalBlocked();
      },
      openPanel(tab) {
        openPanel(tab);
      },
      closePanel,
      togglePanel
    };

    try {
      pageWindow.__bb = api;
    } catch (err) {
      console.warn('[B站屏蔽] 调试接口挂载失败', err);
    }
  }

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ */

  function registerMenuCommand() {
    try {
      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('打开 B站屏蔽助手面板', () => {
          openPanel();
        });
      }
    } catch (err) {
      // ignore
    }
  }

  function bindGlobalKeys() {
    window.addEventListener('keydown', (event) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'b' || event.key === 'B')) {
        event.preventDefault();
        togglePanel();
        return;
      }

      if (event.key === 'Escape' && panelEl && !panelEl.hidden) {
        closePanel();
      }
    }, true);
  }

  async function boot() {
    try {
      config = await loadConfig();
      rebuildEngine();
      injectPageCss();
      applyMode();
      buildPanel();
      exposeApi();
      registerMenuCommand();
      bindGlobalKeys();
      startObserver();
      startTimers();
      scanAll();

      // 部分页面内容会延迟渲染，补两次扫描
      window.setTimeout(() => {
        if (config && config.settings.enabled) scanAll();
      }, 1000);
      window.setTimeout(() => {
        if (config && config.settings.enabled) scanAll();
      }, 3000);
    } catch (err) {
      console.error('[B站屏蔽] 启动失败', err);
    }
  }

  boot();
})();
