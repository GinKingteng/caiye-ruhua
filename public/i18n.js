/* 裁页入画界面多语言运行时（英文词典由 server 注入 window.__I18N__）。
   默认中文：不启用时所有函数原样返回，几乎零开销。
   启用时：
   - 文本节点/可见属性按「整句精确匹配 → 整句正则 patterns → 片段词表」翻译；
   - 维护原始文本 WeakMap，切回中文可精确还原；
   - MutationObserver 处理动态渲染（任务列表、进度、结果、体检报告等）；
   - 跳过 script/style/textarea/code/pre、[data-no-i18n]、contentEditable 与隐藏脚本节点。 */
(function () {
  'use strict';
  var I18N = window.__I18N__ || null;
  var LANG = (window.__UI_LANG__ || (I18N && I18N.lang) || (document.documentElement.getAttribute('lang')) || 'zh-CN');
  var HAS_CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/;
  var ATTRS = ['title', 'placeholder', 'aria-label', 'alt'];
  var enabled = false;
  var strings = {};
  var patterns = [];
  var fragRe = null;
  var fragMap = {};
  var exactRe = null;
  var origText = new WeakMap();
  var origAttr = new WeakMap();
  var observer = null;
  var queued = false;
  var pendingNodes = [];
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1, CODE: 1, PRE: 1, SVG: 0 };

  function hasCJK(s) { return s && HAS_CJK.test(s); }
  // 译文中残留的中文标点归一成英文标点（仅在已翻成英文时调用）
  function normPunct(x) {
    return String(x)
      .replace(/：/g, ': ').replace(/，/g, ', ').replace(/。/g, '. ')
      .replace(/（/g, ' (').replace(/）/g, ')').replace(/、/g, ', ')
      .replace(/；/g, '; ').replace(/！/g, '! ').replace(/？/g, '? ')
      .replace(/「/g, '“').replace(/」/g, '”').replace(/＋/g, '+').replace(/[ \t]{2,}/g, ' ').trim();
  }
  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function buildRules() {
    strings = (I18N && I18N.strings) || {};
    patterns = ((I18N && I18N.patterns) || []).map(function (p) {
      // 与 i18n-server.mjs 一致：re 不带锚点，只在整句范围匹配
      try { return { re: new RegExp('^(?:' + p.re + ')$'), en: p.en, r: p.re }; } catch (e) { return null; }
    }).filter(Boolean);
    // 片段词表：长度>=2 的中文键，按长度降序拼成一个正则，用于「模板拼出来的整句」中已知词块的替换
    // 上限 200：与 i18n-server.mjs 一致，让较长的固定错误句嵌在模板里也能整体英文化（仍要求结果无中文）
    var keys = Object.keys(strings).filter(function (k) { return k.length >= 2 && k.length <= 200 && hasCJK(k); })
      .sort(function (a, b) { return b.length - a.length; });
    fragMap = {};
    keys.forEach(function (k) { fragMap[k] = strings[k]; });
    if (keys.length) {
      try { fragRe = new RegExp(keys.map(escapeRe).join('|'), 'g'); } catch (e) { fragRe = null; }
    }
    if (Object.keys(strings).length) {
      try {
        // 精确单句查找用 Map（避免原型的 key 冲突）；精确表本身足够快
        exactRe = null;
      } catch (e) { exactRe = null; }
    }
  }

  function trCore(core) {
    if (!enabled || !core || !hasCJK(core)) return core;
    if (Object.prototype.hasOwnProperty.call(strings, core)) return strings[core];
    for (var i = 0; i < patterns.length; i++) {
      var p = patterns[i];
      var m = p.re.exec(core);
      if (m) {
        var o = core.replace(p.re, p.en);
        if (hasCJK(o) && fragRe) o = o.replace(fragRe, function (m0) { return fragMap[m0] != null ? fragMap[m0] : m0; });
        // 只有整句完全变成英文才采用；仍残留中文说明句子含内容/未被完整翻译，宁可保留原文也不产出中英混排（SH-103/SH-108）
        if (o !== core && !hasCJK(o)) return normPunct(o);
      }
    }
    var out = core;
    if (fragRe) out = out.replace(fragRe, function (m0) { return fragMap[m0] != null ? fragMap[m0] : m0; });
    if (out !== core && !hasCJK(out)) return normPunct(out);
    return core;
  }

  function tr(input) {
    if (input == null) return input;
    var s = String(input);
    if (!enabled || !hasCJK(s)) return s;
    // 保留首尾空白
    var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
    if (!m) return s;
    var out = trCore(m[2]);
    return m[1] + out + m[3];
  }

  function shouldSkipElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest && el.closest('[data-no-i18n]')) return true;
    if (el.isContentEditable) return true;
    if (el.closest && el.closest('script,style,noscript,textarea,code,pre')) return true;
    return false;
  }

  function translateTextNode(node) {
    var parent = node.parentNode;
    if (!parent || parent.nodeType !== 1) return;
    if (shouldSkipElement(parent)) return;
    var cur = node.nodeValue;
    if (cur == null) return;
    var isOurs = false;
    var stored = origText.get(node);
    if (stored !== undefined && cur === stored.translated) {
      // 本次翻译写入的英文：保持对应关系
      isOurs = true;
      if (!hasCJK(stored.original)) return;
      var next0 = tr(stored.original);
      if (next0 !== cur) { node.nodeValue = next0; stored.translated = next0; }
      return;
    }
    if (stored !== undefined && cur !== stored.original && !hasCJK(cur)) {
      // 代码重新渲染成英文（例如 tr() 已生成），同步原文
      stored.original = cur; stored.translated = cur; return;
    }
    if (!hasCJK(cur)) return;
    var next = tr(cur);
    if (next === cur) { origText.set(node, { original: cur, translated: cur }); return; }
    origText.set(node, { original: cur, translated: next });
    node.nodeValue = next;
  }

  function translateAttr(el, name) {
    var cur;
    try { cur = el.getAttribute(name); } catch (e) { return; }
    if (cur == null) return;
    var map = origAttr.get(el);
    if (!map) { map = {}; origAttr.set(el, map); }
    var rec = map[name];
    if (rec && cur === rec.translated) {
      if (!hasCJK(rec.original)) return;
      var n0 = tr(rec.original);
      if (n0 !== cur) { el.setAttribute(name, n0); rec.translated = n0; }
      return;
    }
    if (!hasCJK(cur)) { map[name] = { original: cur, translated: cur }; return; }
    var next = tr(cur);
    if (next === cur) { map[name] = { original: cur, translated: cur }; return; }
    map[name] = { original: cur, translated: next };
    try { el.setAttribute(name, next); } catch (e) {}
  }

  function translateElement(el) {
    if (!el || el.nodeType !== 1) return;
    // textarea 的正文绝不能机翻（用户输入），但它的 placeholder/title/aria-label 是界面文案，仍可翻译
    if (el.tagName !== 'TEXTAREA' && shouldSkipElement(el)) return;
    if (el.closest && el.closest('[data-no-i18n]')) return;
    for (var i = 0; i < ATTRS.length; i++) translateAttr(el, ATTRS[i]);
    if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit' || el.type === 'reset')) translateAttr(el, 'value');
  }

  function walk(root) {
    if (!enabled || !root) return;
    if (root.nodeType === 3) { translateTextNode(root); return; }
    if (root.nodeType === 1) {
      if (shouldSkipElement(root)) {
        if (root.tagName === 'TEXTAREA') translateElement(root);
        return;
      }
      translateElement(root);
    }
    var walker;
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: function (n) {
          if (n.nodeType === 1 && shouldSkipElement(n) && n.tagName !== 'TEXTAREA') return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
    } catch (e) { return; }
    var n = walker.currentNode;
    while (n) {
      if (n.nodeType === 3) translateTextNode(n);
      else if (n.nodeType === 1) translateElement(n);
      n = walker.nextNode();
    }
  }

  function flushMutations() {
    queued = false;
    if (!enabled) { pendingNodes.length = 0; return; }
    var nodes = pendingNodes.slice();
    pendingNodes.length = 0;
    for (var i = 0; i < nodes.length; i++) {
      try { walk(nodes[i]); } catch (e) {}
    }
  }

  function onMutations(list) {
    if (!enabled) return;
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (m.type === 'childList') {
        for (var j = 0; j < m.addedNodes.length; j++) pendingNodes.push(m.addedNodes[j]);
      } else if (m.type === 'characterData') {
        pendingNodes.push(m.target);
      } else if (m.type === 'attributes') {
        pendingNodes.push(m.target);
      }
    }
    if (pendingNodes.length && !queued) {
      queued = true;
      var run = function () { try { flushMutations(); } catch (e) {} };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run); else setTimeout(run, 0);
    }
  }

  function setLang(lang) {
    LANG = lang || 'zh-CN';
    var en = LANG !== 'zh-CN';
    document.documentElement.setAttribute('lang', LANG);
    if (en) {
      if (!I18N || !I18N.strings) return false;
      enabled = true;
      if (!fragRe && !Object.keys(strings).length) buildRules();
      if (observer) observer.disconnect();
      // 先还原所有已记录中的节点为中文，再整体翻译，保证切换后是目标语言
      restoreAll();
      walk(document.documentElement);
      if (observer) observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS.concat(['value']) });
    } else {
      enabled = false;
      if (observer) observer.disconnect();
      restoreAll();
    }
    try {
      var nh = window.webkit && window.webkit.messageHandlers;
      if (nh && nh.langChanged && typeof nh.langChanged.postMessage === 'function') nh.langChanged.postMessage(LANG === 'en-US' ? 'en-US' : 'zh-CN');
    } catch (e) {}
    try { window.dispatchEvent(new CustomEvent('caiye:langchange', { detail: { lang: LANG } })); } catch (e) {}
    return true;
  }

  function restoreAll() {
    var all = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT, null);
    var n;
    var saved = enabled; enabled = false;
    while ((n = all.nextNode())) {
      var rec = origText.get(n);
      if (rec && n.nodeValue === rec.translated && rec.original !== rec.translated) {
        // 仅在当前值仍是我们的译文时还原；若代码已重渲染（如刚切语言前为英文），保留
        n.nodeValue = rec.original;
      }
    }
    var els = document.querySelectorAll('[title],[placeholder],[aria-label],[alt],input[value]');
    for (var i = 0; i < els.length; i++) {
      (function (el) {
        var map = origAttr.get(el);
        if (!map) return;
        ATTRS.concat(['value']).forEach(function (name) {
          var rec = map[name];
          if (!rec) return;
          if (el.getAttribute(name) === rec.translated && rec.original !== rec.translated) el.setAttribute(name, rec.original);
        });
      })(els[i]);
    }
    enabled = saved;
  }

  function startObserver() {
    if (observer || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(onMutations);
  }

  function init() {
    if (LANG !== 'zh-CN') {
      startObserver();
      buildRules();
      setLang(LANG);
    } else {
      try { window.dispatchEvent(new CustomEvent('caiye:langchange', { detail: { lang: LANG } })); } catch (e) {}
    }
  }

  // 原生弹窗兜底翻译
  var _alert = window.alert, _confirm = window.confirm, _prompt = window.prompt;
  window.alert = function (msg) { return _alert.call(window, tr(msg)); };
  window.confirm = function (msg) { return _confirm.call(window, tr(msg)); };
  window.prompt = function (msg, def) { return _prompt.call(window, tr(msg), def); };

  window.t = tr;
  window.__i18n = {
    t: tr,
    setLang: function (lang) { if (!fragRe && lang !== 'zh-CN') buildRules(); if (lang !== 'zh-CN') startObserver(); return setLang(lang); },
    get lang() { return LANG; },
    get enabled() { return enabled; },
    translateDom: function (root) { walk(root || document.body); }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
