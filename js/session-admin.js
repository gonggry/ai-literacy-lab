(function () {
  const api = window.PlatformAPI;
  const esc = window.AICore.escapeHtml;
  const get = id => document.getElementById(id);
  const picker = get('session-select');
  const form = get('roster-form');
  const collegeSelect = get('new-college');
  const rosterPickList = get('roster-pick-list');
  const rosterPickCount = get('roster-pick-count');
  const rosterSearch = get('roster-search');
  let pickStudents = [];
  const createButton = get('import-roster');
  const requested = new URLSearchParams(location.search).get('session');
  const localSessions = [];
  let listJob = 0, monitorJob = 0;
  let checked = null, session = null, working = false, rosterWorking = false;
  /* 草稿编辑：editing 非空时，表单提交改为 PATCH 本场，而不是新建。 */
  let editing = null;
  /* 场次列表元数据（学院、class_id），编辑草稿时用来回填学院。 */
  let sessionMeta = new Map();
  let monitorStudents = [];
  const stateButtons = ['publish-btn', 'edit-draft-btn', 'reopen-btn', 'extend-btn', 'makeup-btn', 'collect-btn', 'delete-session-btn'];
  const role = api.currentUser()?.role;
  if (document.querySelector('meta[name="platform-api"]') && !['admin', 'teacher'].includes(role)) return;
  const two = value => String(value).padStart(2, '0');
  /* 出分时间留空 = 交卷即出分；旧数据把建场时刻写成了出分时间（不晚于开考时间），同样按「交卷即出分」展示。 */
  const immediateResult = session => {
    if (!session.resultVisibleAt) return true;
    const resultMs = Date.parse(session.resultVisibleAt);
    const startMs = Date.parse(session.startAt);
    return Number.isFinite(resultMs) && Number.isFinite(startMs) && resultMs <= startMs;
  };
  const resultLabel = session => immediateResult(session)
    ? '交卷即出分'
    : new Date(session.resultVisibleAt).toLocaleString('zh-CN');
  const localDate = date => date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate())
    + 'T' + two(date.getHours()) + ':' + two(date.getMinutes());
  get('start-time').value = localDate(new Date(Date.now() + 5 * 60000));
  get('start-time').required = true;

  /* 学院隔离：教师与超管都从学院名单里勾选应考学生，不再上传 Excel。 */
  function syncPick() {
    const boxes = [...rosterPickList.querySelectorAll('input:checked')];
    rosterPickCount.textContent = `已选 ${boxes.length} / ${pickStudents.length} 人`;
    const n = boxes.length;
    createButton.disabled = n === 0 || rosterWorking;
    const id = collegeId();
    checked = n
      ? { id, source: null, scope: id === 'ALL' ? 'all' : 'file', rosterCount: n, studentIds: boxes.map(b => b.value) }
      : null;
  }

  function filterPick(keyword) {
    const kw = keyword.trim().toLowerCase();
    rosterPickList.querySelectorAll('label').forEach(label => {
      label.hidden = !!kw && !(label.dataset.search || '').includes(kw);
    });
  }

  async function loadCollegeStudents(college) {
    rosterPickList.innerHTML = '<span class="small muted">正在读取本学院学生…</span>';
    try {
      const r = await api.getAdminCollegeStudents(college);
      pickStudents = r.students || [];
      rosterPickList.innerHTML = pickStudents.length
        ? pickStudents.map(s => `<label data-search="${esc((s.name || '') + ' ' + (s.studentNo || s.studentId))}">`
          + `<span><input type="checkbox" value="${esc(s.studentId)}" /> ${esc(s.name || '—')}</span>`
          + `<span class="pick-meta">${esc(college === 'ALL' && s.college ? s.college + ' · ' : '')}${esc(s.studentNo || s.studentId)}</span></label>`).join('')
        : '<span class="small muted">该学院暂无学生。</span>';
      rosterSearch.value = '';
      syncPick();
    } catch (e) {
      rosterPickList.innerHTML = `<span class="small muted">读取学生失败：${esc(e.message)}</span>`;
    }
  }

  rosterPickList.oninput = syncPick;
  rosterSearch.oninput = () => filterPick(rosterSearch.value);
  get('roster-all').onclick = () => {
    rosterPickList.querySelectorAll('label:not([hidden]) input').forEach(b => { b.checked = true; });
    syncPick();
  };
  get('roster-none').onclick = () => {
    rosterPickList.querySelectorAll('input').forEach(b => { b.checked = false; });
    syncPick();
  };

  async function loadColleges() {
    if (!api.useRemote) return;
    try {
      const r = await api.getAdminColleges();
      const list = r.colleges || [];
      if (!list.length) return;
      const options = list.map(c => new Option(`${c.college}（${c.count} 人）`, c.college));
      /* 超管额外可选“全校学生”，用于跨学院或临时统一考试；教师不显示。 */
      if (role === 'admin') {
        const total = list.reduce((sum, c) => sum + Number(c.count || 0), 0);
        options.push(new Option(`全校学生（${total} 人）`, 'ALL'));
      }
      collegeSelect.replaceChildren(...options);
      collegeSelect.value = list[0].college;
      /* 教师学院固定；超管可切换学院。两者都在下方勾选应考学生。 */
      if (role === 'teacher') collegeSelect.disabled = list.length <= 1;
      /* 底注统一由页面 HTML 提供，避免角色不同出现两套文案。 */
      await loadCollegeStudents(list[0].college);
      collegeSelect.onchange = () => { invalidate(); loadCollegeStudents(collegeSelect.value); };
    } catch { /* 读取失败保留默认，服务端仍会拦截跨院建场 */ }
  }
  loadColleges();

  function updateButtons() {
    const st = session?.status;
    const open = ['已发布候场', '进行中'].includes(st);
    const beforeStart = session?.startAt && Date.now() < Date.parse(session.startAt);
    const ended = ['已收卷', '已发布成绩'].includes(st) || open && Date.now() >= Date.parse(session.endAt);
    const available = {
      'publish-btn': st === '草稿',
      'edit-draft-btn': st === '草稿' && !editing,
      'reopen-btn': open && beforeStart,
      'extend-btn': open && get('extend-student').options.length > 0,
      'makeup-btn': api.useRemote && ended && !monitorStudents.some(student => student.status === '作答中'),
      'collect-btn': open,
      /* deletable 由服务端判定：超管全量；教师可删本人草稿（零入场）与已收卷/已出分场次。 */
      'delete-session-btn': api.useRemote && !!session && session.deletable !== false
    };
    stateButtons.forEach(id => { get(id).hidden = !available[id]; get(id).disabled = working; });
    picker.disabled = working || !picker.value;
  }

  function sessionMessage(text) { get('session-action').textContent = text; }
  function remember(id) {
    if (location.protocol === 'file:') return;
    const updated = new URL(location.href);
    if (id) updated.searchParams.set('session', id);
    else updated.searchParams.delete('session');
    history.replaceState(null, '', updated);
  }

  async function list(preferred) {
    const job = ++listJob;
    try {
      const sessions = api.useRemote ? await api.getAdminSessions() : localSessions;
      if (job !== listJob) return;
      sessionMeta = new Map(sessions.map(item => [item.id, item]));
      picker.replaceChildren(...(sessions.length
        ? sessions.map(item => new Option(window.AICore.sessionOptionLabel(item), item.id))
        : [new Option('暂无场次', '')]));
      if (sessions.some(item => item.id === preferred)) picker.value = preferred;
      await refresh();
    } catch (e) {
      if (job === listJob) sessionMessage('场次列表读取失败：' + e.message + '。请刷新重试。');
    }
  }

  async function refresh() {
    const id = picker.value, job = ++monitorJob;
    session = null;
    updateButtons();
    get('session-detail').hidden = get('open-report').hidden = true;
    if (!id) {
      sessionMessage('暂无场次。勾选应考学生后可创建草稿。');
      return;
    }
    remember(id);
    sessionMessage('正在读取场次…');
    try {
      const local = localSessions.find(item => item.id === id);
      const m = api.useRemote ? await api.monitorSession(id) : {
        session: { ...local, startAt: local.start_at, endAt: local.end_at, rosterCount: local.rows.length },
        students: local.rows.map(row => ({ studentId: row['学号'], studentNo: row['学号'], name: row['姓名'], status: '未进入' })),
        anomalies: []
      };
      if (job !== monitorJob || picker.value !== id) return;
      session = m.session;
      monitorStudents = m.students || [];
      get('session-title').textContent = session.name;
      /* 状态只显示「现在考到哪」：进行中就是进行中，候场就是候场。
         存储态放进 title 悬浮提示，不在徽标里加括号，避免「进行中（已发布候场）」这种自相矛盾的读法。 */
      const progress = session.progress || session.status;
      get('session-status').textContent = progress;
      get('session-status').title = `存储状态：${session.status}${session.publishedAt ? '，发布于 ' + new Date(session.publishedAt).toLocaleString('zh-CN') : ''}`;
      get('session-meta').textContent = (session.startAt ? new Date(session.startAt).toLocaleString('zh-CN') : '—')
        + ' 至 ' + (session.endAt ? new Date(session.endAt).toLocaleString('zh-CN') : '—')
        + ' · 出分：' + resultLabel(session)
        + ' · 解析：' + new Date(Math.max(Date.parse(session.endAt), Date.parse(session.analysisVisibleAt) || 0)).toLocaleString('zh-CN');
      get('roster').textContent = session.rosterCount;
      get('actual').textContent = m.students.filter(s => s.status !== '未进入').length;
      get('locked').textContent = m.students.filter(s => s.receiptNo || s.status === '已锁卷').length;
      get('abnormal').textContent = m.anomalies.length;
      get('monitor-body').innerHTML = m.students.map(s => `<tr>
        <td>${esc(s.studentNo || s.studentId)}${s.studentNo && s.studentNo !== s.studentId
          ? `<span class="cell-sub">账号 ${esc(s.studentId)}</span>` : ''}</td><td>${esc(s.name || '—')}</td><td>${esc(s.status)}</td>
        <td class="small">${s.deadlineAt ? new Date(s.deadlineAt).toLocaleString('zh-CN') : '—'}</td>
        <td class="num">${s.extraMinutes || 0} 分钟</td></tr>`).join('')
        || '<tr><td colspan="5">暂无学生状态。</td></tr>';
      const note = get('monitor-list-note');
      if (note) note.textContent = '应考 ' + m.students.length + ' 人 · 已入场 '
        + m.students.filter(s => s.status !== '未进入').length + ' 人';
      const toggle = get('monitor-list-toggle');
      if (toggle) toggle.hidden = m.students.length <= 8;
      get('extend-student').replaceChildren(...m.students.filter(s => s.status === '作答中')
        .map(s => new Option((s.name || s.studentNo || s.studentId) + ' · ' + s.studentId, s.studentId)));
      if (api.useRemote) get('open-report').href = 'reports.html?session=' + encodeURIComponent(id);
      get('session-detail').hidden = false;
      get('open-report').hidden = !api.useRemote;
      sessionMessage('');
    } catch (e) {
      if (job === monitorJob) sessionMessage('场次读取失败：' + e.message);
    } finally { if (job === monitorJob) updateButtons(); }
  }

  get('monitor-list-toggle').onclick = () => {
    const box = get('monitor-list');
    const open = box.classList.toggle('expanded');
    get('monitor-list-toggle').textContent = open ? '收起名单' : '展开全部';
  };

  function invalidate() {
    checked = null;
    createButton.disabled = true;
    get('roster-preview').textContent = '';
  }
  function collegeId() { return collegeSelect.value; }
  const toLocalInput = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const two = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
  };

  async function startEdit() {
    if (!session || session.status !== '草稿') return;
    const meta = sessionMeta.get(session.id) || {};
    editing = session;
    get('session-name').value = session.name || '';
    const college = meta.college || (meta.class_id === 'ALL' ? 'ALL' : '');
    if (college) collegeSelect.value = college;
    await loadCollegeStudents(collegeSelect.value);
    const want = new Set(monitorStudents.map(st => st.studentId));
    rosterPickList.querySelectorAll('input').forEach(box => { box.checked = want.has(box.value); });
    syncPick();
    const startAt = Date.parse(session.startAt);
    const endAt = Date.parse(session.endAt);
    get('start-time').value = toLocalInput(session.startAt);
    get('duration-minutes').value = Math.max(1, Math.min(180, Math.round((endAt - startAt) / 60000) || 120));
    /* 留空或早于开考的出分时间都代表「交卷即出分」，编辑时回填为空，避免把建场时刻带进表单。 */
    get('result-time').value = immediateResult(session) ? '' : toLocalInput(session.resultVisibleAt);
    get('analysis-time').value = session.analysisVisibleAt ? toLocalInput(session.analysisVisibleAt) : '';
    get('redraw-paper-field').hidden = false;
    get('redraw-paper').checked = false;
    get('cancel-edit').hidden = false;
    createButton.textContent = '保存修改';
    updateButtons();
    get('new-session').scrollIntoView({ behavior: 'smooth', block: 'start' });
    get('roster-action').textContent = '正在编辑草稿「' + (session.name || '') + '」：改完点「保存修改」，场次仍是草稿。';
  }

  function cancelEdit(message) {
    if (!editing) return;
    editing = null;
    get('redraw-paper-field').hidden = true;
    get('redraw-paper').checked = false;
    get('cancel-edit').hidden = true;
    createButton.textContent = '创建草稿场次';
    form.reset();
    get('start-time').required = true;
    get('start-time').value = localDate(new Date(Date.now() + 5 * 60000));
    get('duration-minutes').value = 120;
    invalidate();
    loadCollegeStudents(collegeId());
    updateButtons();
    get('roster-action').textContent = message || '';
  }

  get('edit-draft-btn').onclick = startEdit;
  get('cancel-edit').onclick = () => cancelEdit('已取消编辑。');

  form.onsubmit = async event => {
    event.preventDefault();
    if (!checked || rosterWorking) return;
    const stamp = checked;
    const paperId = get('paper-select').value;
    const minutes = Number(get('duration-minutes').value);
    const start = Date.parse(get('start-time').value);
    const end = start + minutes * 60000;
    const resultTime = Date.parse(get('result-time').value);
    const analysisTime = Date.parse(get('analysis-time').value);
    /* 编辑草稿时旧出分/解析时点可能落在新开考时间之前，服务端会自动顺延；
       新建场次仍按严格口径拦住，避免一创建就是错的时间。 */
    const lateResult = Number.isFinite(resultTime) && resultTime < start;
    const lateAnalysis = Number.isFinite(analysisTime) && analysisTime < Math.max(end, resultTime || 0);
    if (!Number.isFinite(start) || end <= Date.now() || (!editing && (lateResult || lateAnalysis))) {
      get('roster-action').textContent = '请检查场次时间：结束要晚于现在，解析不得早于原定结束时间或出分时间。';
      return;
    }
    const { id, scope, rosterCount, studentIds } = stamp;
    if (scope === 'all' && !editing && !await window.PlatformNav.confirmAction({
      title: '创建全校范围的场次？', message: `本场覆盖 ${rosterCount} 名学生，可来自不同学院。创建草稿后，发布时学生才会看到。`,
      confirmLabel: '创建草稿场次'
    })) return;
    if (checked !== stamp || rosterWorking) return;
    rosterWorking = createButton.disabled = true;
    const fields = [...form.querySelectorAll('input, select')];
    fields.forEach(field => { field.disabled = true; });
    const name = get('session-name').value.trim() || '学院统一考试';
    try {
      const payload = { name, college: id === 'ALL' ? '' : id, paperId,
        ...(Array.isArray(studentIds) && studentIds.length ? { studentIds } : {}),
        startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(),
        resultVisibleAt: Number.isFinite(resultTime) ? new Date(resultTime).toISOString() : null,
        analysisVisibleAt: Number.isFinite(analysisTime) ? new Date(analysisTime).toISOString() : null };
      if (editing) {
        payload.redrawPaper = get('redraw-paper').checked;
        get('roster-action').textContent = '正在保存修改…';
        const r = await api.updateSession(editing.id, payload);
        const editedId = editing.id;
        editing = null;
        get('redraw-paper-field').hidden = true;
        get('redraw-paper').checked = false;
        get('cancel-edit').hidden = true;
        createButton.textContent = '创建草稿场次';
        invalidate();
        get('roster-action').textContent = '修改已保存：' + (r.name || name) + ' 覆盖 ' + r.rosterCount + ' 人'
          + (payload.redrawPaper ? '，试卷已重新抽取' : '') + '。仍是草稿，可继续修改或发布。';
        await list(editedId);
        /* 保存后回到页首的场次进度卡，直接就能发布，不用再往回滚。 */
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      get('roster-action').textContent = '正在创建场次…';
      const s = await api.createSession(payload);
      if (!api.useRemote) localSessions.unshift({ id: s.sessionId, name, college: id === 'ALL' ? '全校学生' : id, status: '草稿', rows: [],
        start_at: new Date(start).toISOString(), end_at: new Date(end).toISOString() });
      invalidate();
      get('roster-action').textContent = '已创建草稿，覆盖 ' + s.rosterCount + ' 人。请在场次监控中核对并发布。';
      await list(s.sessionId);
      picker.focus();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (e) {
      get('roster-action').textContent = (editing ? '保存失败：' : '创建失败：') + e.message;
      invalidate();
    } finally {
      fields.forEach(field => { field.disabled = false; });
      rosterWorking = false;
      createButton.disabled = !checked;
    }
  };

  async function action(callback) {
    if (!session || working) return;
    const id = session.id;
    working = true;
    updateButtons();
    try {
      const message = await callback(id);
      await list(id);
      sessionMessage(message);
    } catch (e) { sessionMessage(e.message); }
    finally { working = false; updateButtons(); }
  }

  function localStatus(id, status) {
    if (!api.useRemote) localSessions.find(s => s.id === id).status = status;
  }
  get('publish-btn').onclick = () => action(async id => {
    await api.publishSession(id);
    localStatus(id, '已发布候场');
    return '场次已发布。名单内学生可以看到候场信息。';
  });
  const { confirmAction } = window.PlatformNav;
  get('reopen-btn').onclick = async () => {
    if (await confirmAction({ title: '撤回场次？', message: '撤回后，学生将暂时看不到本场考试。', confirmLabel: '撤回场次', danger: true })) action(async id => {
      await api.reopenSession(id);
      localStatus(id, '草稿');
      return '场次已撤回为草稿。';
    });
  };
  get('collect-btn').onclick = async () => {
    if (await confirmAction({ title: '统一收卷？', message: '仍在答题的学生将无法继续作答。', confirmLabel: '统一收卷', danger: true })) action(async id => {
      const r = await api.collectSession(id);
      localStatus(id, '已收卷');
      return '已统一收卷，本次锁定 ' + r.collected + ' 份答卷。';
    });
  };
  const dialog = get('extend-dialog');
  get('extend-btn').onclick = () => dialog.showModal();
  get('cancel-extend').onclick = () => dialog.close();

  /* 删除场次：必须逐字输入场次名，服务端会再次校验并先做快照。 */
  const deleteDialog = get('delete-dialog');
  const deleteNameInput = get('delete-confirm-name');
  let deleteTarget = null;
  get('delete-session-btn').onclick = () => {
    if (!session) return;
    /* 按钮已按 deletable 隐藏；这里再挡一次，防止刷新间隙或键盘触发。 */
    if (session.deletable === false) { sessionMessage(session.deleteBlockedReason || '当前账号无权删除该场次。'); return; }
    deleteTarget = session;
    const locked = monitorStudents.filter(s => s.receiptNo || s.status === '已锁卷').length;
    get('delete-warning').textContent = `将永久删除「${session.name}」（${session.progress || session.status}，应考 ${session.rosterCount} 人，已交卷 ${locked} 人），`
      + '并清除该场次的答卷、成绩、答案、申诉与异常记录。删除前会自动生成一份数据库快照，删除后不可撤销。';
    deleteNameInput.value = '';
    deleteNameInput.setCustomValidity('');
    deleteDialog.showModal();
    deleteNameInput.focus();
  };
  get('cancel-delete').onclick = () => deleteDialog.close();
  deleteNameInput.oninput = () => deleteNameInput.setCustomValidity('');
  get('delete-form').onsubmit = event => {
    event.preventDefault();
    if (!deleteTarget) return;
    const typed = deleteNameInput.value.trim();
    if (typed !== deleteTarget.name) {
      deleteNameInput.setCustomValidity('名称不一致，请完整输入场次名称');
      deleteNameInput.reportValidity();
      return;
    }
    const target = deleteTarget;
    deleteTarget = null;
    deleteDialog.close();
    action(async () => {
      const r = await api.deleteSession(target.id, typed);
      return `已删除场次「${r.name}」，清理答卷 ${r.removed.attempts} 份、成绩 ${r.removed.reports} 条`
        + (r.snapshot ? `，删除前快照：${r.snapshot}。` : '。');
    });
  };
  get('extend-form').onsubmit = event => {
    event.preventDefault();
    const student = get('extend-student').value;
    const minutes = Number(get('extend-minutes').value);
    const reason = get('extend-reason').value.trim();
    if (!reason) { get('extend-reason').focus(); return; }
    dialog.close();
    action(async id => {
      await api.extendSession(id, student, minutes, reason);
      get('extend-reason').value = '';
      return '已为 ' + student + ' 补时 ' + minutes + ' 分钟。';
    });
  };
  /* 独立补考只纳入勾选学生，发布时按独立试卷和时长开考。 */
  const makeupDialog = get('makeup-dialog');
  const makeupBox = get('makeup-students');
  const makeupCount = get('makeup-count');
  const syncMakeupCount = () => {
    const n = makeupBox.querySelectorAll('input:checked').length;
    makeupCount.textContent = `已选 ${n} 人`;
    get('makeup-submit').disabled = n === 0;
  };
  get('makeup-btn').onclick = () => {
    if (!session || !monitorStudents.length) { sessionMessage('本场没有可补考的学生名单。'); return; }
    makeupBox.innerHTML = monitorStudents.map(s => `<label><input type="checkbox" value="${esc(s.studentId)}" /> `
      + `${esc(s.name || '—')} · ${esc(s.studentNo || s.studentId)} · ${esc(s.studentId)}<span class="small muted">（${esc(s.status)}）</span></label>`).join('');
    makeupBox.oninput = syncMakeupCount;
    get('makeup-minutes').value = Math.max(1, Math.round((Date.parse(session.endAt) - Date.parse(session.startAt)) / 60000) || 60);
    get('makeup-reason').value = '';
    syncMakeupCount();
    makeupDialog.showModal();
  };
  get('cancel-makeup').onclick = () => makeupDialog.close();
  get('makeup-form').onsubmit = async event => {
    event.preventDefault();
    const ids = [...makeupBox.querySelectorAll('input:checked')].map(input => input.value);
    const minutes = Number(get('makeup-minutes').value);
    const reason = get('makeup-reason').value.trim();
    if (!ids.length) { makeupCount.textContent = '请至少勾选 1 名学生。'; return; }
    if (!reason) { get('makeup-reason').focus(); return; }
    makeupDialog.close();
    /* 不复用 action()：它会切回原场次；这里直接选中新建的补考场，方便接着发布。 */
    if (working || !session) return;
    const originalId = session.id;
    working = true;
    updateButtons();
    try {
      const r = await api.makeupSession(originalId, ids, minutes, reason);
      await list(r.sessionId);
      sessionMessage(`已创建独立补考场，${r.rosterCount} 人，时长 ${minutes} 分钟。核对后请发布。`);
    } catch (e) {
      sessionMessage(e.message);
    } finally {
      working = false;
      updateButtons();
    }
  };
  picker.onchange = () => refresh();
  get('refresh-session').onclick = () => list(picker.value);
  list(requested);
})();
