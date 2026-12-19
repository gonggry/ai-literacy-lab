/**
 * 答卷单标签页互斥。
 *
 * 同一份答卷在两个标签页同时作答时，两边各自保存、各自推进游标，未同步的修改会互相覆盖。
 * 服务端的修订号乐观锁只能保证「不会静默写坏数据」，保证不了「两个页面都以为自己说了算」。
 * 这里用 localStorage 租约把「谁在作答」变成显式状态：
 *   - 进入答卷时申请租约，被其它标签页持有则提示用户选择「在本页接管」或「回原页继续」；
 *   - 持有者每 4 秒续租，租约 12 秒过期，标签页异常关闭后最多空转三拍即被接管；
 *   - 被接管的一方收到 exam-tab-lost 事件，立即停止保存，避免把旧状态写回服务端；
 *   - 任何异常一律放行（fail-open），绝不能让守卫本身挡住考试。
 */
(function () {
  const KEY = 'ai-exam-tab';
  const RENEW_MS = 4000;
  const LEASE_MS = 12000;
  const TAB_ID = 'tab-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  let attemptId = '';
  let timer = null;
  let lost = false;
  const listeners = [];

  const read = () => {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); }
    catch { return null; }
  };
  const write = () => {
    try { localStorage.setItem(KEY, JSON.stringify({ tab: TAB_ID, attempt: attemptId, until: Date.now() + LEASE_MS })); }
    catch { /* 存储不可用时退化为不做互斥 */ }
  };
  const stopTimer = () => { if (timer) clearInterval(timer); timer = null; };

  function fireLost() {
    if (lost) return;
    lost = true;
    stopTimer();
    listeners.forEach((fn) => { try { fn(); } catch { /* 忽略 */ } });
  }

  function claim(id, options) {
    const steal = !!(options && options.steal);
    try {
      if (!id) return { ok: true };
      const current = read();
      const alive = current && current.attempt === id && current.until > Date.now() && current.tab !== TAB_ID;
      if (alive && !steal) return { ok: false, holder: current.tab, until: current.until };
      attemptId = id;
      lost = false;
      write();
      stopTimer();
      timer = setInterval(() => {
        const now = read();
        if (!now || now.tab === TAB_ID) { write(); return; }
        if (now.until <= Date.now()) { write(); return; }
        fireLost();
      }, RENEW_MS);
      return { ok: true };
    } catch { return { ok: true }; }
  }

  function release() {
    try {
      stopTimer();
      const current = read();
      if (current && current.tab === TAB_ID) localStorage.removeItem(KEY);
    } catch { /* 忽略 */ }
    attemptId = '';
  }

  function onLost(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  window.ExamGuard = { claim, release, onLost, isLost: () => lost, tab: TAB_ID };
  window.addEventListener('pagehide', release);
})();
