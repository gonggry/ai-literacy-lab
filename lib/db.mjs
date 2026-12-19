/**
 * SQLite 数据层。使用 Node 22 内置 node:sqlite，无第三方依赖。
 * 库结构对应规划第 09 节核心实体：人员权限、课程内容、题库组卷、考试答卷、学习反馈。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 新密码使用独立盐；允许已有的 SHA-256 账号登录后自动升级。
export function hashPassword(value) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(String(value), salt, 32);
  return ['scrypt', salt, key.toString('hex')].join('$');
}

/* 批量重置密码时用异步版本：同步 scrypt 每条约 60ms，120 个账号会把事件循环卡住 7 秒。 */
export function hashPasswordAsync(value) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(String(value), salt, 32, (err, key) => {
      if (err) return reject(err);
      resolve(['scrypt', salt, key.toString('hex')].join('$'));
    });
  });
}
export function verifyPassword(value, hash) {
  if (typeof value !== 'string' || value.length > 512 || typeof hash !== 'string') return false;
  if (/^[a-f0-9]{64}$/.test(hash)) {
    return crypto.timingSafeEqual(crypto.createHash('sha256').update(value).digest(), Buffer.from(hash, 'hex'));
  }
  const match = /^scrypt\$([a-f0-9]{32})\$([a-f0-9]{64})$/.exec(hash);
  return !!match && crypto.timingSafeEqual(crypto.scryptSync(value, match[1], 32), Buffer.from(match[2], 'hex'));
}

/**
 * 异步密码校验：crypto.scrypt 走 libuv 线程池，避免登录高峰阻塞事件循环。
 * 200 人同时登录时，同步版 scrypt 会让所有请求串行等待数十秒。
 */
export function verifyPasswordAsync(value, hash) {
  return new Promise((resolve) => {
    if (typeof value !== 'string' || value.length > 512 || typeof hash !== 'string') return resolve(false);
    if (/^[a-f0-9]{64}$/.test(hash)) {
      const digest = crypto.createHash('sha256').update(value).digest();
      try { return resolve(crypto.timingSafeEqual(digest, Buffer.from(hash, 'hex'))); }
      catch { return resolve(false); }
    }
    const match = /^scrypt\$([a-f0-9]{32})\$([a-f0-9]{64})$/.exec(hash);
    if (!match) return resolve(false);
    crypto.scrypt(value, match[1], 32, (err, key) => {
      if (err) return resolve(false);
      try { resolve(crypto.timingSafeEqual(key, Buffer.from(match[2], 'hex'))); }
      catch { resolve(false); }
    });
  });
}

