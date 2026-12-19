/**
 * 数据访问层：HTTP 环境下走 REST API；file:// 或静态预览回退到示例数据。
 * 页面不直接判断环境，统一调用 window.PlatformAPI。
 */
(function () {
  const d = window.APP_DATA || {};
  const core = window.AICore || {};
  /* 会话引导由 js/session-boot.js 在页面最前面完成，这里只做代理。
     必须先取引用：下面的 forceApi 分支会在声明前就调用 mirrorSession。 */
  const S = window.PlatformSession || null;
  /* 默认走本地示例数据，保证静态预览可用；带 ?api=1 时启用真实 REST API。 */
  const forceApi = !!document.querySelector('meta[name="platform-api"]') || new URLSearchParams(location.search).has('api')
    || sessionStorage.getItem('aiPlatformApi') === '1' || localStorage.getItem('aiPlatformApi') === '1';
  if (forceApi) mirrorSession('aiPlatformApi', '1');
  const isRemote = forceApi && (location.protocol === 'http:' || location.protocol === 'https:');
  const BASE = '';
  const LOCAL_KEY = 'ai02-local-db';
  /* 会话引导（移交票 / 镜像 / Cookie 存活判断）统一由 js/session-boot.js 在页面最前面完成，
     这里只做代理，避免 api.js 与 nav.js 各自实现一份导致行为分叉。 */
  function mirrorSession(key, value) {
    if (S) return S.save(key, value);
    try { sessionStorage.setItem(key, value); localStorage.setItem(key, value); } catch { /* 忽略 */ }
  }
  function forgetSession() {
    if (S) return S.clear();
    try {
      ['ai-platform-token', 'ai-platform-user'].forEach((k) => {
        sessionStorage.removeItem(k); localStorage.removeItem(k);
      });
    } catch { /* 忽略 */ }
  }
  function issueHandoff(url) { return S ? S.handoff(url) : url; }

  function localDb() {
    try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}'); }
    catch (e) { return {}; }
  }
  function saveLocalDb(obj) { localStorage.setItem(LOCAL_KEY, JSON.stringify(obj)); }
  function sleep() { return Promise.resolve(); }

  async function requestOnce(path, options) {
    const { examClock, ...opts } = options || {};
    const token = sessionStorage.getItem('ai-platform-token');
    /* 发布环境的网关会改写 Authorization，改用自定义头 + Cookie 双通道传令牌 */
    if (token) opts.headers = { ...(opts.headers || {}), Authorization: 'Bearer ' + token, 'X-Platform-Token': token };
    const res = await fetch(BASE + path, opts);
    const arrived = examClock ? Date.now() : 0;
    /* 服务端在令牌临近过期时随响应续签，这里同步本地凭据，长场次不会中途掉线 */
    const renewed = res.headers.get('X-Refresh-Token');
    if (renewed && renewed.startsWith('v1.')) {
      mirrorSession('ai-platform-token', renewed);
      document.cookie = 'ai_tk=' + encodeURIComponent(renewed) + '; path=/; SameSite=Lax';
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error || `HTTP ${res.status}`);
      Object.assign(err, body, { status: res.status, details: body });
      throw err;
    }
    if (examClock) {
      const stamp = Date.parse(res.headers.get('X-Exam-Server-Time') || '');
      if (Number.isFinite(stamp)) {
        body.serverClockOffset = stamp - arrived;
      }
    }
    return body;
  }

  /* 可重试判定：网关 5xx / 限流，以及没有 status 的网络层失败（断连、被拒绝、超时）。 */
  function retryable(err) {
    if (err && err.status) return [429, 502, 503, 504].includes(err.status);
    return true;
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * 入口阶段（登录、入场、取卷）在开考瞬间会同时建连，
   * 服务端 accept 队列可能瞬时打满并丢弃 SYN，客户端表现为 20 秒后超时。
   * 这里用指数退避 + 随机抖动把重试摊到数秒窗口内；实测 700 并发错峰建连可全部成功。
   * 只用于幂等请求：批量保存走修订号、交卷走唯一键，不在此列。
   */
  async function request(path, options, retry) {
    const cfg = retry === true ? {} : (retry || null);
    const attempts = cfg ? Math.max(1, Number(cfg.attempts) || 3) : 1;
    const base = cfg && Number.isFinite(cfg.base) ? cfg.base : 260;
    const jitter = cfg && Number.isFinite(cfg.jitter) ? cfg.jitter : 600;
    for (let i = 0; ; i += 1) {
      try {
        return await requestOnce(path, options);
      } catch (err) {
        if (i >= attempts - 1 || !retryable(err)) throw err;
        await wait(base * Math.pow(2, i) + Math.random() * jitter);
      }
    }
  }
  const jsonPost = (body) => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });

  function examWrite(body) {
    return { ...jsonPost(body), signal: typeof AbortSignal === 'undefined' ? undefined : AbortSignal.timeout(10000) };
  }

  function localPractice(payload) {
    const open = (d.questions || []).filter(q => q.status === '公开' && q.id !== payload.excludeId);
    const scoped = open.filter(q => (!payload.type || q.type === payload.type)
      && (!payload.moduleId || q.moduleId === payload.moduleId) && (!payload.pointId || q.pointId === payload.pointId));
    return core.practiceSelection(scoped, open.filter(q => q.type === 'case'), payload.type, payload.count ?? 10, d.modules);
  }

  function drawLocalPaper(total) {
    return localPractice({ count: total }).questions.map(q => q.id);
  }

  const currentUserId = () => {
    try {
      const u = JSON.parse(sessionStorage.getItem('ai-platform-user') || 'null');
      return u && u.userId ? u.userId : null;
    } catch (e) { return null; }
  };

  const api = {
    mode: isRemote ? 'remote' : 'local',
    currentUserId,
    currentUser: () => {
      try { return JSON.parse(sessionStorage.getItem('ai-platform-user') || 'null'); }
      catch (e) { return null; }
    },
    useRemote: isRemote,

    async getModules() {
      if (isRemote) return (await request('/api/modules')).modules;
      await sleep();
      return d.modules.map((m) => ({
        ...m, unitCount: d.units.filter((u) => u.moduleId === m.id).length
      }));
    },

    async getUnits(moduleId) {
      await sleep();
      return d.units.filter((u) => !moduleId || u.moduleId === moduleId);
    },

    async getUnit(id) {
      await sleep();
      return d.unitById ? d.unitById(id) : null;
    },

    async getQuestion(id) {
      if (isRemote) {
        const rows = (await request('/api/questions?id=' + encodeURIComponent(id))).questions;
        return rows.find((q) => q.id === id) || null;
      }
      await sleep();
      return d.questionById ? d.questionById(id) : null;
    },

    async getQuestions(params) {
      if (isRemote) {
        const qs = new URLSearchParams();
        if (params.moduleId) qs.set('moduleId', params.moduleId);
        if (params.pointId) qs.set('pointId', params.pointId);
        return (await request('/api/questions?' + qs.toString())).questions;
      }
      await sleep();
      return d.questions.filter((q) =>
        (!params.moduleId || q.moduleId === params.moduleId) &&
        (!params.pointId || q.pointId === params.pointId) && (!params.type || q.type === params.type) && q.id !== params.excludeId && q.status === '公开'
      );
    },

    /* 管理端题库分页：只取当前页，避免一次下载并渲染上万行。 */
    async getQuestionPage(params = {}) {
      const limit = Math.max(1, Math.min(500, Number(params.limit) || 100));
      const offset = Math.max(0, Number(params.offset) || 0);
      if (isRemote) {
        const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
        if (params.moduleId) qs.set('moduleId', params.moduleId);
        if (params.pointId) qs.set('pointId', params.pointId);
        const r = await request('/api/questions?' + qs.toString());
        return { questions: r.questions, total: Number.isFinite(r.total) ? r.total : r.questions.length };
      }
      await sleep();
      const all = d.questions.filter((q) =>
        (!params.moduleId || q.moduleId === params.moduleId) &&
        (!params.pointId || q.pointId === params.pointId) && q.status === '公开'
      );
      return { questions: all.slice(offset, offset + limit), total: all.length };
    },

    async getPracticeAvailability(payload) {
      if (isRemote) return request('/api/practice/availability', jsonPost(payload));
      const plan = localPractice(payload);
      return { available: plan.available, count: plan.questions.length };
    },

    async createPractice(payload) {
      if (isRemote) return request('/api/practice', jsonPost(payload));
      await sleep();
      const count = Number(payload.count) || 10;
      const db = localDb();
      const id = 'LOCAL-' + Date.now().toString(36) + '-mix';
      let ids;
      if (payload.mode === 'wrong') {
        const history = await api.getAnswerHistory(payload.studentId, { filter: 'wrong', limit: Infinity });
        const pool = history.items.map(q => d.questionById(q.id)).filter(Boolean);
        if (!pool.length) throw new Error('暂无错题，完成一组练习后再来巩固');
        ids = core.orderWrongQuestions(pool, d.modules, count).map(q => q.id);
      } else {
        ids = localPractice(payload).questions.map(q => q.id);
      }
      db[id] = {
        studentId: payload.studentId || 'S001', mode: payload.mode || 'practice',
        questionIds: ids, answers: {}, status: '进行中', createdAt: new Date().toISOString()
      };
      saveLocalDb(db);
      const questions = ids.map(qid => core.sessionQuestion(d.questionById(qid), id));
      return { sessionId: id, questionIds: ids, questions, count: ids.length };
    },

    async submitAnswer(sessionId, questionId, answer) {
      if (isRemote) return request(`/api/practice/${sessionId}/answers`, jsonPost({ questionId, answer }));
      await sleep();
      const db = localDb();
      const s = db[sessionId];
      if (!s || s.status !== '进行中' || !s.questionIds.includes(questionId)) throw new Error('练习已结束或题目不存在');
      const selected = core.normalizeAnswer(answer);
      if (Object.hasOwn(s.answers, questionId)) {
        if (JSON.stringify(s.answers[questionId]) !== JSON.stringify(selected)) throw new Error('本题已作答，不能返回修改');
        return { saved: true };
      }
      s.answers[questionId] = selected;
      saveLocalDb(db);
      return { saved: true };
    },

    async finishPractice(sessionId) {
      if (isRemote) return request(`/api/practice/${sessionId}/finish`, jsonPost({}));
      await sleep();
      const db = localDb();
      const s = db[sessionId];
      const questions = s.questionIds.map(id => core.sessionQuestion(d.questionById(id), sessionId)).filter(Boolean);
      const report = core.gradePaper(s.answers, questions);
      s.status = '已结束';
      s.finishedAt = new Date().toISOString();
      saveLocalDb(db);
      localStorage.setItem('ai-platform-last-score', JSON.stringify({
        raw: report.raw, full: report.full, report: report.report,
        moduleStats: report.moduleStats, unanswered: report.unanswered, wrongCount: report.wrong.length
      }));
      return {
        sessionId, raw: report.raw, full: report.full, report: report.report,
        moduleStats: report.moduleStats, unanswered: report.unanswered, wrongCount: report.wrong.length,
        review: core.practiceReview(report, questions)
      };
    },

    async getAnswerHistory(studentId, { filter = 'all', offset = 0, limit = 50 } = {}) {
      if (isRemote) return request('/api/history?' + new URLSearchParams({ studentId: studentId || 'S001', filter, offset, limit }));
      await sleep();
      const items = new Map();
      for (const [sessionId, session] of Object.entries(localDb())) {
        if (session.studentId !== (studentId || 'S001') || !['已结束', '已评分'].includes(session.status)) continue;
        for (const [id, answer] of Object.entries(session.answers || {})) {
          const q = core.sessionQuestion(d.questionById(id), sessionId);
          if (!q) continue;
          items.set(id, {
            ...core.questionReview(q), selected: core.normalizeAnswer(answer),
            state: core.answerState(q, answer),
            source: session.mode === 'wrong' ? '错题专项练习' : '专项练习',
            at: session.finishedAt || session.createdAt || new Date().toISOString(),
            earned: core.answerState(q, answer) === '正确' ? ((d.typeScores || {})[q.type] || 0) : 0,
            full: (d.typeScores || {})[q.type] || 0, attempts: 1
          });
        }
      }
      const list = [...items.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.id.localeCompare(b.id));
      const matching = filter === 'all' ? list : list.filter(q => q.state === (filter === 'wrong' ? '错误' : '正确'));
      return {
        items: matching.slice(offset, offset + limit), matching: matching.length,
        nextOffset: offset + limit < matching.length ? offset + limit : null,
        summary: {
          total: list.length,
          wrong: list.filter((q) => q.state === '错误').length,
          correct: list.filter((q) => q.state === '正确').length
        }
      };
    },

    async getWrong(studentId) {
      if (isRemote) return (await request('/api/wrong?studentId=' + (studentId || 'S001'))).wrong;
      await sleep();
      const mistakes = new Map();
      for (const [sessionId, session] of Object.entries(localDb()).reverse()) {
        if (session.studentId !== (studentId || 'S001') || !['已结束', '已评分'].includes(session.status)) continue;
        for (const [id, answer] of Object.entries(session.answers || {})) {
          const q = core.sessionQuestion(d.questionById(id), sessionId);
          if (q && !mistakes.has(id) && core.answerState(q, answer) === '错误') {
            mistakes.set(id, { ...core.questionReview(q), moduleId: d.questionById(id)?.moduleId, answer });
          }
        }
      }
      return core.orderWrongQuestions([...mistakes.values()], d.modules);
    },

    async getRecommend(studentId) {
      if (isRemote) return (await request('/api/recommend?studentId=' + (studentId || 'S001'))).recommendations;
      await sleep();
      const wrong = await api.getWrong(studentId);
      return core.recommend(wrong, d.questionById, d.pointById);
    },

    async importPreview(rows) {
      if (isRemote) return request('/api/admin/import-preview', jsonPost({ rows }));
      return core.importPreview(rows, { hasPoint: id => !!d.pointById(id), exists: id => !!d.questionById(id) });
    },

    /* 题库 Excel 由服务端解析成统一行对象，CSV/TXT/JSON 仍在浏览器端解析。 */
    async importXlsxRows(base64) {
      if (!isRemote) throw new Error('Excel 预检需要连接服务端，请用 ?api=1 打开页面。');
      return request('/api/admin/import-xlsx-rows', jsonPost({ data: base64 }));
    },

    /* 名单导入后账号显示名可能已更新；页面加载时静默取一次最新姓名 */
    async me() {
      if (api.useRemote) return request('/api/auth/me');
      return api.currentUser();
    },

    /* Cookie 兜底：localStorage 被清但 ai_tk 仍有效时，用服务端身份把登录态补回本标签页。
       用于“新标签页 + 本地镜像已失效”的边角场景，正常路径由启动时镜像回填覆盖。 */
    async restoreSession() {
      if (!api.useRemote) return null;
      try {
        const res = await fetch(BASE + '/api/auth/me', {
          credentials: 'same-origin', cache: 'no-store',
          headers: { Accept: 'application/json' }
        });
        if (!res.ok) return null;
        const me = await res.json().catch(() => null);
        if (!me || !me.userId) return null;
        mirrorSession('ai-platform-user', JSON.stringify({ userId: me.userId, role: me.role, name: me.name }));
        return me;
      } catch { return null; }
    },

    /* 退出登录、改密、被顶号等场景统一清理本页凭据；镜像与 Cookie 只在归属本页时一并清除 */
    clearSession() { forgetSession(); },

    /* 站内链接新开标签页：把本页账号签成一次性移交票带给新标签页 */
    handoffUrl(url) { return issueHandoff(url); },

    async login(userId, password, deviceId, portal, replaceSessions) {
      if (api.useRemote) {
        const r = await request('/api/auth/login', jsonPost({ userId, password, deviceId: deviceId || 'browser', portal, replaceSessions }), { attempts: 3, base: 300, jitter: 700 });
        mirrorSession('ai-platform-token', r.token);
        document.cookie = 'ai_tk=' + encodeURIComponent(r.token) + '; path=/; SameSite=Lax';
        mirrorSession('ai-platform-user', JSON.stringify({ userId: r.userId, role: r.role, name: r.name, mustChangePassword: !!r.mustChangePassword }));
        return r;
      }
      await sleep();
      /* 演示模式无用户表：按账号前缀推断角色，与正式库一致（S=学生、T=教师、admin=超管） */
      const roleOf = (id) => /^T\d+$/i.test(id) ? 'teacher' : /^(admin|A001)$/i.test(id) ? 'admin' : 'student';
      const user = (d.users || []).find((u) => u.id === userId) || { id: userId, name: userId, role: roleOf(userId) };
      if (portal === 'teacher' && !['teacher', 'admin'].includes(user.role)) throw new Error('请使用教师或管理员账号。');
      if (portal === 'student' && user.role !== 'student') throw new Error('请使用学生账号。');
      mirrorSession('ai-platform-user', JSON.stringify({ ...user, userId: user.id || userId }));
      return user;
    },

    async setStudentPassword(userId, newPassword) {
      return request('/api/admin/users/password', jsonPost({ userId, newPassword, mustChange: false }));
    },

    async changeOwnPassword(oldPassword, newPassword) {
      return request('/api/auth/password', jsonPost({ oldPassword, newPassword }));
    },

    /* 上传 xlsx 由服务端解析成“姓名、学号、账号”三列 */
    async parseRosterXlsx(base64) {
      return request('/api/admin/roster-xlsx', jsonPost({ data: base64 }));
    },

    async logout() {
      let revoked = true;
      if (api.useRemote) {
        try { await request('/api/auth/logout', { method: 'POST' }); } catch { revoked = false; }
      }
      /* forgetSession 会清本页凭据，并只在镜像/Cookie 归属本页账号时才清除它们，
         这里不再无条件清 Cookie，否则同一浏览器里另一个账号的标签页会被顺带踢下线 */
      forgetSession();
      return revoked;
    },

    async exportReport(sessionId, reason) {
      if (api.useRemote) return request('/api/admin/reports/export', jsonPost({ sessionId, reason, operator: api.currentUser()?.userId || 'system' }));
      await sleep();
      return { token: 'LOCAL-EXP-' + Date.now().toString(36), expiresInSeconds: 300 };
    },

    async downloadReport(token) {
      if (api.useRemote) return request('/api/admin/reports/download?downloadToken=' + encodeURIComponent(token));
      await sleep();
      return { sessionId: token, exportedAt: new Date().toISOString(), attempts: [], scores: [] };
    },

    /* ---------------- 第 4 周：统一考试组织 ---------------- */
    async importRoster(payload) {
      if (api.useRemote) return request('/api/admin/classes/import', jsonPost(payload));
      await sleep();
      const rows = payload.rows || [];
      const seen = new Set();
      const errors = [];
      rows.forEach((r, i) => {
        /* 三种列组合都接受：姓名+账号、学号+账号、姓名+学号+账号 */
        const sid = String(r['账号'] || r['学号'] || '').trim();
        if (!sid) errors.push({ line: i + 2, col: 'C', message: '账号和学号至少填一个' });
        if (seen.has(sid)) errors.push({ line: i + 2, col: 'A', message: '学号重复' });
        if (sid) seen.add(sid);
      });
      return { ok: errors.length === 0, errors, items: rows.map((r, i) => ({ line: i + 2, ...r })), count: rows.length, committed: !!(payload.commit && errors.length === 0) };
    },

    async previewSessionRoster(payload) {
      if (api.useRemote) return request('/api/admin/sessions/roster-preview', jsonPost(payload));
      if (payload.rosterRows) {
        const r = await api.importRoster({ rows: payload.rosterRows });
        if (!r.ok) throw Object.assign(new Error('请修正名单后重新预检'), { errors: r.errors });
        return { scope: 'file', rosterCount: r.count };
      }
      return { scope: payload.classId ? 'class' : 'all', rosterCount: 3 };
    },

    async createSession(payload) {
      if (api.useRemote) return request('/api/admin/sessions', jsonPost(payload));
      await sleep();
      return { sessionId: 'LOCAL-SES-' + Date.now().toString(36), rosterCount: payload.rosterRows?.length ?? 3, questionCount: 135, status: '草稿' };
    },

    /* 修改草稿场次：名称/学院/名单/时间/出分解析时间，redrawPaper=true 时重新抽题。 */
    async updateSession(sessionId, payload) {
      if (!api.useRemote) throw new Error('本地示例数据不支持修改场次');
      return request('/api/admin/sessions/' + encodeURIComponent(sessionId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    },

    /* 删除场次：服务端要求回填完整场次名，删除前会自动留一份快照。 */
    async deleteSession(sessionId, confirmName) {
      if (!api.useRemote) throw new Error('本地示例数据不支持删除场次');
      return request('/api/admin/sessions/' + encodeURIComponent(sessionId), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmName })
      });
    },

    async getTestDataSummary() {
      if (!api.useRemote) throw new Error('仅线上模式可用');
      return request('/api/admin/test-data');
    },

    async resetTestData(payload) {
      if (!api.useRemote) throw new Error('仅线上模式可用');
      return request('/api/admin/test-data/reset', jsonPost(payload));
    },

    /* 场次列表：教师默认本学院；scope='all' 取全校只读视图（外院场次 readOnly = true）。 */
    async getAdminSessions(scope) {
      if (api.useRemote) {
        const q = scope === 'all' ? '?scope=all' : '';
        return (await request('/api/admin/sessions' + q)).sessions;
      }
      return [];
    },

    /* 学院列表：研究生按学院组考，教师只返回本学院。 */
    async getAdminColleges() {
      if (api.useRemote) return request('/api/admin/colleges');
      return { colleges: [], college: null };
    },

    /* 学院学生名单：建场时直接勾选应考学生。 */
    async getAdminCollegeStudents(college) {
      if (api.useRemote) return request('/api/admin/college-students?college=' + encodeURIComponent(college));
      return { college, students: [] };
    },

    /* 使用情况：教师默认只回本学院学生；scope='all' 回全校（只读）。 */
    async getUsage(scope) {
      if (api.useRemote) return request('/api/admin/usage' + (scope === 'all' ? '?scope=all' : ''));
      return { weekStart: '', items: [] };
    },

    /* ---------------- 超管：账号与安全 ---------------- */
    async accountList({ q = '', role = '' } = {}) {
      if (api.useRemote) return request('/api/admin/accounts?' + new URLSearchParams({ q, role }).toString());
      return { items: [], summary: { total: 0, online: 0, disabled: 0, locked: 0 } };
    },

    /* ---------------- 超管：数据快照 ---------------- */
    async getBackups() {
      if (api.useRemote) return request('/api/admin/backups');
      return { enabled: false, keep: 7, intervalHours: 24, dir: 'backups', lastAt: null, items: [] };
    },

    async createBackup() {
      if (api.useRemote) return request('/api/admin/backups', jsonPost({}));
      throw new Error('静态预览模式没有后端，无法生成快照');
    },

    verifyBackup(name) {
      return request('/api/admin/backups/verify', jsonPost({ name }));
    },

    async downloadBackup(name, part) {
      const token = sessionStorage.getItem('ai-platform-token');
      const params = new URLSearchParams({ name, part });
      /* 令牌可能只存在于 Cookie（新标签页场景），无令牌时不要发 "Bearer null" */
      const response = await fetch(BASE + '/api/admin/backups/download?' + params, {
        headers: token ? { Authorization: 'Bearer ' + token } : {}, cache: 'no-store', credentials: 'same-origin'
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || '下载未完成，请刷新后重试');
      }
      return response.blob();
    },

    async accountAction(action, ids, adminPassword) {
      if (api.useRemote) return request('/api/admin/accounts/action', jsonPost({ action, ids, adminPassword }));
      return { ok: true, action, affected: ids.length };
    },

    /* 单个新建：autoPassword=true 时由服务端生成一次性临时密码 */
    async createAccount(payload) {
      if (api.useRemote) return request('/api/admin/accounts/create', jsonPost(payload));
      return { ok: true, userId: payload.userId, temporary: payload.autoPassword ? '(预览模式)' : null };
    },

    /* 批量新建：{ text } 或 { data: base64 } 由服务端统一解析 */
    async batchCreateAccounts(payload) {
      if (api.useRemote) return request('/api/admin/accounts/batch-create', jsonPost(payload));
      return { ok: true, created: 0, failed: 0, errors: [], temporary: [] };
    },

    /* 软删除：只移除登录能力，历史答卷与成绩保留 */
    async deleteAccounts(ids, adminPassword) {
      if (api.useRemote) return request('/api/admin/accounts/delete', jsonPost({ ids, adminPassword }));
      return { ok: true, affected: ids.length, skipped: 0 };
    },

    /* 导出 CSV：带令牌直接取二进制，避免把明文账号表塞进 JSON */
    async downloadAccounts({ q = '', role = '', state = '' } = {}) {
      if (!api.useRemote) return null;
      const token = sessionStorage.getItem('ai-platform-token');
      const res = await fetch('/api/admin/accounts/export?' + new URLSearchParams({ q, role, state }).toString(), {
        headers: token ? { Authorization: 'Bearer ' + token, 'X-Platform-Token': token } : {}
      });
      if (!res.ok) throw new Error('导出失败（HTTP ' + res.status + '）');
      return res.blob();
    },

    async getOwnAppeals(attemptId) {
      return (await request('/api/appeals?attemptId=' + encodeURIComponent(attemptId))).appeals;
    },

    submitAppeal(attemptId, questionId, reason) {
      return request('/api/appeals', jsonPost({ attemptId, questionId, reason }));
    },

    previewAppeal(id) {
      return request('/api/admin/appeals/' + encodeURIComponent(id) + '/preview', jsonPost({}));
    },

    decideAppeal(id, body) {
      return request('/api/admin/appeals/' + encodeURIComponent(id) + '/decide', jsonPost(body));
    },

    getSessionRegrade(id, questionId = '') {
      return request(`/api/admin/sessions/${encodeURIComponent(id)}/regrade`
        + (questionId ? '?questionId=' + encodeURIComponent(questionId) : ''));
    },

    changeSessionGrade(id, action, body) {
      return request(`/api/admin/sessions/${encodeURIComponent(id)}/regrade/${action}`, jsonPost(body));
    },

    async getAppeals(sessionId) {
      return (await request('/api/admin/appeals?sessionId=' + encodeURIComponent(sessionId))).appeals;
    },

    async reopenSession(id) {
      if (api.useRemote) return request('/api/admin/sessions/' + encodeURIComponent(id) + '/reopen', { method: 'POST' });
      await sleep();
      return { ok: true, sessionId: id, status: '草稿' };
    },

    async publishSession(id) {
      if (api.useRemote) return request(`/api/admin/sessions/${id}/publish`, jsonPost({}));
      await sleep();
      return { ok: true, status: '已发布候场' };
    },

    async getStudentSessions(studentId) {
      if (api.useRemote) return (await request('/api/sessions?studentId=' + (studentId || 'S001'))).sessions;
      await sleep();
      const attempt = localDb()['LOCAL-ATT-' + (studentId || 'S001')];
      const closed = attempt?.status === '已评分' || Date.parse(attempt?.deadlineAt) <= Date.now();
      return [{ id: 'LOCAL-SES-DEMO', name: '班级模考演示场', hasAttempt: !!attempt,
        state: closed ? '已结束' : attempt ? '进行中' : '可开考', status: '已发布候场',
        startAt: attempt?.startedAt || new Date().toISOString(),
        endAt: attempt?.deadlineAt || new Date(Date.now() + 7200000).toISOString() }];
    },

    async enterSession(id, studentId) {
      if (api.useRemote) return request(`/api/sessions/${id}/enter`, jsonPost({ studentId }), { attempts: 3, base: 300, jitter: 700 });
      await sleep();
      const db = localDb();
      const aid = 'LOCAL-ATT-' + (studentId || 'S001');
      const reused = !!db[aid];
      if (!reused) {
        db[aid] = { studentId: studentId || 'S001', questionIds: d.paper.sampleQuestionIds,
          startedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 7200000).toISOString(),
          status: '作答中', answers: {}, revisions: {}, short: true };
        saveLocalDb(db);
      }
      const s = db[aid];
      if (s.status !== '作答中' || Date.parse(s.deadlineAt) <= Date.now()) throw new Error('演示场次已结束');
      return { reused, attemptId: aid, status: s.status, deadlineAt: s.deadlineAt, questionIds: s.questionIds, cursor: s.cursor || 0, serverTime: new Date().toISOString() };
    },

    async serverTime() {
      if (api.useRemote) return request('/api/server-time');
      await sleep();
      return { now: new Date().toISOString() };
    },

    async getLearningProgress(studentId) {
      if (api.useRemote) return request('/api/learning/progress?studentId=' + encodeURIComponent(studentId));
      await sleep();
      const saved = JSON.parse(localStorage.getItem('ai-learning-' + (api.currentUserId() || 'demo')) || '{}');
      return { progress: Object.entries(saved).map(([unit_id, status]) => ({ unit_id, status })) };
    },

    async saveLearningProgress(unitId, status) {
      if (api.useRemote) return request('/api/learning/progress', jsonPost({ unitId, status }));
      await sleep();
      const key = 'ai-learning-' + (api.currentUserId() || 'demo');
      const progress = JSON.parse(localStorage.getItem(key) || '{}');
      progress[unitId] = status;
      localStorage.setItem(key, JSON.stringify(progress));
      return { ok: true, unitId, status };
    },

    async getCurrentMock(studentId, paper = 'random') {
      if (api.useRemote) return request('/api/mock/current?' + new URLSearchParams({studentId, paper}));
      await sleep();
      const record = Object.entries(localDb()).filter(([id, s]) => id.startsWith('LOCAL-MCK-')
        && (s.paper || 'random') === paper && s.studentId === (studentId || 'S001') && s.status === '作答中' && Date.parse(s.deadlineAt) > Date.now())
        .sort((a, b) => b[1].startedAt.localeCompare(a[1].startedAt))[0];
      return { session: record ? { ...record[1], sessionId: record[0] } : null };
    },

    async getExamPaper(sessionId) {
      if (api.useRemote) return request('/api/exam/paper?sessionId=' + encodeURIComponent(sessionId) + '&clock=header',
        { examClock: true }, { attempts: 3, base: 300, jitter: 700 });
      await sleep();
      const s = localDb()[sessionId];
      const ids = (s && s.questionIds) || [];
      const questions = ids.map(id => core.sessionQuestion(d.questionById(id), sessionId)).filter(Boolean);
      return { questions, cases: (d.cases || []).filter((c) => questions.some((q) => q.caseId === c.id)) };
    },

    async saveAttemptAnswer(id, questionId, answer, revision) {
      if (api.useRemote) {
        return request(`/api/attempts/${id}/answers`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ questionId, answer, revision })
        });
      }
      return api.saveMockAnswer(id, questionId, answer, revision);
    },

    /* 批量保存：一次请求提交多题，显著减少往返次数；逐题 revision 语义与单题接口一致 */
    async saveAttemptAnswers(id, items) {
      if (api.useRemote) {
        return request(`/api/attempts/${id}/answers/batch`, examWrite({ items }));
      }
      const results = [];
      for (const item of items) {
        const r = await api.saveMockAnswer(id, item.questionId, item.answer, item.revision);
        results.push({ questionId: item.questionId, ok: true, revision: r.revision, answer: item.answer });
      }
      return { results, savedAt: new Date().toISOString(), saved: results.length, failed: 0 };
    },

    async advanceAttempt(id, questionId, index, items, navigationRevision) {
      if (api.useRemote) {
        return request(`/api/attempts/${id}/advance`, examWrite({ questionId, index, items, navigationRevision }));
      }
      return api.advanceMock(id, questionId, index);
    },

    async submitAttempt(id, submitKey, drafts, automatic) {
      if (api.useRemote) return request(`/api/attempts/${id}/submit`, examWrite({ submitKey, drafts, automatic }));
      return api.submitMock(id, submitKey);
    },

    async getAttempt(id, studentId) {
      if (api.useRemote) return request(`/api/attempts/${id}?studentId=${studentId || 'S001'}`);
      const data = await api.getMock(id);
      return { ...data, cursor: data.session.cursor || 0 };
    },

    async monitorSession(id, scope) {
      if (api.useRemote) return request(`/api/admin/sessions/${id}/monitor` + (scope === 'all' ? '?scope=all' : ''));
      await sleep();
      return { session: { id, name: '示例场次', status: '进行中', rosterCount: 3 }, students: [], anomalies: [] };
    },

    async collectSession(id) {
      if (api.useRemote) return request(`/api/admin/sessions/${id}/collect`, jsonPost({}));
      await sleep();
      return { ok: true, collected: 0 };
    },

    async extendSession(id, studentId, minutes, reason) {
      if (api.useRemote) return request(`/api/admin/sessions/${id}/extend`, jsonPost({ studentId, minutes, reason }));
      await sleep();
      return { ok: true, extraMinutes: minutes };
    },

    /* 独立补考场：沿用原场试卷，只带指定学生，单独计时 */
    async makeupSession(id, studentIds, durationMinutes, reason) {
      if (api.useRemote) return request(`/api/admin/sessions/${id}/makeup`, jsonPost({ studentIds, durationMinutes, reason }));
      await sleep();
      return { sessionId: 'LOCAL-MAKEUP-' + Date.now().toString(36), rosterCount: studentIds.length, status: '草稿' };
    },

    async releaseSession(id, payload) {
      if (api.useRemote) return request(`/api/admin/sessions/${id}/release`, jsonPost(payload));
      await sleep();
      return { ok: true, status: '已发布成绩' };
    },

    async sessionReport(id, scope) {
      if (api.useRemote) return request(`/api/admin/sessions/${id}/report` + (scope === 'all' ? '?scope=all' : ''));
      await sleep();
      return { expected: 3, actual: 2, absent: 1, locked: 2, abnormal: 0, raw: { avg: 0 }, report: { avg: 0 }, items: [] };
    },

    async getMockPaper(sessionId) {
      if (api.useRemote) return request('/api/mock/paper?sessionId=' + encodeURIComponent(sessionId));
      await sleep();
      const s = localDb()[sessionId];
      const ids = (s && s.questionIds) || [];
      const questions = ids.map(id => core.sessionQuestion(d.questionById(id), sessionId)).filter(Boolean);
      return { questions, cases: (d.cases || []).filter((c) => questions.some((q) => q.caseId === c.id)) };
    },

    async startMock(payload) {
      if (api.useRemote) return request('/api/mock/start', jsonPost(payload));
      await sleep();
      /* 每次开始都重新按比例随机抽卷，不复用同一份题目 */
      const ids = payload.paper === 'sample26'
        ? d.sampleQuestions.map((q) => q.id)
        : drawLocalPaper(payload.count || 135);
      const started = Date.now();
      const db = localDb();
      const paper = payload.paper === 'sample26' ? 'sample26' : 'random';
      if (payload.fresh) for (const [key, value] of Object.entries(db)) {
        if (key.startsWith('LOCAL-MCK-') && value.studentId === (payload.studentId || 'S001')
          && (value.paper || 'random') === paper && value.status === '作答中') value.status = '已放弃';
      }
      const id = 'LOCAL-MCK-' + started.toString(36) + (paper === 'sample26' ? '' : '-mix');
      db[id] = { paper,
        studentId: payload.studentId || 'S001', questionIds: ids,
        startedAt: new Date(started).toISOString(),
        deadlineAt: new Date(started + 120 * 60 * 1000).toISOString(),
        status: '作答中', answers: {}, revisions: {}
      };
      saveLocalDb(db);
      return {
        sessionId: id, questionIds: ids, startedAt: db[id].startedAt,
        deadlineAt: db[id].deadlineAt, durationMinutes: 120,
        paper: { id: 'paper-standard-2026-v1', name: '标准模考卷（示例节选）', totalScore: 150, reportCap: 120 }
      };
    },

    async getMock(id) {
      if (api.useRemote) return request('/api/mock/' + encodeURIComponent(id));
      await sleep();
      const s = localDb()[id];
      if (!s) throw new Error('模考会话不存在');
      return { session: s, answers: Object.entries(s.answers).map(([questionId, answer]) => ({ questionId, answer, revision: s.revisions[questionId] || 1 })), report: null };
    },

    async saveMockAnswer(id, questionId, answer, revision) {
      if (api.useRemote) {
        return request(`/api/mock/${id}/answers`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ questionId, answer, revision })
        });
      }
      await sleep();
      const db = localDb();
      const s = db[id];
      if (s.status !== '作答中') throw new Error('答卷已锁定');
      if (Date.now() > new Date(s.deadlineAt).getTime()) throw new Error('已过截止时间');
      const expected = (s.revisions[questionId] || 0) + 1;
      if (revision !== undefined && revision !== expected) {
        const err = new Error('修订号冲突'); err.serverRevision = expected; err.serverAnswer = s.answers[questionId] || []; throw err;
      }
      s.answers[questionId] = core.normalizeAnswer(answer);
      s.revisions[questionId] = expected;
      saveLocalDb(db);
      return { questionId, revision: expected, answer: s.answers[questionId], savedAt: new Date().toISOString(), state: '已保存' };
    },

    async advanceMock(id, questionId, index) {
      if (api.useRemote) return request(`/api/mock/${id}/advance`, jsonPost({ questionId, index }));
      await sleep();
      const db = localDb();
      const s = db[id];
      if (!s) throw new Error('模考会话不存在');
      if (s.status !== '作答中') throw new Error('答卷已锁定，不能继续作答');
      const idx = s.questionIds.indexOf(questionId);
      if (idx < 0) throw new Error('题目不属于该答卷');
      if (Date.now() >= Date.parse(s.deadlineAt)) throw new Error('已过截止时间');
      const next = index ?? Math.min(idx + 1, s.questionIds.length - 1);
      if (!Number.isInteger(next) || next < 0 || next >= s.questionIds.length) throw new Error('无效的目标题号');
      s.cursor = next;
      saveLocalDb(db);
      return { cursor: s.cursor, index: s.cursor, total: s.questionIds.length };
    },

    async submitMock(id, submitKey, drafts = [], automatic = false) {
      if (api.useRemote) return request(`/api/mock/${id}/submit`, examWrite({ submitKey, drafts, automatic }));
      await sleep();
      const db = localDb();
      const s = db[id];
      const confirmed = () => drafts.filter(item => Object.hasOwn(s.answers, item.questionId)
        && JSON.stringify(s.answers[item.questionId]) === JSON.stringify(core.normalizeAnswer(item.answer))).map(item => item.questionId);
      if (s.status === '已评分') return { duplicate: true, sessionId: id, receiptNo: s.receiptNo,
        submittedAt: s.submittedAt, confirmedDrafts: confirmed(), report: s.report };
      const questions = s.questionIds.map(qid => core.sessionQuestion(d.questionById(qid), id)).filter(Boolean);
      const byId = new Map(questions.map(q => [q.id, q]));
      for (const draft of drafts) {
        const q = byId.get(draft.questionId);
        const answer = core.normalizeAnswer(draft.answer);
        if (q && (q.type === 'multiple' || answer.length <= 1) && answer.every(v => q.options.some(o => o.id === v))) s.answers[q.id] = answer;
      }
      const graded = core.gradePaper(s.answers, questions);
      const receiptNo = 'RCP-' + Date.now().toString(36);
      s.status = '已评分'; s.receiptNo = receiptNo;
      s.submittedAt = new Date().toISOString();
      s.report = {
        raw: graded.raw, reportScore: s.short ? null : graded.report, full: graded.full,
        moduleStats: graded.moduleStats, wrongCount: graded.wrong.length, unanswered: graded.unanswered
      };
      saveLocalDb(db);
      localStorage.setItem('ai-platform-last-score', JSON.stringify({
        raw: graded.raw, full: graded.full, report: s.report.reportScore,
        moduleStats: graded.moduleStats, unanswered: graded.unanswered, wrongCount: graded.wrong.length
      }));
      return { duplicate: false, sessionId: id, receiptNo, submittedAt: s.submittedAt, confirmedDrafts: confirmed(), ...s.report };
    },

    async getMyHistory(studentId) {
      if (api.useRemote) return request('/api/results/history?studentId=' + encodeURIComponent(studentId));
      await sleep();
      const id = 'LOCAL-ATT-' + (studentId || 'S001');
      const s = localDb()[id];
      return { mock: await api.getMockHistory(studentId), exams: s ? [{
        id, name: '班级模考演示场', raw_score: s.report?.raw, report_score: s.report?.reportScore,
        statusText: s.status === '已评分' ? '已出分' : '进行中', receipt_no: s.receiptNo
      }] : [] };
    },

    async getMockHistory(studentId) {
      if (api.useRemote) return (await request('/api/mock/history?studentId=' + (studentId || 'S001'))).history;
      await sleep();
      const db = localDb();
      return Object.entries(db)
        .filter(([id, s]) => id.startsWith('LOCAL-MCK-') && s.studentId === (studentId || 'S001'))
        .sort((a, b) => b[1].startedAt.localeCompare(a[1].startedAt))
        .map(([id, s]) => ({
          id, paper_id: s.paper,
          started_at: s.startedAt, status: s.status, receipt_no: s.receiptNo,
          raw_score: s.report ? s.report.raw : null,
          report_score: s.report ? s.report.reportScore : null,
          full_score: s.report ? s.report.full : null
        }));
    },

    async publish(id, reason) {
      if (isRemote) return request('/api/admin/publish', jsonPost({ id, reason, actor: api.currentUser()?.userId || 'system' }));
      await sleep();
      return { ok: true, id, status: '公开' };
    }
  };

  window.PlatformAPI = api;
})();
