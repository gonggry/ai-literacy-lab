(function () {
  const api = window.PlatformAPI;
  const esc = window.AICore.escapeHtml;
  const get = id => document.getElementById(id);
  const picker = get('report-picker');
  const status = get('report-status');
  const download = get('download-btn');
  const source = new URLSearchParams(location.search).get('session');
  let current = null, renderJob = 0, lastReport = null;
  /* 学院范围：教师默认本学院；切到“全校”后只放开读（报表、逐题分析），导出与操作仍限本学院。 */
  let scope = 'college';
  let sessionsById = new Map();
  const scopeBox = get('report-scope');
  const isTeacher = api.currentUser()?.role === 'teacher';
  if (isTeacher) scopeBox.hidden = false;
  const metric = (label, value) => `<div class="metric"><div class="value">${esc(value)}</div><div class="name">${esc(label)}</div></div>`;
  const review = get('review-section');
  const regrade = get('session-regrade');
  if (document.querySelector('meta[name="platform-api"]') && !['admin', 'teacher'].includes(api.currentUser()?.role)) return;
  review.hidden = api.currentUser()?.role !== 'admin';

  async function render() {
    const id = picker.value, job = ++renderJob;
    current = null;
    regrade.hidden = true;
    ++regradeJob;
    get('report-output').hidden = review.hidden = download.disabled = get('download-items').disabled = true;
    if (!id) { status.textContent = '请选择场次。'; return; }
    const url = new URL(location.href);
    url.searchParams.set('session', id);
    history.replaceState(null, '', url);
    /* 外院场次在全校视图里是只读的：监控入口直接隐藏，导出按钮由接口兜底再拒一次。 */
    const readOnly = !!(sessionsById.get(id) || {}).readOnly;
    get('monitor-link').href = 'sessions.html?session=' + encodeURIComponent(id);
    get('monitor-link').hidden = readOnly;
    status.textContent = '正在读取报表…';
    try {
      const r = await api.sessionReport(id, scope);
      if (job !== renderJob) return;
      get('report-counts').innerHTML = [
        ['应考', r.expected], ['已入场', r.actual], ['已交卷', r.locked], ['异常记录', r.abnormal]
      ].map(([label, value]) => metric(label, value)).join('');
      get('report-scores').innerHTML = [
        ['已评分答卷', r.raw.count], ['平均卷面分', r.raw.count ? r.raw.avg.toFixed(1) : '—'],
        ['平均报告分', r.report.count ? r.report.avg.toFixed(1) : '—'], ['卷面最高分', r.raw.count ? r.raw.max : '—']
      ].map(([label, value]) => metric(label, value)).join('');
      get('report-items').innerHTML = r.items.map((q, i) => `<tr>
        <td><div class="diag-stem"><span class="diag-no">第 ${i + 1} 题</span><span class="diag-text">${esc(q.stem)}</span></div></td><td class="num">${q.answered}</td><td class="num">${q.correct}</td>
        <td class="num">${Math.max(0, r.actual - q.answered)}</td><td class="num">${q.answered ? Math.round(1000 * q.correct / q.answered) / 10 + '%' : '—'}</td></tr>`).join('')
        || '<tr><td colspan="5">本场暂无题目。</td></tr>';
      get('report-output').hidden = false;
      status.textContent = readOnly
        ? '外院场次仅可查看报表与逐题分析；导出、重评、收卷等操作请由本学院教师或超级管理员进行。'
        : '';
      current = id;
      lastReport = r;
      download.disabled = readOnly;
      get('download-items').disabled = readOnly;
      if (api.currentUser()?.role === 'admin') {
        review.hidden = false;
        const regradeRead = api.useRemote ? loadRegrade(r, job) : null;
        get('report-appeals').textContent = '正在读取申诉…';
        api.getAppeals(id).then(items => {
          if (job !== renderJob) return;
          get('report-appeals').innerHTML = items.length ? items.map(a => `<div class="notice">
            <strong>${esc(a.question_id)} · ${esc(a.status)}</strong>
            <p>${esc(a.student_name || '—')} · 账号 ${esc(a.student_id)} · ${esc(a.reason || '')}</p>
            ${a.status === '待审核' ? '<button class="btn sm" type="button" data-review="' + esc(a.id) + '">处理复核</button>' : '<p>结果 · ' + esc(a.decision) + '</p>'}</div>`).join('')
            : '<p class="small muted">本场暂无成绩申诉。</p>';
        }).catch(e => { if (job === renderJob) get('report-appeals').textContent = '申诉读取失败：' + e.message; });
        await regradeRead;
      }
    } catch (e) { if (job === renderJob) status.textContent = '报表读取失败：' + e.message; }
  }

  const appealDialog = get('appeal-review-dialog');
  const appealForm = get('appeal-review-form');
  const appealStatus = get('appeal-review-status');
  const appealSubmit = get('appeal-review-submit');
  let reviewId = null;
  get('appeal-review-close').onclick = () => appealDialog.close();
  get('appeal-decision').onchange = () => { get('appeal-correction').hidden = get('appeal-decision').value !== '更正'; };
  get('report-appeals').onclick = async event => {
    const button = event.target.closest('[data-review]');
    if (!button) return;
    const id = reviewId = button.dataset.review;
    appealForm.reset();
    get('appeal-decision').onchange();
    get('review-appeal-question').textContent = '';
    get('review-appeal-options').replaceChildren();
    get('review-appeal-context').textContent = '';
    appealStatus.textContent = '正在读取冻结试卷和作答记录…';
    appealSubmit.disabled = true;
    appealDialog.showModal();
    try {
      const r = await api.previewAppeal(id);
      if (!appealDialog.open || reviewId !== id) return;
      get('review-appeal-question').textContent = r.stem || '';
      get('review-appeal-options').replaceChildren(...r.options.map(opt => {
        const li = document.createElement('li');
        li.textContent = opt.id + ' · ' + opt.text;
        return li;
      }));
      get('review-appeal-context').textContent = '学生作答 ' + (r.currentAnswer.join(' ') || '未答')
        + ' · 冻结答案 ' + ((r.standardAnswer || []).join(' ') || '—') + ' · 复核理由 ' + r.appeal.reason;
      appealStatus.textContent = '';
      appealSubmit.disabled = false;
    } catch (err) { appealStatus.textContent = err.message; }
  };
  appealForm.onsubmit = async event => {
    event.preventDefault();
    const reason = get('appeal-decision-reason').value.trim();
    if (!reason) { appealStatus.textContent = '请填写处理理由。'; return; }
    const decision = get('appeal-decision').value;
    const newAnswer = get('appeal-new-answer').value.toUpperCase().split(/[ ,，、]+/).filter(Boolean);
    appealSubmit.disabled = true;
    try {
      await api.decideAppeal(reviewId, { reason, decision, newAnswer });
      appealDialog.close();
      await render();
    } catch (err) { appealStatus.textContent = '处理未确认：' + err.message; }
    finally { appealSubmit.disabled = false; }
  };

  const regradeForm = get('regrade-form');
  const regradeQuestion = get('regrade-question');
  const regradeStatus = get('regrade-status');
  const regradeSummary = get('regrade-preview-summary');
  const regradePreview = get('regrade-preview-btn');
  const regradeApply = get('regrade-apply-btn');
  const regradePicker = get('regrade-picker');
  const regradeOptions = get('regrade-options');
  let regradeJob = 0, regradePlan = null;

  function resetRegradePreview() {
    regradePlan = null;
    regradeApply.disabled = true;
    regradeSummary.hidden = true;
    regradeSummary.textContent = '';
  }

  async function loadRegrade(report, job) {
    ++regradeJob;
    regrade.hidden = false;
    regradeForm.hidden = true;
    regradeForm.reset();
    resetRegradePreview();
    regradePicker.hidden = true;
    regradePreview.disabled = true;
    get('regrade-log').replaceChildren();
    regradeStatus.textContent = '正在检查本场重评条件…';
    try {
      const data = await api.getSessionRegrade(report.sessionId);
      if (job !== renderJob) return;
      regradeStatus.textContent = data.available ? '' : data.reason;
      regradeForm.hidden = !data.available;
      regradeQuestion.replaceChildren(new Option('请选择题目', ''), ...report.items.map((q, i) =>
        new Option('第 ' + (i + 1) + ' 题 · ' + q.stem.slice(0, 35), q.id)));
      const logs = data.history.map(row => {
        const line = document.createElement('p');
        const index = report.items.findIndex(q => q.id === row.questionId);
        line.textContent = (index >= 0 ? '第 ' + (index + 1) + ' 题' : '题目更正')
          + '　' + row.before.join('、') + ' → ' + row.after.join('、')
          + ' · ' + row.rawChanged + ' 份卷面分变化 · ' + row.operator
          + ' · ' + new Date(row.at).toLocaleString('zh-CN') + '。' + row.explanation;
        return line;
      });
      if (logs.length) {
        const title = document.createElement('h3');
        title.textContent = '本场重评记录';
        get('regrade-log').replaceChildren(title, ...logs);
      }
    } catch (err) { if (job === renderJob) regradeStatus.textContent = '重评条件读取失败：' + err.message; }
  }

  regradeQuestion.onchange = async () => {
    const questionId = regradeQuestion.value;
    const job = ++regradeJob;
    resetRegradePreview();
    regradePicker.hidden = true;
    regradePreview.disabled = true;
    regradeOptions.replaceChildren();
    regradeStatus.textContent = '';
    if (!questionId || !current) return;
    try {
      const { question } = await api.getSessionRegrade(current, questionId);
      if (job !== regradeJob) return;
      if (!question) { regradeStatus.textContent = '本场暂不能重评。'; return; }
      get('regrade-stem').textContent = question.stem;
      get('regrade-before').textContent = '当前标准答案：' + question.answer.join('、');
      regradeOptions.replaceChildren(...question.options.map(option => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = question.type === 'multiple' ? 'checkbox' : 'radio';
        input.name = 'regrade-answer';
        input.value = option.id;
        input.checked = question.answer.includes(option.id);
        label.append(input, option.id + ' · ' + option.text);
        return label;
      }));
      regradePicker.hidden = false;
      regradePreview.disabled = false;
    } catch (err) { if (job === regradeJob) regradeStatus.textContent = '读取题目失败：' + err.message; }
  };
  regradeForm.oninput = resetRegradePreview;
  regradeForm.onsubmit = async event => {
    event.preventDefault();
    if (regradePreview.disabled || !current) return;
    const id = current, job = regradeJob;
    const body = { questionId: regradeQuestion.value, answer: [...new FormData(regradeForm).getAll('regrade-answer')],
      explanation: get('regrade-explanation').value.trim() };
    resetRegradePreview();
    regradePreview.disabled = true;
    regradeForm.inert = true;
    regradeStatus.textContent = '正在预估重评影响…';
    try {
      const r = await api.changeSessionGrade(id, 'preview', body);
      if (job !== regradeJob) return;
      regradePlan = { id, body: { ...body, previewKey: r.previewKey } };
      regradeSummary.textContent = '共重评 ' + r.affected + ' 份答卷，其中 ' + r.rawChanged
        + ' 份卷面分变化，' + r.reportChanged + ' 份报告分变化。';
      regradeSummary.hidden = false;
      regradeApply.disabled = false;
      regradeStatus.textContent = '';
    } catch (err) { if (job === regradeJob) regradeStatus.textContent = err.message; }
    finally {
      regradeForm.inert = false;
      if (job === regradeJob) regradePreview.disabled = false;
    }
  };
  regradeApply.onclick = async () => {
    const plan = regradePlan;
    if (!plan || plan.id !== current) return;
    const ok = await window.PlatformNav.confirmAction({
      title: '确认重评本场所有已交卷答卷？', message: regradeSummary.textContent,
      confirmLabel: '确认重评', danger: true
    });
    if (!ok || plan !== regradePlan || plan.id !== current) return;
    resetRegradePreview();
    regradeForm.inert = true;
    picker.disabled = true;
    try {
      const r = await api.changeSessionGrade(plan.id, 'apply', plan.body);
      await render();
      status.textContent = '已重评 ' + r.affected + ' 份答卷，' + r.reportChanged + ' 份报告分发生变化。';
    } catch (err) { regradeStatus.textContent = err.message; }
    finally { regradeForm.inert = false; picker.disabled = false; }
  };

  const itemButton = get('download-items');
  const dialog = get('export-dialog');
  const fields = get('export-fields');
  const aggregate = get('export-summary');
  const fieldError = get('export-field-error');
  const { chinaDate: datetime, percentage, download: downloadWorkbook } = window.PlatformWorkbook;
  const typeName = { single: '单项选择题', multiple: '多项选择题', judgment: '判断题', case: '案例分析题' };
  const level = rate => rate === null ? '无数据' : rate >= 0.8 ? '掌握良好' : rate >= 0.6 ? '基本掌握' : '需巩固';

  const scoreColumns = [
    ['no', '序号', (_s, i) => i + 1],
    ['exam', '考试场次', (_s, _i, r) => r.name],
    ['start', '开考时间', (_s, _i, r) => datetime(r.startAt)],
    ['class', '班级', s => s.className],
    ['name', '姓名', s => s.name],
    ['studentNo', '学号', s => s.studentNo],
    ['account', '账号', s => s.account],
    ['state', '考试状态', s => s.state],
    ['raw', '卷面分', s => s.raw],
    ['full', '卷面满分', s => s.full],
    ['report', '报告分', s => s.report],
    ['cap', '报告分满分', s => s.reportCap],
    ['submitted', '交卷时间', s => datetime(s.submittedAt)]
  ];
  const itemColumns = [
    ['module', '模块', q => q.moduleName || q.moduleId || '未标注'],
    ['point', '考点', q => q.pointName || q.pointId],
    ['no', '题号', (_q, i) => i + 1],
    ['type', '题型', q => typeName[q.type] || q.type],
    ['stem', '题干', q => q.stem],
    ['full', '题目分值', q => q.full],
    ['answered', '已答人数', q => q.answered],
    ['correct', '答对人数', q => q.correct],
    ['unanswered', '未答人数', (q, _i, r) => Math.max(0, r.actual - q.answered)],
    ['percent', '答对率', q => percentage(q.answered ? q.correct / q.answered : null)],
    ['level', '掌握情况', q => level(q.answered ? q.correct / q.answered : null)]
  ];

  let exportMode = '';
  const preferences = new Map();
  const inputs = () => [...fields.querySelectorAll('input[type=checkbox]')];
  /* 名单可能只有「姓名+账号」或「学号+账号」：整列为空的字段不在导出里出现 */
  const scoreColumnsFor = report => {
    const rows = report?.scores || [];
    const shown = report?.rosterFields || {
      hasName: rows.some(s => String(s.name ?? '').trim()),
      hasStudentNo: rows.some(s => String(s.studentNo ?? '').trim())
    };
    return scoreColumns.filter(([key]) => key === 'name' ? shown.hasName
      : key === 'studentNo' ? shown.hasStudentNo : true);
  };
  const columnsOf = (mode, report = lastReport) => mode === 'scores' ? scoreColumnsFor(report) : itemColumns;
  const titleOf = mode => mode === 'scores' ? '成绩单' : '逐题分析';

  function openExport(mode) {
    if (!current || !lastReport) return;
    exportMode = mode;
    const previous = preferences.get(mode);
    get('export-title').textContent = '导出' + titleOf(mode);
    fields.innerHTML = columnsOf(mode).map(([id, label]) =>
      `<label><input type="checkbox" value="${id}" ${!previous || previous.columns.has(id) ? 'checked' : ''} /> ${esc(label)}</label>`
    ).join('');
    get('export-summary-label').hidden = mode === 'scores';
    aggregate.checked = previous?.summary ?? true;
    fieldError.textContent = '';
    dialog.showModal();
    inputs()[0]?.focus();
  }

  const setColumns = checked => { inputs().forEach(input => { input.checked = checked; }); fieldError.textContent = ''; };
  get('export-select-all').onclick = () => setColumns(true);
  get('export-select-none').onclick = () => setColumns(false);
  get('export-reset').onclick = () => { setColumns(true); aggregate.checked = true; };
  get('export-cancel').onclick = () => dialog.close();
  download.onclick = () => openExport('scores');
  itemButton.onclick = () => openExport('items');

  function moduleSummary(report, selected) {
    const buckets = new Map();
    for (const q of report.items) {
      const label = q.moduleName || q.moduleId || '未标注';
      const bucket = buckets.get(label) || { answered: 0, correct: 0, unanswered: 0, count: 0, full: 0 };
      bucket.answered += q.answered; bucket.correct += q.correct;
      bucket.unanswered += Math.max(0, report.actual - q.answered);
      bucket.full += q.full || 0; bucket.count += 1;
      buckets.set(label, bucket);
    }
    const metrics = [
      ['full', '模块满分', b => b.full],
      ['answered', '已答人次', b => b.answered],
      ['correct', '答对人次', b => b.correct],
      ['unanswered', '未答人次', b => b.unanswered],
      ['percent', '答对率', b => percentage(b.answered ? b.correct / b.answered : null)],
      ['level', '掌握情况', b => level(b.answered ? b.correct / b.answered : null)]
    ].filter(([key]) => selected.has(key));
    return [
      ['模块', '题数', ...metrics.map(([, label]) => label)],
      ...Array.from(buckets, ([module, bucket]) => [module, bucket.count, ...metrics.map(([, , value]) => value(bucket))])
    ];
  }

  get('export-form').onsubmit = async event => {
    event.preventDefault();
    const mode = exportMode;
    const selected = new Set(inputs().filter(input => input.checked).map(input => input.value));
    if (!selected.size) {
      fieldError.textContent = '请至少勾选一列。';
      inputs()[0]?.focus();
      return;
    }
    const includeSummary = mode === 'items' && aggregate.checked;
    preferences.set(mode, { columns: selected, summary: includeSummary });
    const id = current;
    dialog.close();
    const button = mode === 'scores' ? download : itemButton;
    try {
      button.disabled = picker.disabled = true;
      status.textContent = '正在生成下载…';
      let report = lastReport;
      if (mode === 'scores') {
        const { token } = await api.exportReport(id, '成绩单归档');
        report = await api.downloadReport(token);
      }
      const items = mode === 'scores' ? report.scores : report.items;
      const chosen = columnsOf(mode, report).filter(([key]) => selected.has(key));
      const rows = [chosen.map(([, title]) => title),
        ...items.map((item, index) => chosen.map(([, , value]) => value(item, index, report)))];
      const sheets = [{ name: titleOf(mode), rows }];
      if (includeSummary) sheets.push({ name: '模块汇总', rows: moduleSummary(report, selected) });
      const filename = (report.name || picker.selectedOptions[0]?.textContent?.split(' · ')[0]?.trim() || id) + '-' + titleOf(mode) + '.xlsx';
      downloadWorkbook(sheets, filename);
      status.textContent = mode === 'scores' ? '已导出成绩单，共 ' + items.length + ' 人。' : '已导出逐题分析，共 ' + items.length + ' 题。';
    } catch (e) {
      status.textContent = '下载失败：' + e.message + '。可重试。';
    } finally {
      button.disabled = picker.disabled = false;
    }
  };

  async function loadSessions(preferred) {
    const keep = preferred ?? picker.value ?? '';
    picker.disabled = true;
    status.textContent = '正在读取场次…';
    try {
      const items = await api.getAdminSessions(scope);
      sessionsById = new Map(items.map((s) => [s.id, s]));
      picker.replaceChildren(...(items.length ? items.map((s) => new Option(
        window.AICore.sessionOptionLabel(s) + (scope === 'all' && s.college ? ' · ' + s.college : ''), s.id))
        : [new Option(scope === 'all' ? '全校暂无场次' : '本学院暂无场次', '')]));
      if (!items.length) {
        get('report-output').hidden = true;
        status.textContent = '暂无场次。';
        return;
      }
      picker.disabled = false;
      const want = [keep, source].find((id) => id && sessionsById.has(id));
      picker.value = want || items[0].id;
      await render();
    } catch (e) {
      picker.disabled = true;
      status.textContent = '场次读取失败：' + e.message;
    }
  }

  if (isTeacher) {
    scopeBox.addEventListener('click', (event) => {
      const button = event.target.closest('[data-scope]');
      if (!button || button.dataset.scope === scope) return;
      scope = button.dataset.scope;
      scopeBox.querySelectorAll('[data-scope]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.scope === scope));
      });
      loadSessions('');
    });
  }

  (async () => {
    picker.onchange = render;
    if (!api.useRemote) {
      picker.replaceChildren(new Option('无服务端场次', ''));
      picker.disabled = true;
      status.textContent = '连接考试服务后可查看和下载场次报表。';
      return;
    }
    await loadSessions(source || '');
  })();
})();