export function loadAppData() {
  const sandbox = { window: {}, console };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  for (const file of ['catalog.js', 'demo.js', 'paper.js', 'learning.js']) {
    const code = fs.readFileSync(path.join(ROOT, 'data', file), 'utf8');
    vm.runInContext(code, context, { filename: file });
  }
  return sandbox.window.APP_DATA;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  password_hash TEXT,
  must_change INTEGER NOT NULL DEFAULT 0,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  last_login_device TEXT,
  /* 账号删除采用软删除：账号不可登录且不在管理列表出现，姓名与历史答卷仍可追溯 */
  deleted_at TEXT,
  /* 学院归属：教师账号绑定一个学院，用于场次与成绩的学院隔离 */
  college TEXT
);
CREATE TABLE IF NOT EXISTS modules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  score INTEGER NOT NULL,
  pdf_page INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS points (
  id TEXT PRIMARY KEY,
  module_id TEXT NOT NULL,
  title TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS units (
  id TEXT PRIMARY KEY,
  module_id TEXT NOT NULL,
  point_id TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  goal TEXT,
  explanation TEXT,
  case_text TEXT,
  misconception TEXT,
  question_id TEXT
);
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  module_id TEXT NOT NULL,
  point_id TEXT NOT NULL,
  type TEXT NOT NULL,
  family TEXT,
  difficulty TEXT,
  stem TEXT NOT NULL,
  options_json TEXT NOT NULL,
  answer_json TEXT NOT NULL,
  explanations_json TEXT NOT NULL,
  correct_why TEXT,
  source TEXT,
  status TEXT NOT NULL,
  case_id TEXT,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS practice_sessions (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  module_id TEXT,
  point_id TEXT,
  question_ids TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS practice_answers (
  session_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  answer_json TEXT NOT NULL,
  state TEXT NOT NULL,
  earned INTEGER NOT NULL,
  full INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, question_id)
);
CREATE TABLE IF NOT EXISTS wrong_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  point_id TEXT NOT NULL,
  answer_json TEXT NOT NULL,
  question_snapshot TEXT,
  created_at TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS review_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS import_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload_json TEXT NOT NULL,
  preview_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mock_sessions (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  question_ids TEXT NOT NULL,
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  status TEXT NOT NULL,
  submit_key TEXT UNIQUE,
  receipt_no TEXT UNIQUE,
  locked_at TEXT,
  cursor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS mock_answers (
  session_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  answer_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, question_id)
);
CREATE TABLE IF NOT EXISTS mock_reports (
  session_id TEXT PRIMARY KEY,
  raw_score INTEGER NOT NULL,
  report_score INTEGER NOT NULL,
  full_score INTEGER NOT NULL,
  module_stats TEXT NOT NULL,
  wrong_count INTEGER NOT NULL,
  unanswered INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS classes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  /* 班级所属学院：教师只能为本人学院的班级开考 */
  college TEXT
);
CREATE TABLE IF NOT EXISTS class_members (
  class_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (class_id, student_id)
);
CREATE TABLE IF NOT EXISTS exam_sessions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  class_id TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  status TEXT NOT NULL,
  result_visible_at TEXT,
  analysis_visible_at TEXT,
  roster_snapshot TEXT NOT NULL,
  paper_snapshot TEXT NOT NULL,
  created_at TEXT NOT NULL,
  published_at TEXT,
  created_by TEXT,
  /* 场次归属学院：研究生按学院组考，不再要求班级 */
  college TEXT
);
CREATE TABLE IF NOT EXISTS exam_attempts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  status TEXT NOT NULL,
  entered_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  submit_key TEXT UNIQUE,
  receipt_no TEXT UNIQUE,
  locked_at TEXT,
  extra_minutes INTEGER NOT NULL DEFAULT 0,
  anomaly_id TEXT,
  cursor INTEGER NOT NULL DEFAULT 0,
  UNIQUE (session_id, student_id)
);
CREATE TABLE IF NOT EXISTS exam_answers (
  attempt_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  answer_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, question_id)
);
CREATE TABLE IF NOT EXISTS exam_anomalies (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  student_id TEXT,
  type TEXT NOT NULL,
  reason TEXT NOT NULL,
  operator TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS learning_progress (
  student_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (student_id, unit_id)
);
CREATE TABLE IF NOT EXISTS export_tokens (
  token TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS appeals (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  reviewer TEXT,
  decision TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
/* 无状态令牌的吊销名单：只存哈希，避免明文令牌落库 */
CREATE TABLE IF NOT EXISTS token_revocations (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT,
  revoked_at TEXT NOT NULL
);
/* 平台使用时长：前端每 45 秒心跳一次，按「用户 × 日期」累加 */
CREATE TABLE IF NOT EXISTS user_usage (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  seconds INTEGER NOT NULL DEFAULT 0,
  last_seen TEXT NOT NULL,
  PRIMARY KEY (user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_usage_day ON user_usage(day);
CREATE TABLE IF NOT EXISTS regrade_logs (
  id TEXT PRIMARY KEY,
  appeal_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  before_answer TEXT NOT NULL,
  after_answer TEXT NOT NULL,
  before_score INTEGER NOT NULL,
  after_score INTEGER NOT NULL,
  reason TEXT NOT NULL,
  operator TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_regrade_logs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  before_answer TEXT NOT NULL,
  after_answer TEXT NOT NULL,
  before_explanation TEXT,
  explanation TEXT NOT NULL,
  operator TEXT NOT NULL,
  affected INTEGER NOT NULL,
  raw_changed INTEGER NOT NULL,
  report_changed INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_regrades ON session_regrade_logs (session_id, created_at);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  device_id TEXT,
  device_label TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS exam_reports (
  attempt_id TEXT PRIMARY KEY,
  raw_score INTEGER NOT NULL,
  report_score INTEGER NOT NULL,
  full_score INTEGER NOT NULL,
  module_stats TEXT NOT NULL,
  wrong_count INTEGER NOT NULL,
  unanswered INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_questions_point ON questions(point_id);
CREATE INDEX IF NOT EXISTS idx_wrong_student ON wrong_records(student_id);
CREATE INDEX IF NOT EXISTS idx_answers_session ON practice_answers(session_id);
/* 组卷按「状态 + 题型 + 模块/考点」过滤后随机排序；没有索引时每模块都要全表扫一遍。 */
CREATE INDEX IF NOT EXISTS idx_questions_draw_point ON questions(status, type, point_id);
CREATE INDEX IF NOT EXISTS idx_questions_draw_module ON questions(status, type, module_id);
CREATE INDEX IF NOT EXISTS idx_mock_student ON mock_sessions(student_id, started_at);
CREATE INDEX IF NOT EXISTS idx_mock_answers ON mock_answers(session_id);
CREATE INDEX IF NOT EXISTS idx_exam_session ON exam_attempts(session_id, status);
CREATE INDEX IF NOT EXISTS idx_exam_student ON exam_attempts(student_id);
CREATE INDEX IF NOT EXISTS idx_exam_due ON exam_attempts(status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_exam_answers ON exam_answers(attempt_id);
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function migrate(db) {
  const addColumn = (table, name, def) => {
    const cols = new Set(db.prepare(`pragma table_info(${table})`).all().map((r) => r.name));
    if (!cols.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  };
  [
    ['password_hash', "TEXT"],
    ['must_change', "INTEGER NOT NULL DEFAULT 0"],
    ['failed_attempts', "INTEGER NOT NULL DEFAULT 0"],
    ['locked_until', "TEXT"],
    /* 超管账号管理：停用标记与最近登录信息 */
    ['disabled', "INTEGER NOT NULL DEFAULT 0"],
    ['last_login_at', "TEXT"],
    ['last_login_device', "TEXT"],
    ['deleted_at', "TEXT"]
  ].forEach(([name, def]) => addColumn('users', name, def));

  /* 答题只能前进：cursor 记录已到达的题序，序号小于它的题永久锁定 */
  ['exam_attempts', 'mock_sessions', 'practice_sessions']
    .forEach((table) => addColumn(table, 'cursor', 'INTEGER NOT NULL DEFAULT 0'));
  addColumn('exam_attempts', 'navigation_revision', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('users', 'auth_generation', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('auth_sessions', 'device_label', 'TEXT');
  addColumn('wrong_records', 'question_snapshot', 'TEXT');
  /* 名单可另带学号：账号用于登录，学号用于成绩导出 */
  addColumn('class_members', 'student_no', 'TEXT');
  /* 场次创建人：普通教师只能删除本人创建且未开考的草稿场次 */
  addColumn('exam_sessions', 'created_by', 'TEXT');
  /* 学院隔离：教师账号与班级各自记录所属学院 */
  addColumn('users', 'college', 'TEXT');
  addColumn('classes', 'college', 'TEXT');
  /* 场次直接归属学院：研究生没有班级概念，建场只按学院组考 */
  addColumn('exam_sessions', 'college', 'TEXT');
}

export function createDatabase(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  try {
    if (dbPath !== ':memory:') {
      db.exec('pragma busy_timeout = 15000');
      const integrity = db.prepare('pragma quick_check(1)').get();
      if (integrity.quick_check !== 'ok') throw new Error('数据库完整性检查失败：' + integrity.quick_check);
      db.exec('pragma journal_mode = WAL');
      db.exec('pragma synchronous = FULL');
    }
    const data = loadAppData();
    db.exec('BEGIN IMMEDIATE');
    db.exec(SCHEMA);
    migrate(db);
    seed(db, data);
    db.exec('COMMIT');
    /* 线上库不会随发布包替换，题目解析必须单独同步；按内容哈希判断，只在改版后执行一次。 */
    if (dbPath !== ':memory:') {
      const synced = syncQuestionContent(db, data);
      if (synced.updated) {
        console.log('[db] 已同步 ' + synced.updated + ' 道题的解析（内容版本 ' + synced.fingerprint.slice(0, 12) + '）');
      }
    }
    return db;
  } catch (err) {
    // 保留原库与 WAL 供离线恢复，损坏或不可写时必须停止启动。
    db.close();
    throw err;
  }
}

/* 题库文件里每题的最新解析，按 id 去重后取并集（样卷、正式题库、保留题）。 */
function questionAnalyses(data) {
  const map = new Map();
  for (const list of [data.questions, data.bankQuestions, data.standardQuestions]) {
    for (const q of list || []) {
      if (!q || !q.id) continue;
      map.set(q.id, {
        why: q.correctWhy || '',
        explanations: JSON.stringify(q.explanations || {})
      });
    }
  }
  return map;
}

/**
 * 把 data/*.js 里的解析写回 quiz 库。只更新解析字段，不动账号、场次、答卷与题目归属；
 * 内容未变化时直接跳过，避免每次启动都写一万行。
 */
export function syncQuestionContent(db, data = loadAppData()) {
  const map = questionAnalyses(data);
  const fingerprint = crypto.createHash('sha256');
  for (const id of [...map.keys()].sort()) {
    const item = map.get(id);
    fingerprint.update(id).update('\u0000').update(item.why).update('\u0000').update(item.explanations);
  }
  const version = fingerprint.digest('hex');
  const known = db.prepare("select value from app_meta where key = 'question_analyses'").get();
  if (known?.value === version) return { updated: 0, fingerprint: version, skipped: true };

  const rows = db.prepare('select id, correct_why, explanations_json from questions').all();
  const update = db.prepare('update questions set correct_why = ?, explanations_json = ?, version = version + 1 where id = ?');
  let updated = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const next = map.get(row.id);
      if (!next) continue;
      if ((row.correct_why || '') === next.why && (row.explanations_json || '') === next.explanations) continue;
      update.run(next.why, next.explanations, row.id);
      updated += 1;
    }
    db.prepare(`insert into app_meta (key, value) values ('question_analyses', ?)
      on conflict(key) do update set value = excluded.value`).run(version);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 事务未建立时忽略 */ }
    throw err;
  }
  return { updated, fingerprint: version, skipped: false };
}

function seed(db, d = loadAppData()) {
  const now = new Date().toISOString();

  /* 生产（REQUIRE_AUTH=1）不再自动创建演示账号。 */
  const demoEnabled = process.env.REQUIRE_AUTH !== '1' && process.env.DEMO_ACCOUNTS !== '0';
  if (demoEnabled) {
    const insUser = db.prepare(`INSERT OR IGNORE INTO users (id, name, role, password_hash, must_change)
      VALUES (?, ?, ?, ?, 0)`);
    /* Local-only demo identities. */
    [['T01','演示教师','teacher'], ['S001', '示例学生 01', 'student'],
     ['S002', '示例学生 02', 'student'], ['S003', '示例学生 03', 'student']]
      .forEach(([id, name, role]) => insUser.run(id, name, role, hashPassword('demo-' + id)));
  }

  if (demoEnabled) {
    db.prepare('INSERT OR IGNORE INTO classes (id, name, created_at) VALUES (?, ?, ?)')
      .run('C001', '演示班', now);
    const insMember = db.prepare('INSERT OR IGNORE INTO class_members (class_id, student_id, name) VALUES (?, ?, ?)');
    insMember.run('C001', 'S001', '示例学生 01');
    insMember.run('C001', 'S002', '示例学生 02');
    insMember.run('C001', 'S003', '示例学生 03');
  }

  const insModule = db.prepare('INSERT OR IGNORE INTO modules (id, name, score, pdf_page) VALUES (?, ?, ?, ?)');
  const insPoint = db.prepare('INSERT OR IGNORE INTO points (id, module_id, title) VALUES (?, ?, ?)');
  const insUnit = db.prepare(`INSERT OR IGNORE INTO units
    (id, module_id, point_id, title, kind, status, goal, explanation, case_text, misconception, question_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insQuestion = db.prepare(`INSERT OR IGNORE INTO questions
    (id, module_id, point_id, type, family, difficulty, stem, options_json, answer_json,
     explanations_json, correct_why, source, status, case_id, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  d.modules.forEach((m) => {
    insModule.run(m.id, m.name, m.score, m.pdfPage);
    m.points.forEach((p) => insPoint.run(p.id, m.id, p.title));
  });
  d.units.forEach((u) => insUnit.run(
    u.id, u.moduleId, u.pointId, u.title, u.kind, u.status,
    u.goal, u.explanation, u.caseText, u.misconception, u.questionId || null
  ));
  d.questions.forEach((q) => insQuestion.run(
    q.id, q.moduleId, q.pointId, q.type, q.family || null, q.difficulty || null,
    q.stem, JSON.stringify(q.options), JSON.stringify(q.answer),
    JSON.stringify(q.explanations || {}), q.correctWhy || '', q.source || '',
    q.status || '公开', q.caseId || null, 1
  ));
  (d.standardQuestions || []).forEach((q) => insQuestion.run(
    q.id, q.moduleId, q.pointId, q.type, q.family || null, q.difficulty || null,
    q.stem, JSON.stringify(q.options), JSON.stringify(q.answer),
    JSON.stringify(q.explanations || {}), q.correctWhy || '', q.source || '',
    q.status || '保留', q.caseId || null, 1
  ));

  /* 演示场次只播种一次：清空测试数据或管理员删除后，重启不应再长回来。 */
  const demoSessionSeeded = db.prepare("select value from app_meta where key = 'demo-session-seeded'").get();
  if (demoEnabled && !demoSessionSeeded) {
    /* 演示用统一场次：让班级考试入口在首次打开时就有可参加场次。 */
    const start = new Date(Date.now() - 60000).toISOString();
    const end = new Date(Date.now() + 120 * 60000).toISOString();
    const roster = [
      { student_id: 'S001', name: '示例学生 01' },
      { student_id: 'S002', name: '示例学生 02' },
      { student_id: 'S003', name: '示例学生 03' }
    ];
    const paperSnapshot = {
      id: d.paper.id, version: d.paper.version,
      questionIds: d.paper.sampleQuestionIds,
      totalScore: d.paper.totalScore, reportCap: d.paper.reportCap
    };
    db.prepare(`insert or ignore into exam_sessions
      (id, name, class_id, paper_id, start_at, end_at, status, result_visible_at, analysis_visible_at,
       roster_snapshot, paper_snapshot, created_at, published_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('SES-DEMO-C001', '2026 秋季统一模考（演示场）', 'C001', d.paper.id,
        start, end, '已发布候场', null, null,
        JSON.stringify(roster), JSON.stringify(paperSnapshot), now, now);
    db.prepare("insert or replace into app_meta (key, value) values ('demo-session-seeded', ?)").run(now);
  }

  /* 建库日志同样只写一次：清空审计后不再重复出现「首次建库」。 */
  if (!db.prepare("select 1 from app_meta where key = 'seed-logged'").get()) {
    db.prepare('INSERT OR IGNORE INTO review_logs (entity_type, entity_id, action, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('seed', 'initial', 'init', 'system', `首次建库 ${now}`, now);
    db.prepare("insert or replace into app_meta (key, value) values ('seed-logged', ?)").run(now);
  }
}
