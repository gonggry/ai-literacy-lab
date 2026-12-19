/**
 * 学生端内容防护层（纯展示层，fail-open，零功能影响）。
 *
 * 设计约束（优先级从高到低）：
 *   1. 绝不修改任何题目、选项、解析的文本内容——DOM 文本与原文逐字一致，
 *      页内搜索、屏幕阅读、复制回执号等既有功能保持原样；
 *   2. 绝不读写 data-id / option.value / 答案 / 提交逻辑；
 *   3. 不监听 DOM 变动，不在切题时遍历文档，避免考试高频操作的卡顿；
 *   4. 任何异常一律静默放行，防护层自身永远不会阻断答题。
 *
 * 防护手段：
 *   A. 全局高优先级 CSS：对展示容器禁止选中、长按菜单、触摸标记；
 *      动态渲染的新节点自动继承，无需观察者。
 *   B. 捕获阶段事件冻结：window + document 双层，命中题目区域时
 *      preventDefault + stopImmediatePropagation，先于页面与插件处理器执行。
 *   C. 复制诱饵：拦截到复制时，向剪贴板写入带账号与时间的追踪文本。
 *   D. 独立水印层：fixed 覆盖层不影响点击，用于外传截图追溯。
 *   E. 风险信号：记录 webdriver 等特征，只写内存变量，不做拦截。
 */
(function () {
  'use strict';

  const STYLE_ID = 'shield-style';
  const WATERMARK_ID = 'shield-watermark';

  function safe(fn) { try { return fn(); } catch { /* fail-open */ } }

  function currentUser() {
    return safe(() => {
      const u = JSON.parse(sessionStorage.getItem('ai-platform-user') || 'null');
      return (u && (u.userId || u.name)) || '';
    }) || '';
  }

  /* 只覆盖题目相关展示容器；不含回执号、输入框、提交按钮。 */
  const GUARD_SELECTOR = [
    '.stem-text', '.question-type',
    '.options', '.option',
    '.material', '.case-text',
    '.review-stem', '.practice-review-item', '.result-question',
    '.explain', '.explanation', '.analysis'
  ].join(',');

  const SKIP_TAGS = { INPUT: 1, TEXTAREA: 1, SELECT: 1, OPTION: 1 };

  function inGuard(node) {
    return safe(() => {
      if (!node) return false;
      const el = node.nodeType === 1 ? node : (node.parentElement || null);
      if (!el) return false;
      if (SKIP_TAGS[el.tagName]) return false;
      return !!el.closest(GUARD_SELECTOR);
    }) || false;
  }

  /* ---------- A. 样式加固 ---------- */
  function injectStyle() {
    safe(() => {
      if (document.getElementById(STYLE_ID)) return;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent =
        GUARD_SELECTOR + ',' + GUARD_SELECTOR + ' * {' +
        '-webkit-user-select:none !important;' +
        '-moz-user-select:none !important;' +
        '-ms-user-select:none !important;' +
        'user-select:none !important;' +
        '-webkit-touch-callout:none !important;' +
        '}' +
        GUARD_SELECTOR + '::selection{background:transparent !important;color:inherit !important;}';
      (document.head || document.documentElement).appendChild(style);
    });
  }

  /* ---------- B/C. 事件冻结 + 复制诱饵 ---------- */
  function decoy() {
    const who = currentUser() || '访客';
    return '【内容受保护】已记录复制行为：' + who + ' · ' + new Date().toLocaleString('zh-CN');
  }

  function freeze(event) {
    safe(() => {
      const type = event.type;
      if (!inGuard(event.target)) {
        /* 复制事件还要看选区是否落在题目区域 */
        if (type === 'copy' || type === 'cut') {
          const sel = safe(() => window.getSelection && window.getSelection());
          if (!sel || !sel.rangeCount || !inGuard(sel.getRangeAt(0).commonAncestorContainer)) return;
        } else {
          return;
        }
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if ((type === 'copy' || type === 'cut') && event.clipboardData) {
        event.clipboardData.setData('text/plain', decoy());
      }
    });
  }

  function bindFreeze() {
    const events = ['copy', 'cut', 'selectstart', 'contextmenu', 'dragstart'];
    [window, document].forEach((root) => {
      events.forEach((name) => {
        safe(() => root.addEventListener(name, freeze, { capture: true, passive: false }));
      });
    });
  }

  /* ---------- D. 水印层 ---------- */
  function paintWatermark() {
    safe(() => {
      const who = currentUser();
      if (!who) return;
      let layer = document.getElementById(WATERMARK_ID);
      if (!layer) {
        layer = document.createElement('div');
        layer.id = WATERMARK_ID;
        layer.setAttribute('aria-hidden', 'true');
        layer.style.cssText =
          'position:fixed;left:0;top:0;right:0;bottom:0;' +
          'pointer-events:none;z-index:2147483000;opacity:0.06;' +
          'background-repeat:repeat;';
        (document.body || document.documentElement).appendChild(layer);
      }
      const label = who + ' ' + new Date().toISOString().slice(0, 10);
      const safeLabel = label.replace(/[<>&"']/g, '');
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="140">' +
        '<text x="8" y="64" font-size="15" font-family="sans-serif" fill="%23000" ' +
        'transform="rotate(-25 8 64)">' + safeLabel + '</text></svg>';
      layer.style.backgroundImage = 'url("data:image/svg+xml;utf8,' + svg + '")';
    });
  }

  /* ---------- E. 风险信号（只记录） ---------- */
  safe(() => {
    window.__shieldRisk = {
      webdriver: !!navigator.webdriver,
      at: Date.now()
    };
  });

  /* ---------- 轻量守护：仅检查样式节点是否在，不扫描 DOM ---------- */
  let timer = null;
  function boot() {
    injectStyle();
    bindFreeze();
    paintWatermark();
    safe(() => {
      timer = setInterval(() => {
        safe(() => {
          if (!document.getElementById(STYLE_ID)) injectStyle();
          if (!document.getElementById(WATERMARK_ID)) paintWatermark();
        });
      }, 5000);
    });
    safe(() => window.addEventListener('pagehide', () => {
      if (timer) clearInterval(timer);
    }, { once: true }));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
