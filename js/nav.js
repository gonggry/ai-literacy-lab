/* 全站导航与窄屏表格。 */
(function () {
  const path = location.pathname.replace(/\\/g, '/');
  const file = path.split('/').pop() || 'index.html';
  const inAdmin = path.includes('/admin/');
  const prefix = inAdmin ? '../' : '';
  const params = new URLSearchParams(location.search);
  const key = inAdmin ? 'admin' : file.replace('.html', '').replace('learn-detail', 'learn');
  const api = window.PlatformAPI;
  const demo = !api?.useRemote && !document.querySelector('meta[name="platform-api"]')
    && sessionStorage.getItem('aiPlatformApi') !== '1' && !params.has('api');
  const relativeHere = (inAdmin ? 'admin/' : '') + file + location.search + location.hash;
  /* 本页唯一标识：用于多标签页之间的时长上报租约，避免同一人开多个标签重复计入使用时长 */
  const TAB_ID = 'tab-' + Math.random().toString(36).slice(2, 10);
  /* 登录态跨标签页：api.js 启动时已把 localStorage 镜像回填进本标签页；
     若仍无身份但 ai_tk Cookie 有效，用 /api/auth/me 找回身份并刷新一次，
     保证新标签页、新弹窗、粘贴网址打开时都直接是已登录状态。 */
  (function restoreSessionOnce() {
    if (!api || !api.useRemote || api.currentUserId()) return;
    /* session-boot 已在页面最前面做过移交票与镜像恢复；这里只剩「镜像被清但 Cookie 仍有效」的兜底。
       Cookie 不存在时不发请求，匿名访问不产生 401 控制台报错。 */
    if (!/(?:^|;\s*)ai_tk=/.test(document.cookie)) return;
    if (sessionStorage.getItem('ai-session-restore') === '1') return;
    sessionStorage.setItem('ai-session-restore', '1');
    api.restoreSession().then((me) => {
      if (me) location.reload();
      else sessionStorage.removeItem('ai-session-restore');
    }).catch(() => { sessionStorage.removeItem('ai-session-restore'); });
  })();
  /* 其它标签页登录/退出不再同步本页：每个标签页各自持有身份，同一浏览器可同时登录不同账号。
     这里只做一件不改变身份的事——把镜像里的账号姓名变更反映到页头（教师改名单后姓名会更新）。 */
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key !== 'ai-platform-user') return;
    if (!api?.currentUserId?.()) return;
    if (typeof updateAccount === 'function') updateAccount();
  });
  /* 站内链接新开标签页：在导航发生前把本页账号签成一次性移交票，
     让新标签页继承「发起页的账号」而不是「最近一次登录的账号」。
     右键菜单/中键新开无法拦截，那种情况由 api.js 的镜像兜底。 */
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.target.closest && event.target.closest('a[href]');
    if (!link) return;
    const opensNewTab = link.target === '_blank' || event.ctrlKey || event.metaKey || event.shiftKey;
    if (!opensNewTab) return;
    /* 签发移交票的入口在 session-boot（每页都有），admin 下没加载 api.js 的页面也能用 */
    const sign = window.PlatformSession?.handoff || (api && api.handoffUrl ? api.handoffUrl : null);
    if (!sign) return;
    let url;
    try { url = new URL(link.getAttribute('href'), location.href); } catch { return; }
    if (url.origin !== location.origin) return;
    if (url.pathname.endsWith('login.html')) return;
    link.setAttribute('href', sign(url.href));
  }, true);
  const isStaff = (user) => ['teacher', 'admin'].includes(user?.role);
  const loginHref = (next = relativeHere, role = next.startsWith('admin/') ? 'teacher' : 'student') =>
    `${prefix}login.html?${new URLSearchParams({ role, next })}`;
  function setFeedback(element, message = '', state = '') {
    if (state) element.dataset.feedbackState = state;
    else delete element.dataset.feedbackState;
    if (element.textContent !== message) element.textContent = message;
  }
  let confirmation;
  function confirmAction({ title, message, confirmLabel = '确认', danger = false }) {
    if (confirmation) return Promise.resolve(false);
    const dialog = document.createElement('dialog');
    dialog.className = 'confirm-dialog';
    dialog.setAttribute('aria-labelledby', 'confirm-title');
    dialog.setAttribute('aria-describedby', 'confirm-message');
    dialog.innerHTML = `<form method="dialog">
      <h2 id="confirm-title"></h2><p id="confirm-message"></p>
      <div class="row dialog-actions">
        <button class="btn" value="cancel" autofocus>取消</button>
        <button class="btn" value="confirm"></button>
      </div>
    </form>`;
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('p').textContent = message;
    const accept = dialog.querySelector('[value="confirm"]');
    accept.textContent = confirmLabel;
    accept.classList.add(danger ? 'danger' : 'primary');
    document.body.append(dialog);
    confirmation = dialog;
    return new Promise(resolve => {
      dialog.addEventListener('close', () => {
        confirmation = null;
        dialog.remove();
        resolve(dialog.returnValue === 'confirm');
      }, { once: true });
      dialog.showModal();
    });
  }
  const dismissConfirmation = () => confirmation?.close('cancel');
  /* 登录后主动改密：直接调 /api/auth/password，不依赖页面是否加载 api.js（教师端页面没有）。
     改密会改变口令指纹，当前令牌立即失效，因此成功后清本地会话并回登录页。 */
  const EYE_ICONS = `<svg class="eye-open" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2 12s3.5-5.5 10-5.5 10 5.5 10 5.5-3.5 5.5-10 5.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.4"/>
    </svg><svg class="eye-closed" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 13c3.1 3.1 5.8 4.5 9 4.5s5.9-1.4 9-4.5M6.5 15.8l-1 2.1m6.5-.4v2.3m5.5-4 1 2.1"/>
    </svg>`;
  /* 睁眼 = 当前为明文，闭眼 = 当前为密文；图标随状态切换 */
  function attachPasswordToggle(control) {
    const input = control.querySelector('input');
    const label = input.closest('.field')?.querySelector('.label')?.textContent || '密码';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'password-toggle';
    toggle.setAttribute('aria-controls', input.id);
    toggle.innerHTML = EYE_ICONS;
    const reveal = (visible) => {
      input.type = visible ? 'text' : 'password';
      toggle.setAttribute('aria-pressed', String(visible));
      toggle.title = visible ? '隐藏密码' : '显示密码';
      toggle.setAttribute('aria-label', (visible ? '隐藏' : '显示') + label);
    };
    toggle.onclick = () => reveal(input.type === 'password');
    reveal(false);
    control.append(toggle);
    return () => reveal(false);
  }
  async function requestPasswordChange(oldPassword, newPassword) {
    const token = sessionStorage.getItem('ai-platform-token');
    const res = await fetch(prefix + 'api/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Platform-Token': token } : {}) },
      body: JSON.stringify({ oldPassword, newPassword })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return body;
  }
  let passwordDialog;
  function openPasswordDialog() {
    if (passwordDialog) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'password-dialog';
    dialog.setAttribute('aria-labelledby', 'password-title');
    dialog.innerHTML = `<form>
      <h2 id="password-title">修改密码</h2>
      <p class="small muted">修改后其它设备上的登录会退出；保存后请用新密码重新登录。</p>
      <div class="field"><label class="label" for="password-old">当前密码</label>
        <div class="password-control"><input id="password-old" type="password" autocomplete="current-password" required /></div></div>
      <div class="field"><label class="label" for="password-new">新密码</label>
        <div class="password-control"><input id="password-new" type="password" autocomplete="new-password" minlength="8" required /></div></div>
      <div class="field"><label class="label" for="password-new2">确认新密码</label>
        <div class="password-control"><input id="password-new2" type="password" autocomplete="new-password" minlength="8" required /></div></div>
      <p class="inline-status" id="password-status" role="status"></p>
      <div class="row dialog-actions">
        <button class="btn" type="button" data-cancel>取消</button>
        <button class="btn primary" type="submit">保存新密码</button>
      </div>
    </form>`;
    document.body.append(dialog);
    passwordDialog = dialog;
    const hideAll = [...dialog.querySelectorAll('.password-control')].map(attachPasswordToggle);
    const form = dialog.querySelector('form');
    const status = dialog.querySelector('#password-status');
    const oldField = dialog.querySelector('#password-old');
    const newField = dialog.querySelector('#password-new');
    const confirmField = dialog.querySelector('#password-new2');
    const submit = dialog.querySelector('[type="submit"]');
    dialog.addEventListener('close', () => {
      hideAll.forEach((hide) => hide());
      passwordDialog = null;
      dialog.remove();
    });
    dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
    form.onsubmit = async (event) => {
      event.preventDefault();
      const oldPassword = oldField.value;
      const next = newField.value;
      if (!oldPassword) { setFeedback(status, '请输入当前密码。', 'error'); oldField.focus(); return; }
      if (next.length < 8) { setFeedback(status, '新密码至少 8 位。', 'error'); newField.focus(); return; }
      if (!/[A-Za-z]/.test(next) || !/[0-9]/.test(next)) {
        setFeedback(status, '新密码需同时包含字母和数字。', 'error'); newField.focus(); return;
      }
      if (next === oldPassword) { setFeedback(status, '新密码不能与当前密码相同。', 'error'); newField.focus(); return; }
      if (next !== confirmField.value) {
        setFeedback(status, '两次输入的新密码不一致。', 'error'); confirmField.focus(); return;
      }
      submit.disabled = true;
      setFeedback(status, '正在保存新密码…', 'busy');
      try {
        await requestPasswordChange(oldPassword, next);
        setFeedback(status, '密码已修改，正在返回登录页…', 'ok');
        /* clearSession 只清本页凭据，并在镜像/Cookie 属于本页账号时才一并清除 */
        if (api?.clearSession) api.clearSession();
        else { sessionStorage.removeItem('ai-platform-token'); sessionStorage.removeItem('ai-platform-user'); }
        setTimeout(() => {
          const target = loginHref(relativeHere, inAdmin ? 'teacher' : 'student');
          location.replace(target + '&passwordChanged=1');
        }, 800);
      } catch (error) {
        setFeedback(status, '修改失败：' + error.message, 'error');
        submit.disabled = false;
      }
    };
    dialog.showModal();
    oldField.focus();
  }
  window.PlatformNav = { loginHref, isStaff, setFeedback, confirmAction, dismissConfirmation };

  /* 第六项「演示说明」是省级统测的官方文件入口，用实心按钮与其余文字导航区分，
     使学生在成绩页附近能一眼看到；其余五项保持原有文字链接样式。 */
  const links = [
    ['index.html', '首页', 'index'], ['learn.html', '学习模块', 'learn'],
    ['practice.html', '自由练习', 'practice'], ['exam.html', '班级考试', 'exam'],
    ['result.html', '我的成绩', 'result'],
    ['sample.html', '演示说明', 'sample', true]
  ];
  const NAV_CTA_ICON = '<svg class="nav-cta-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"'
    + ' fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>'
    + '<path d="M14 2v6h6"/><path d="M8.5 13h7M8.5 17h4.5"/></svg>';
  const header = document.getElementById('site-header');
  /* 退出登录：先通知服务端吊销会话，再清本地状态并回登录页 */
  async function signOut() {
    const token = sessionStorage.getItem('ai-platform-token');
    if (token) {
      try {
        await fetch(prefix + 'api/auth/logout', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'X-Platform-Token': token }
        });
      } catch { /* 网络异常也清本地状态，避免卡在已登录界面 */ }
    }
    /* clearSession 清本页凭据，并在镜像/Cookie 属于本页账号时才一并清除；
       同一浏览器里另一个账号的标签页不会被顺带踢下线 */
    if (api?.clearSession) api.clearSession();
    else {
      sessionStorage.removeItem('ai-platform-token');
      sessionStorage.removeItem('ai-platform-user');
      document.cookie = 'ai_tk=; path=/; max-age=0; SameSite=Lax';
    }
    location.href = prefix + 'login.html';
  }

  const updateAccount = () => {
    if (!header) return;
    let user;
    try { user = JSON.parse(sessionStorage.getItem('ai-platform-user') || 'null'); } catch { /* 过期的本地状态 */ }
    const staff = isStaff(user);
    const student = user && !staff;
    const studentLink = header.querySelector('#header-user');
    const teacherLink = header.querySelector('#header-admin');
    const menu = header.querySelector('#header-menu');
    const accountButton = header.querySelector('#header-account');
    const popover = header.querySelector('#header-popover');
    const onLogin = file === 'login.html';
    const next = params.get('next') || '';
    const teacherLogin = onLogin && (params.get('role') === 'teacher' || (!params.has('role') && next.startsWith('admin/')));
    const studentNext = inAdmin || teacherLogin ? 'index.html' : onLogin ? (next || 'index.html') : relativeHere;
    const teacherNext = inAdmin ? relativeHere : teacherLogin && next ? next : 'admin/index.html';
    const roleName = !user ? '' : user.role === 'admin' ? '超级管理员' : user.role === 'teacher' ? '教师' : '学生';

    /* 已登录：一个「姓名 ▾」菜单承载修改密码与退出；未登录：保留登录入口 */
    if (menu) menu.hidden = !user;
    if (studentLink) {
      studentLink.hidden = !!user || inAdmin;
      studentLink.textContent = '学生登录';
      studentLink.href = loginHref(studentNext, 'student');
    }
    if (user && accountButton) {
      accountButton.querySelector('#header-account-name').textContent = user.name || user.userId;
      const meta = popover.querySelector('#header-popover-meta');
      if (meta) meta.textContent = `${roleName} · ${user.userId}`;
      const nameLine = popover.querySelector('#header-popover-name');
      if (nameLine) nameLine.textContent = user.name || user.userId;
    }
    if (teacherLink) {
      teacherLink.hidden = !!user && !staff;
      if (staff) {
        teacherLink.textContent = inAdmin ? '返回前台' : '教师工作台';
        teacherLink.href = inAdmin ? prefix + 'index.html' : `${prefix}admin/index.html`;
      } else {
        teacherLink.textContent = '教师登录';
        teacherLink.href = loginHref(teacherNext, 'teacher');
      }
    }
    /* 改密入口仅对已登录且在服务端承载的环境显示 */
    const passEntry = header.querySelector('#header-pass');
    const remoteReady = !!(document.querySelector('meta[name="platform-api"]')
      || sessionStorage.getItem('aiPlatformApi') === '1' || /^https?:$/.test(location.protocol));
    if (passEntry) passEntry.hidden = !(user && remoteReady);
    if (onLogin && !teacherLogin && !user) studentLink.setAttribute('aria-current', 'page');
    if (teacherLogin) teacherLink.setAttribute('aria-current', 'page');
  };
  window.PlatformNav.updateAccount = updateAccount;
  if (header) {
    const active = key === 'exam' && params.get('mode') === 'mock' ? 'practice' : key;
    /* 教师端（/admin/）不呈现学生导航与学生登录入口，只保留品牌与教师账号，保持工作台简洁 */
    const studentNav = inAdmin ? '' : `
        <nav class="site-nav" aria-label="学生导航">
          ${links.map(([href, label, tab, cta]) => {
            const cls = [tab === active ? 'active' : '', cta ? 'nav-cta' : ''].filter(Boolean).join(' ');
            return `<a href="${prefix}${href}"${cls ? ` class="${cls}"` : ''}`
              + `${tab === active ? ' aria-current="page"' : ''}>${cta ? NAV_CTA_ICON : ''}${label}</a>`;
          }).join('')}
        </nav>`;
    header.innerHTML = `
      <a class="skip-link" href="#main-content">跳到正文</a>
      <header class="site-header"><div class="header-inner${inAdmin ? ' staff-header' : ''}">
        <a class="brand" href="${prefix}index.html" aria-label="AI Literacy Lab 人工智能素养学习与测试平台首页">
          <img class="brand-emblem" src="${prefix}assets/logo-emblem.svg" alt="" width="66" height="66" />
          <img class="brand-word" src="${prefix}assets/logo-wordmark.svg" alt="AI Literacy Lab" />
        </a>${studentNav}
        <nav class="header-accounts" aria-label="账号">
          <div class="account-menu" id="header-menu" hidden>
            <button class="header-account account-toggle" id="header-account" type="button" aria-haspopup="menu" aria-expanded="false">
              <span id="header-account-name">账号</span>
            </button>
            <div class="account-popover" id="header-popover" role="menu" tabindex="-1" hidden>
              <div class="account-popover-head">
                <strong id="header-popover-name"></strong>
                <span id="header-popover-meta"></span>
              </div>
              <button type="button" role="menuitem" id="header-pass" hidden>修改密码</button>
              <button type="button" role="menuitem" class="account-logout" id="header-logout">退出登录</button>
            </div>
          </div>
          <a class="header-account" id="header-user">学生登录</a>
          <a class="header-account teacher-account" id="header-admin">教师登录</a>
        </nav>
      </div></header>`;
    updateAccount();
    /* 教师导入含姓名的名单后，账号显示名会更新；已登录页面静默刷新一次，避免停留在占位名 */
    if (window.PlatformAPI && window.PlatformAPI.useRemote && sessionStorage.getItem('ai-platform-token')) {
      window.PlatformAPI.me().then((me) => {
        let cached = null;
        try { cached = JSON.parse(sessionStorage.getItem('ai-platform-user') || 'null'); } catch { /* 忽略 */ }
        if (cached && me && me.name && me.name !== cached.name) {
          const next = JSON.stringify({ ...cached, name: me.name });
          sessionStorage.setItem('ai-platform-user', next);
          try { localStorage.setItem('ai-platform-user', next); } catch { /* 忽略 */ }
          updateAccount();
        }
      }).catch((err) => {
        /* 令牌已被吊销（改密、被顶号、过期）：清掉本页凭据并回到未登录骨架。
           Cookie 只在归属本页账号时才清，否则另一个账号的标签页会连带失效。 */
        if (err && err.status === 401) {
          if (window.PlatformAPI.clearSession) window.PlatformAPI.clearSession();
          location.reload();
        }
      });
    }
    /* 账号菜单：点击展开，点空白或按 Esc 收起 */
    const accountButton = header.querySelector('#header-account');
    const popover = header.querySelector('#header-popover');
    const setMenu = (open) => {
      if (!accountButton || !popover) return;
      popover.hidden = !open;
      accountButton.setAttribute('aria-expanded', String(open));
      if (open) popover.focus({ preventScroll: true });
    };
    header.querySelector('#header-pass')?.addEventListener('click', () => {
      setMenu(false);
      openPasswordDialog();
    });
    header.querySelector('#header-logout')?.addEventListener('click', signOut);
    accountButton?.addEventListener('click', (event) => {
      event.stopPropagation();
      setMenu(popover.hidden);
    });
    document.addEventListener('click', (event) => {
      if (!popover || popover.hidden) return;
      if (!header.querySelector('#header-menu')?.contains(event.target)) setMenu(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && popover && !popover.hidden) {
        setMenu(false);
        accountButton.focus();
      }
    });
  }
  const main = document.querySelector('main');
  if (main) {
    main.id = 'main-content';
    main.tabIndex = -1;
    function wrapTables() {
      main.querySelectorAll('table:not(.table-wrap > table)').forEach((table) => {
        const wrapper = document.createElement('div');
        wrapper.className = 'table-wrap';
        wrapper.tabIndex = 0;
        wrapper.setAttribute('role', 'region');
        wrapper.setAttribute('aria-label', table.closest('section')?.querySelector('h2')?.textContent.trim() || '数据表');
        table.before(wrapper);
        wrapper.append(table);
      });
    }
    wrapTables();
    new MutationObserver(wrapTables).observe(main, { characterData: false, childList: true, subtree: true });
  }
  const footer = document.getElementById('site-footer');
  if (footer) {
    footer.innerHTML = `
      <footer class="footer"><div class="footer-inner">
        <div class="footer-top">
          <div>
            <div class="footer-brand"><img src="${prefix}assets/logo-wordmark.svg" alt="AI Literacy Lab" /></div>
            <p class="footer-about">AI Literacy Lab 人工智能素养学习与测试平台，用于本科生课程自主学习、自由练习，以及班级模拟考试。</p>
            <p class="footer-copy">© 2026 AI Literacy Lab${demo ? ' · 演示模式，数据仅供体验' : ''}</p>
          </div>
          <div>
            <h4>学习</h4>
            <ul>
              <li><a href="${prefix}learn.html">学习模块</a></li>
              <li><a href="${prefix}practice.html">自由练习</a></li>
              <li><a href="${prefix}result.html">我的成绩</a></li>
              <li><a href="${prefix}sample.html">演示说明</a></li>
            </ul>
          </div>
          <div>
            <h4>教师</h4>
            <ul>
              <li><a href="${prefix}admin/index.html">教师工作台</a></li>
              <li><a href="${prefix}admin/sessions.html">场次管理</a></li>
              <li><a href="${prefix}admin/reports.html">场次报表</a></li>
            </ul>
          </div>
          <div>
            <h4>平台</h4>
            <ul>
              <li><a href="${prefix}index.html">平台首页</a></li>
              <li><a href="${prefix}login.html">学生登录</a></li>
              <li><a href="${prefix}login.html?role=teacher">教师登录</a></li>
            </ul>
          </div>
        </div>
      </div></footer>`;
  }
  /* 使用时长心跳：页面可见且已登录时，每 45 秒上报一次活跃时长。
     多标签页并发时只由一个标签持有租约上报，否则同一段真实在线时间会被成倍计入。 */
  const remoteMode = !!(document.querySelector('meta[name="platform-api"]') || sessionStorage.getItem('aiPlatformApi') === '1');
  if (remoteMode) {
    setInterval(() => {
      const token = sessionStorage.getItem('ai-platform-token');
      if (!token || document.visibilityState !== 'visible') return;
      try {
        const lease = JSON.parse(localStorage.getItem('ai-usage-lease') || 'null');
        /* 租约 70 秒 > 上报间隔 45 秒，持约标签页异常关闭后最多空转一轮即被接管 */
        if (lease && lease.until > Date.now() && lease.tab !== TAB_ID) return;
        localStorage.setItem('ai-usage-lease', JSON.stringify({ tab: TAB_ID, until: Date.now() + 70000 }));
      } catch { /* storage 不可用时不限制上报 */ }
      fetch(prefix + 'api/usage/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ seconds: 45 })
      }).catch(() => { /* 心跳失败不影响答题 */ });
    }, 45000);
  }
})();
