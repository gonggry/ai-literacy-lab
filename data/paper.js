/* 试卷结构与场次示例数据。数值依据规划第 01、04、06 节。 */
window.APP_DATA = window.APP_DATA || {};

window.APP_DATA.typeScores = { single: 1, multiple: 2, judgment: 1, case: 1 };

/* 只保留通知规定的模块总分（20/10/25/40/30/15/10）。
   各题型的模块配额不在这里手写：组卷与学习页统一由 core.scoreMatrix() 依据总分和
   题型分值求解，避免「说明页一套数、真实组卷另一套数」。 */
window.APP_DATA.moduleQuotas = [
  { moduleId: 'm1', total: 20 },
  { moduleId: 'm2', total: 10 },
  { moduleId: 'm3', total: 25 },
  { moduleId: 'm4', total: 40 },
  { moduleId: 'm5', total: 30 },
  { moduleId: 'm6', total: 15 },
  { moduleId: 'm7', total: 10 }
];

window.APP_DATA.paper = {
  id: 'paper-standard-2026-v1',
  name: '按标准卷比例组卷（全库随机）',
  version: 'v2',
  status: '已发布',
  totalScore: 150,
  reportCap: 120,
  durationMinutes: 120,
  questionCount: 135,
  typeCounts: { single: 40, multiple: 15, judgment: 20, case: 60 },
  caseGroups: 12,
  sampleQuestionIds: (window.APP_DATA.questions || []).map((q) => q.id),
  note: '开考时按标准卷的题型比例从全库随机抽取，抽定后冻结，后续题库改动不影响已开始的答卷。'
};

window.APP_DATA.shortQuiz = {
  id: 'quiz-short-10',
  name: '10 题专项巩固',
  questionCount: 10,
  reportCap: null,
  note: '短卷只显示自身得分与满分，不折算为省测报告分。'
};

window.APP_DATA.session = {
  id: 'session-2026-fall-demo',
  name: '2026 秋季班级模考（示例场）',
  className: '演示班',
  paperId: 'paper-standard-2026-v1',
  startAt: '2026-12-05T14:00:00+08:00',
  endAt: '2026-12-05T16:00:00+08:00',
  rosterCount: 120,
  status: '已发布候场',
  resultVisibleAt: '2026-12-05T18:00:00+08:00',
  analysisVisibleAt: '2026-12-06T09:00:00+08:00',
  note: '统一场按统一截止时间；晚到默认使用全场剩余时间。'
};

window.APP_DATA.standardPaper = {...window.APP_DATA.paper, questionIds:window.APP_DATA.paper.sampleQuestionIds, moduleQuotas:window.APP_DATA.moduleQuotas};
