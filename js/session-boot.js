/**
 * 会话引导：必须在所有页面脚本之前加载。
 *
 * 登录相关状态原本分散在 api.js 与 nav.js，而各页脚本顺序并不统一
 * （admin/accounts.html 等页面先加载 nav.js 再加载 api.js），
 * 于是「谁先跑」决定了页头与鉴权判定能否看到登录态。这里把引导抽成独立文件，
 * 由每个页面第一个加载，顺序问题从根上消除。
 *
 * 职责：
 *   1. 消费「移交票」：站内链接新开标签页时由发起页写票，新标签页凭票继承发起页账号；
 *   2. 镜像兜底：手动新开标签页/粘贴网址没有发起页，用 localStorage 的最近登录凭据恢复，
 *      但要求 ai_tk 会话 Cookie 仍在（关闭浏览器即失效）；
 *   3. 提供写/清/签发移交票的统一入口 window.PlatformSession，
 *      供 api.js（登录、续签、退出）与 nav.js（新标签页链接）调用。
 */
(function () {
  const CREDENTIAL_KEYS = ['ai-platform-token', 'ai-platform-user'];
  const SESSION_KEYS = ['ai-platform-token', 'ai-platform-user', 'aiPlatformApi'];
  const HANDOFF_TTL_MS = 60 * 1000;
  const HANDOFF_PARAM = '_sso';

  const cookieAlive = () => {
    try { return /(?:^|;\s*)ai_tk=/.test(document.cookie); }
    catch { return false; }
  };

  function consumeTicket() {
    try {
      const id = new URLSearchParams(location.search).get(HANDOFF_PARAM);
      if (!id) return null;
      const key = 'ai-handoff:' + id;
      const raw = localStorage.getItem(key);
      localStorage.removeItem(key);
      if (!raw) return null;
      const payload = JSON.parse(raw);
      if (!payload || !payload.token || payload.exp < Date.now()) return null;
      return payload;
    } catch { return null; }
  }

  function stripTicket() {
    try {
      if (!new URLSearchParams(location.search).has(HANDOFF_PARAM)) return;
      const url = new URL(location.href);
      url.searchParams.delete(HANDOFF_PARAM);
      history.replaceState(history.state, '', url.pathname + (url.search || '') + url.hash);
    } catch { /* 忽略 */ }
  }

  function hydrate() {
    try {
      const ticket = consumeTicket();
      if (ticket) {
        sessionStorage.setItem('ai-platform-token', ticket.token);
        if (ticket.user) sessionStorage.setItem('ai-platform-user', ticket.user);
        if (ticket.api) sessionStorage.setItem('aiPlatformApi', ticket.api);
        /* 用票恢复的凭据同步回镜像，让后续手动新开标签页也有身份可继承 */
        try {
          localStorage.setItem('ai-platform-token', ticket.token);
          if (ticket.user) localStorage.setItem('ai-platform-user', ticket.user);
        } catch { /* 忽略 */ }
      } else if (cookieAlive() || navigator.cookieEnabled === false) {
        SESSION_KEYS.forEach((key) => {
          if (sessionStorage.getItem(key) !== null) return;
          const shared = localStorage.getItem(key);
          if (shared !== null) sessionStorage.setItem(key, shared);
        });
      }
      stripTicket();
    } catch { /* 隐私模式下 storage 不可用，按未登录处理 */ }
  }

  function save(key, value) {
    try { sessionStorage.setItem(key, value); } catch { /* 忽略 */ }
    try { localStorage.setItem(key, value); } catch { /* 忽略 */ }
  }

  /* 退出只清本标签页；镜像与 Cookie 只在确实属于本页这份凭据时才清，
     否则同一浏览器里另一个账号的标签页会被顺带踢下线 */
  function clear() {
    let token = '';
    try { token = sessionStorage.getItem('ai-platform-token') || ''; } catch { /* 忽略 */ }
    try { CREDENTIAL_KEYS.forEach((key) => sessionStorage.removeItem(key)); } catch { /* 忽略 */ }
    try {
      const mirror = localStorage.getItem('ai-platform-token') || '';
      if (!mirror || !token || mirror === token) CREDENTIAL_KEYS.forEach((key) => localStorage.removeItem(key));
    } catch { /* 忽略 */ }
    try {
      const m = /(?:^|;\s*)ai_tk=([^;]+)/.exec(document.cookie);
      const cookieToken = m ? decodeURIComponent(m[1]) : '';
      if (!cookieToken || !token || cookieToken === token) {
        document.cookie = 'ai_tk=; path=/; max-age=0; SameSite=Lax';
      }
    } catch { /* 忽略 */ }
  }

  function handoff(url) {
    try {
      const token = sessionStorage.getItem('ai-platform-token');
      if (!token) return url;
      /* 顺手清掉过期票，避免未使用的票在 localStorage 里长期堆积 */
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const name = localStorage.key(i);
        if (!name || !name.startsWith('ai-handoff:')) continue;
        try {
          const item = JSON.parse(localStorage.getItem(name) || 'null');
          if (!item || !(item.exp > Date.now())) localStorage.removeItem(name);
        } catch { localStorage.removeItem(name); }
      }
      const id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem('ai-handoff:' + id, JSON.stringify({
        token,
        user: sessionStorage.getItem('ai-platform-user') || '',
        api: sessionStorage.getItem('aiPlatformApi') || '1',
        exp: Date.now() + HANDOFF_TTL_MS
      }));
      const target = new URL(url, location.href);
      target.searchParams.set(HANDOFF_PARAM, id);
      return target.pathname + target.search + target.hash;
    } catch { return url; }
  }

  hydrate();
  window.PlatformSession = { save, clear, handoff, hydrate, HANDOFF_PARAM };
})();
