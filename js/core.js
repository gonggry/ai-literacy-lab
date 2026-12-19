/* 评分与通用规则。浏览器挂到 window.AICore，Node 测试通过 require 使用。 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AICore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function toNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  /* 标准卷报告分封顶 120；短卷不折算，返回自身得分。 */
  function reportScore(rawScore, cap = 120) {
    const raw = toNumber(rawScore);
    if (cap === null || cap === undefined) return raw;
    return Math.min(raw, toNumber(cap));
  }

  function moduleRate(earned, full) {
    const f = toNumber(full);
    if (f <= 0) return 0;
    return Math.round((toNumber(earned) / f) * 1000) / 10;
  }

  function normalizeAnswer(answer) {
    if (answer === undefined || answer === null) return [];
    const list = Array.isArray(answer) ? answer : [answer];
    return [...new Set(list.filter((x) => x !== '' && x !== null && x !== undefined))].sort();
  }

  function answerState(question, selected) {
    const given = normalizeAnswer(selected);
    if (given.length === 0) return '未答';
    const expected = normalizeAnswer(question.answer);
    return given.length === expected.length && given.every((v, i) => v === expected[i]) ? '正确' : '错误';
  }

  function questionTypeLabel(type) {
    return { single: '单项选择题', multiple: '多项选择题', judgment: '判断题', case: '案例分析题' }[type] || '题目';
  }

  /* 多选必须与正确选项集合完全相同；选错、少选、多选均得 0 分。 */
  function gradeQuestion(question, selected, typeScores) {
    const scores = typeScores || { single: 1, multiple: 2, judgment: 1, case: 1 };
    const full = toNumber(scores[question.type]);
    const state = answerState(question, selected);
    return {
      id: question.id,
      moduleId: question.moduleId,
      pointId: question.pointId,
      type: question.type,
      full,
      earned: state === '正确' ? full : 0,
      state,
      selected: normalizeAnswer(selected)
    };
  }

  /* 按冻结题目逐题计分，保留未答状态；模块得分率用卷面实得分除以该模块可得满分。
     reportCap 由试卷定义传入（标准卷 120），避免把封顶值硬编码在判分逻辑里。 */
  function gradePaper(answers, questions, typeScores, reportCap = 120) {
    const scores = typeScores || { single: 1, multiple: 2, judgment: 1, case: 1 };
    const details = questions.map((q) => gradeQuestion(q, (answers || {})[q.id], scores));
    const raw = details.reduce((sum, d) => sum + d.earned, 0);
    const full = details.reduce((sum, d) => sum + d.full, 0);
    const moduleStats = {};
    details.forEach((d) => {
      if (!moduleStats[d.moduleId]) moduleStats[d.moduleId] = { earned: 0, full: 0, rate: 0 };
      moduleStats[d.moduleId].earned += d.earned;
      moduleStats[d.moduleId].full += d.full;
    });
    Object.keys(moduleStats).forEach((id) => {
      moduleStats[id].rate = moduleRate(moduleStats[id].earned, moduleStats[id].full);
    });
    return {
      raw,
      full,
      report: reportScore(raw, reportCap),
      moduleStats,
      details,
      unanswered: details.filter((d) => d.state === '未答').length,
      wrong: details.filter((d) => d.state === '错误')
    };
  }

  function practiceReview(report, questions) {
    return report.details.map((detail, index) => {
      const q = questions[index];
      return {
        ...detail, correctAnswer: normalizeAnswer(q.answer), correctWhy: q.correctWhy,
        selectedExplanations: detail.selected
          .filter(id => Object.hasOwn(q.explanations || {}, id) && q.explanations[id])
          .map(id => ({ id, text: q.explanations[id] }))
      };
    });
  }

  function questionReview(q) {
    return {
      id: q.id, pointId: q.pointId, stem: q.stem, type: q.type, caseId: q.caseId,
      options: q.options, correctAnswer: normalizeAnswer(q.answer), correctWhy: q.correctWhy,
      explanations: q.explanations || {}
    };
  }

  function formatClock(totalSeconds) {
    const s = Math.max(0, Math.floor(toNumber(totalSeconds)));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  }

  /* 场次下拉标签：名称 · 班级 · 月/日 时:分 · 状态。
     末尾补四个不换行空格（U+00A0，不会被折叠）：原生 select 弹层宽度按最长选项计算，
     不补白时最长的选项会顶到弹层右边缘；实测弹层右侧固定约 3px、左侧内边距 14px，
     补四个空白（约 12px）后左右两侧留白都在 15px 左右。 */
  function sessionOptionLabel(session) {
    const at = new Date(session.start_at || session.startAt);
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = Number.isNaN(at.getTime()) ? '' : `${at.getMonth() + 1}/${at.getDate()} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
    /* 学院优先（超管可跨院建场）；没有学院时退回班级/全校标记。 */
    const cls = (session.class_id || session.classId) === 'ALL'
      ? '全校'
      : (session.college || session.class_id || session.classId);
    /* 进度优先：服务端按当前时刻算出的「候场/进行中/补时中/已结束」，没有时退回存储态。 */
    const parts = [cls, stamp, session.name, session.progress || session.status].filter(Boolean);
    return parts.join(' · ');
  }

  /* 推荐规则可解释：默认优先近期重复出错的考点，再选未复习的错题。 */
  function recommend(wrongDetails, questionById, pointById) {
    const counter = {};
    wrongDetails.forEach((d) => { counter[d.pointId] = (counter[d.pointId] || 0) + 1; });
    return Object.keys(counter)
      .sort((a, b) => counter[b] - counter[a])
      .slice(0, 3)
      .map((pointId) => {
        const point = pointById ? pointById(pointId) : null;
        return {
          pointId,
          name: point ? point.title : pointId,
          reason: `近两次在「${point ? point.title : pointId}」反复出错，优先安排同考点新情境题。`
        };
      });
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* 题干末尾统一带「（）」，展示层只保留一个句号；中间设问括号不动 */
  function cleanStem(stem) {
    const value = String(stem ?? '').replace(/[。．.]?\s*[（(]\s*[）)]\s*[。．.]?\s*$/u,
      m => /[。．.]/.test(m) ? '。' : '').trim();
    if (/[。！？；：…?!]$/.test(value)) return value;
    return /(?:哪(?:一|个|项|类|种)|是什么|何者)[^。；：！？]{0,24}$/u.test(value)
      && !/(?:如|是|为|有|包括|属于)$/u.test(value) ? value + '？' : value;
  }

  /* 案例材料排版：按公文样式分段——每个场景（①②…）、「请根据…」和原换行各自成段，
     段落由 CSS 统一做首行缩进两字，避免整段文字挤成一团。 */
  function materialHtml(text) {
    const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
    if (!raw) return '';
    const paragraphs = [];
    raw.split(/\n+/).forEach((line) => {
      const parts = line
        .split(/(?=[①②③④⑤⑥⑦⑧⑨⑩])|(?=请根据)/u)
        .map((part) => part.trim())
        .filter(Boolean);
      paragraphs.push(...parts);
    });
    return paragraphs.map((part) => `<p>${escapeHtml(part)}</p>`).join('');
  }

  /* 卷面题序与通知样卷一致：单选 → 多选 → 判断 → 案例分析；
     同一题型内按模块 01→07，案例按整组排列、组内按题序。 */
  function orderQuestions(list, modules) {
    const typeOrder = { single: 0, multiple: 1, judgment: 2, case: 3 };
    const moduleOrder = new Map((modules || []).map((m, i) => [m.id, i]));
    const cmp = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
    const materials = new Map();
    for (const q of list || []) {
      if (q.type !== 'case' || !q.caseId) continue;
      const order = moduleOrder.get(q.moduleId) ?? 99;
      materials.set(q.caseId, Math.min(materials.get(q.caseId) ?? 99, order));
    }
    return [...(list || [])].sort((a, b) => {
      const ta = typeOrder[a.type] ?? 9;
      const tb = typeOrder[b.type] ?? 9;
      if (ta !== tb) return ta - tb;
      /* 只在题型与模块之间排序；同模块内保持抽题时的随机顺序（稳定排序） */
      if (a.type === 'case') {
        return (materials.get(a.caseId) ?? 99) - (materials.get(b.caseId) ?? 99)
          || cmp(a.caseId || '', b.caseId || '') || cmp(a.id, b.id);
      }
      const ma = moduleOrder.get(a.moduleId) ?? 99;
      const mb = moduleOrder.get(b.moduleId) ?? 99;
      return ma - mb;
    });
  }

  /* 错题巩固沿用卷面题序：题型 → 模块 → 题号；案例按整组连续。
     count 截断时宁可少一题也不拆开同一组案例，避免前面一题、后面又来一题。 */
  function orderWrongQuestions(rows, modules, count) {
    const ordered = orderQuestions(rows, modules);
    if (!Number.isInteger(count) || count >= ordered.length) return ordered;
    const picked = [];
    for (let i = 0; i < ordered.length && picked.length < count;) {
      const q = ordered[i];
      if (q.type === 'case' && q.caseId) {
        let end = i + 1;
        while (end < ordered.length && ordered[end].type === 'case' && ordered[end].caseId === q.caseId) end += 1;
        if (picked.length + end - i > count) { i = end; continue; }
        picked.push(...ordered.slice(i, end));
        i = end;
      } else {
        picked.push(q);
        i += 1;
      }
    }
    return picked;
  }

  /* 全部题型练习：按标准卷 135 题的题型比例（40 单选 / 15 多选 / 20 判断 / 60 案例）分配，
     案例按 5 题一组抽取，余数回补单选与判断，保证总数等于用户选择的题量。 */
  function allocatePractice(total) {
    const n = Math.max(1, Math.min(135, Math.floor(toNumber(total) || 10)));
    const groups = Math.max(0, Math.min(12, Math.round((n * 60 / 135) / 5)));
    const caseCount = Math.min(groups * 5, n);
    const rest = n - caseCount;
    let single = Math.round(n * 40 / 135);
    let multiple = Math.round(n * 15 / 135);
    let judgment = Math.round(n * 20 / 135);
    let diff = rest - (single + multiple + judgment);
    while (diff !== 0) {
      if (diff > 0) {
        single += 1; diff -= 1;
        if (diff > 0) { judgment += 1; diff -= 1; }
      } else if (single > 0) { single -= 1; diff += 1; }
      else if (judgment > 0) { judgment -= 1; diff += 1; }
      else if (multiple > 0) { multiple -= 1; diff += 1; }
      else break;
    }
    return { single, multiple, judgment, caseGroups: groups, total: n };
  }

  /* 整卷分值矩阵：按七个模块的总分（20/10/25/40/30/15/10）与题型分值
     （单选 40 / 多选 30 / 判断 20 / 案例 60）求解，供组卷与展示共用。
     输入固定时结果完全确定，因此学习页可以直接展示这份矩阵，不必再维护一份手写配额。
     返回的 single/judgment 单位是题（每题 1 分），multiple 是题数（每题 2 分），
     caseGroups 是案例组数（每组 5 题 5 分），casePts 是案例分值。 */
  function scoreMatrix(moduleQuotas, paper) {
    const quotas = Array.isArray(moduleQuotas) ? moduleQuotas : [];
    const targets = quotas.map((q) => toNumber(q.total));
    const largestRemainder = (weights, amount) => {
      const sum = weights.reduce((a, b) => a + b, 0);
      const raw = weights.map((w) => (sum > 0 ? amount * w / sum : amount / (weights.length || 1)));
      const base = raw.map(Math.floor);
      const left = amount - base.reduce((a, b) => a + b, 0);
      raw.map((v, i) => ({ i, frac: v - Math.floor(v) }))
        .sort((a, b) => b.frac - a.frac)
        .forEach((o, k) => { if (k < left) base[o.i] += 1; });
      return base;
    };
    const caseGroups = largestRemainder(targets.map((t) => t * 0.4 / 5), (paper && paper.caseGroups) || 12);
    const casePts = caseGroups.map((g) => g * 5);
    const rest = targets.map((t, i) => t - casePts[i]);
    const mult = largestRemainder(rest, 30).map((v) => Math.round(v / 2) * 2);
    let diff = 30 - mult.reduce((a, b) => a + b, 0);
    let guard = 0;
    while (diff !== 0 && guard < 200) {
      guard += 1;
      for (let i = 0; i < mult.length && diff !== 0; i += 1) {
        if (diff > 0 && mult[i] + 2 <= rest[i]) { mult[i] += 2; diff -= 2; }
        else if (diff < 0 && mult[i] - 2 >= 0) { mult[i] -= 2; diff += 2; }
      }
    }
    const single = largestRemainder(rest.map((r, i) => r - mult[i]), 40);
    const judgment = rest.map((r, i) => r - mult[i] - single[i]);
    return {
      single, multiple: mult.map((v) => v / 2), judgment, caseGroups, casePts,
      moduleScore: targets.map((t, i) => single[i] + mult[i] + judgment[i] + casePts[i])
    };
  }

  function shuffle(list, random = Math.random) {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  // 新答卷用稳定的呈现顺序与重新编号后的答案，续答时不会重新洗牌。
  // options.all=true 时对单选、多选、案例一并洗牌（考场冻结卷使用），避免固定填某个字母套利；
  // 判断题的「正确/错误」是语义标签，保持原序；引用选项字母的题干会被 dependsOnOrder 跳过。
  function sessionQuestion(q, seed, opts = {}) {
    if (!q) return q;
    /* 官方样卷默认保留原始选项顺序，便于对照；但被抽进随机考场时仍要洗牌，
       否则背过样卷答案的考生可以直接套字母。 */
    if (!opts.all && /^(?:sample26-|r2-std-)/.test(q.id)) return q;
    const shuffleTypes = opts.all ? ['single', 'multiple', 'case'] : ['multiple'];
    if (!shuffleTypes.includes(q.type)) return q;
    if (!opts.all && !String(seed).endsWith('-mix')) return q;
    const dependsOnOrder = /(?:选项\s*[A-E](?![A-Za-z])|(?:^|[^A-Za-z])[A-E]\s*(?:项|选项)|[A-E]\s*[、，,/]\s*[A-E](?![A-Za-z])|(?:以上|上述|前述)(?:选项|各项|都|均|皆))/u;
    const prose = [q.stem, q.correctWhy, ...q.options.map(o => o.text), ...Object.values(q.explanations || {})];
    if (prose.some(value => dependsOnOrder.test(value || ''))) return q;
    let state = 2166136261;
    for (const text of seed + ':' + q.id) state = Math.imul(state ^ text.charCodeAt(0), 16777619);
    const random = () => {
      state = (state + 0x6D2B79F5) | 0;
      let v = Math.imul(state ^ (state >>> 15), 1 | state);
      v ^= v + Math.imul(v ^ (v >>> 7), 61 | v);
      return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
    };
    const relabel = new Map();
    const options = shuffle(q.options, random).map((o, index) => {
      const id = String.fromCharCode(65 + index);
      relabel.set(o.id, id);
      return { ...o, id };
    });
    return { ...q, options, answer: (q.answer || []).map(id => relabel.get(id)).sort(),
      explanations: Object.fromEntries(Object.entries(q.explanations || {}).map(([id, text]) => [relabel.get(id) || id, text])) };
  }

  // 一组只有在五个子题都可用时才可入选。专项案例按材料锚点匹配考点。
  function practiceSelection(scoped, allCaseRows, type, count, modules, take) {
    const eligible = new Set(scoped.map(q => q.id));
    const groupsById = new Map();
    for (const q of allCaseRows) {
      if (!q.caseId) continue;
      if (!groupsById.has(q.caseId)) groupsById.set(q.caseId, []);
      groupsById.get(q.caseId).push(q);
    }
    const groups = [...groupsById.values()].filter(group => group.length === 5 &&
      (type === 'case' ? group.some(q => eligible.has(q.id)) : group.every(q => eligible.has(q.id))));
    const ordinary = scoped.filter(q => q.type !== 'case');
    const useGroups = shuffle(groups);
    const pick = take || ((kind, n) => shuffle(ordinary.filter(q => q.type === kind)).slice(0, n));
    if (type === 'case') return { available: groups.length * 5,
      questions: orderQuestions(useGroups.slice(0, Math.floor(count / 5)).flat(), modules) };
    if (type) return { available: ordinary.length, questions: orderQuestions(pick(type, count), modules) };

    const mix = allocatePractice(count);
    const firstGroups = useGroups.slice(0, mix.caseGroups);
    const picked = [
      ...pick('single', mix.single), ...pick('multiple', mix.multiple),
      ...pick('judgment', mix.judgment), ...firstGroups.flat()
    ];
    const used = new Set(picked.map(q => q.id));
    for (const q of shuffle(ordinary)) {
      if (picked.length >= count) break;
      if (!used.has(q.id)) { picked.push(q); used.add(q.id); }
    }
    for (const group of useGroups.slice(firstGroups.length)) {
      if (picked.length + group.length > count) break;
      picked.push(...group);
    }
    return { available: ordinary.length + groups.length * 5, questions: orderQuestions(picked, modules) };
  }

  function importPreview(rows, { hasPoint, exists = () => false }) {
    const seen = new Set(), errors = [];
    const typeMap = new Map([
      ['单选', '单选'], ['单选题', '单选'], ['单项选择题', '单选'],
      ['多选', '多选'], ['多选题', '多选'], ['多项选择题', '多选'],
      ['判断', '判断'], ['判断题', '判断'],
      ['案例', '案例'], ['案例分析题', '案例']
    ]);
    const items = rows.map((row, i) => {
      const line = i + 2;
      const text = field => String(row?.[field] ?? '').trim();
      const external = text('外部题号'), stem = text('题干'), pointId = text('主考点');
      const type = typeMap.get(text('题型'));
      const rowErrors = [];
      const fail = (col, message) => rowErrors.push({ line, col, message });
      if (!external) fail('A', '外部题号为空');
      else if (seen.has(external) || exists(external)) fail('A', '外部题号 ' + external + ' 已存在或重复');
      if (external) seen.add(external);
      if (!type) fail('B', '题型非法');
      if (!stem) fail('C', '题干为空');
      if (!pointId) fail('G', '主考点为空');
      else if (!hasPoint(pointId)) fail('G', '考点 ' + pointId + ' 不存在');
      if (!text('解析')) fail('K', '解析为空');
      let answer = text('答案').normalize('NFKC').toUpperCase();
      if (type === '判断') answer = ({ '对': 'A', '正确': 'A', '√': 'A', '错': 'B', '错误': 'B', '×': 'B' })[answer] || answer;
      const compact = answer.replace(/[\s,、;]+/gu, '');
      const answers = [...compact];
      const defaultAllowed = type === '判断' ? ['A', 'B'] : ['A', 'B', 'C', 'D', 'E'];
      const present = defaultAllowed.filter(letter => text('选项' + letter));
      const allowed = present.length ? present : defaultAllowed;
      if (!answers.length) fail('E', '答案为空');
      else if (answers.some(letter => !allowed.includes(letter))) fail('E', '答案指向不存在的选项');
      else if (new Set(answers).size !== answers.length) fail('E', '答案选项重复');
      else if (type === '多选' && answers.length < 2) fail('E', '多选至少两个正确项');
      else if (type && type !== '多选' && answers.length !== 1) fail('E', type + '必须只有一个答案');
      if (present.length && present.length < 2) fail('D', '至少填写两个选项');
      errors.push(...rowErrors);
      return { line, external, type: type || text('题型'), stem, pointId,
        status: rowErrors.length ? '阻断' : '通过', problems: rowErrors.map(error => error.message) };
    });
    return { ok: errors.length === 0, items, errors };
  }

  return {
    escapeHtml,
    cleanStem,
    orderQuestions,
    orderWrongQuestions,
    materialHtml,
    allocatePractice,
    practiceSelection,
    sessionQuestion,
    scoreMatrix,
    shuffle,
    importPreview,
    reportScore,
    moduleRate,
    normalizeAnswer,
    answerState,
    gradeQuestion,
    gradePaper,
    questionTypeLabel,
    practiceReview,
    questionReview,
    formatClock,
    sessionOptionLabel,
    recommend
  };
});
