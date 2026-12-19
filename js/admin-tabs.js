/* 管理端二级导航：教师只保留三块核心功能，超管额外可见系统管理工具。 */
(function () {
  const teacherTabs = [
    ['index.html', '工作台'],
    ['usage.html', '使用情况'],
    ['sessions.html', '统一模考'],
    ['reports.html', '模考成绩']
  ];
  const adminTabs = [
    ['accounts.html', '账号与安全'],
    ['content.html', '学习内容'],
    ['questions.html', '题库与导题'],
    ['paper.html', '试卷校验'],
    ['backups.html', '数据快照']
  ];
  const adminOnly = new Set(adminTabs.map(([href]) => href));
  const current = (location.pathname.split('/').pop() || 'index.html');
  const box = document.getElementById('admin-tabs');
  if (!box) return;
  const nav = window.PlatformNav;
  let user;
  try { user = JSON.parse(sessionStorage.getItem('ai-platform-user') || 'null'); } catch { /* 过期的本地状态 */ }
  const staff = nav.isStaff(user);
  const isAdmin = !!user && user.role === 'admin';
  const tabs = isAdmin ? [...teacherTabs, ...adminTabs] : teacherTabs;
  box.innerHTML = `<nav class="tabs staff-tabs" aria-label="教师工作台导航">${tabs.map(([href, label]) =>
    `<a class="tab ${href === current ? 'active' : ''}" href="${href}" ${href === current ? 'aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`;
  /* 账号入口统一放在页头右上角，标签栏不再重复一项 */
  if (!staff && (document.querySelector('meta[name="platform-api"]') || sessionStorage.getItem('aiPlatformApi') === '1')) {
    document.querySelectorAll('main > section, main > #report-output').forEach(el => { el.hidden = true; });
    box.hidden = true;
    const notice = document.createElement('section');
    notice.className = 'card';
    const explanation = document.createElement('p');
    explanation.textContent = user ? '请使用教师或管理员账号。' : '请登录教师或管理员账号。';
    const link = document.createElement('a');
    link.className = 'btn primary';
    link.href = nav.loginHref();
    link.textContent = '教师登录';
    notice.append(explanation, link);
    box.after(notice);
  }
  /* 教师账号直接访问系统管理页：不渲染页面内容，给出统一提示 */
  if (user && !isAdmin && adminOnly.has(current)) {
    document.querySelectorAll('main > section, main > #report-output').forEach(el => { el.hidden = true; });
    const head = document.querySelector('main > .page-head');
    if (head) {
      head.querySelector('h1').textContent = '系统管理';
      head.querySelector('p').textContent = '该页面仅超级管理员可用。';
      document.title = '系统管理 · AI Literacy Lab';
    }
    const notice = document.createElement('section');
    notice.className = 'card';
    const title = document.createElement('h2');
    title.textContent = '该功能仅超级管理员可用';
    const text = document.createElement('p');
    text.className = 'muted';
    text.textContent = '教师端只提供使用情况、统一模考、模考成绩三项功能，题库与试卷管理请由超级管理员操作。';
    const back = document.createElement('a');
    back.className = 'btn primary';
    back.href = 'index.html';
    back.textContent = '返回教师工作台';
    notice.append(title, text, back);
    box.after(notice);
  }
})();
