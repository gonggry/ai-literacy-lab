/**
 * 静态文件服务 + REST API。Node 原生 http，无第三方依赖。
 * 服务端负责判分、权限边界的基础校验与数据持久化；浏览器只做展示。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomBytes, createHmac, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import core from './js/core.js';
import { createDatabase, loadAppData, hashPassword, hashPasswordAsync, verifyPassword, verifyPasswordAsync } from './lib/db.mjs';
import { backupConfig, createSnapshot, listSnapshots, startBackupScheduler, verifySnapshot } from './lib/backup.mjs';
import { parseXlsx, parseRosterMatrix, parseQuestionMatrix } from './lib/xlsx.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const APP_DATA = loadAppData();
/* 清空测试数据时按此顺序删除：先子表后主表，最后清登录会话与使用记录。
   不在列表里的表都会保留：账号、班级名单、题库内容、模块与考点。 */
const TEST_DATA_TABLES = [
  'practice_answers', 'practice_sessions', 'wrong_records',
  'mock_answers', 'mock_reports', 'mock_sessions',
  'appeals', 'exam_answers', 'exam_reports', 'exam_anomalies', 'exam_attempts', 'exam_sessions',
  'export_tokens', 'session_regrade_logs', 'regrade_logs', 'import_drafts',
  'learning_progress', 'user_usage', 'review_logs', 'auth_sessions', 'token_revocations'
];
/* 版本号唯一来源是 version.json，健康检查不再单独维护常量 */
const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')).version || 'unknown'; }
  catch { return 'unknown'; }
})();
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  if (Buffer.isBuffer(body)) return res.end(body);
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/**
 * 静态资源响应：ETag 协商 + 可复用缓存 + gzip。
 * 发布网关的单请求固定开销远高于响应体大小，因此让浏览器尽量不重复请求，
 * 比单纯压缩体积更能降低入场阶段的整体时延。HTML 保持 no-cache 以便版本更新即时生效。
 */
const staticCache = new Map();
/* 动态 JSON（取卷等大响应）按内容哈希缓存 gzip 结果，避免并发下重复压缩。 */
const jsonGzipCache = new Map();
function sendStatic(req, res, body, type, cacheable) {
  /* HTML 文档不参与协商缓存，每次都下发完整正文。
     原因：网关会把 200 响应的 ETag 改写成弱校验值 W/"..."，而 304 响应又保留服务端的强校验值，
     两端不一致；移动端正文副本被系统缓存清理、协商记录仍在时，命中 304 只会拿到空文档，
     表现为整页纯白，部分浏览器还会把这个空响应存成一个 0 字节的下载文件。
     带 ?v=版本号的 JS/CSS 等静态资源不受影响，仍走 ETag 复用。 */
  const isDocument = /^text\/html/i.test(type);
  const etag = isDocument ? null : '"' + createHash('sha1').update(body).digest('hex').slice(0, 16) + '"';
  const headers = {
    'Content-Type': type,
    'Cache-Control': isDocument ? 'no-store' : (cacheable ? 'public, max-age=60, must-revalidate' : 'no-cache'),
    Vary: 'Accept-Encoding'
  };
  if (isDocument) {
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    return res.end(body);
  }
  headers.ETag = etag;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const compressible = cacheable && body.length >= 1024 &&
    /text\/|javascript|json|svg/.test(type);
  if (!compressible || !/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    return res.end(body);
  }
  let packed = staticCache.get(etag);
  if (!packed) {
    packed = zlib.gzipSync(body, { level: 6 });
    if (staticCache.size >= 64) staticCache.clear();
    staticCache.set(etag, packed);
  }
  headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = packed.length;
  res.writeHead(200, headers);
  res.end(packed);
}

/**
 * 动态 JSON 响应：与静态资源同样支持 gzip，但保留 no-store 语义。
 * 大响应（如取卷）在同场次内容一致时可复用压缩结果，降低并发传输与 CPU 开销。
 */
function sendJson(req, res, status, body, type = 'application/json; charset=utf-8') {
  const raw = Buffer.isBuffer(body) ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-store' };
  if (raw.length >= 1024 && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    const key = createHash('sha1').update(raw).digest('hex').slice(0, 16);
    let packed = jsonGzipCache.get(key);
    if (!packed) {
      packed = zlib.gzipSync(raw, { level: 6 });
      if (jsonGzipCache.size >= 64) jsonGzipCache.clear();
      jsonGzipCache.set(key, packed);
    }
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = packed.length;
    headers['Vary'] = 'Accept-Encoding';
    res.writeHead(status, headers);
    return res.end(packed);
  }
  headers['Content-Length'] = raw.length;
  res.writeHead(status, headers);
  return res.end(raw);
}

if (process.env.NODE_ENV === 'production') process.env.REQUIRE_AUTH = '1';
const nowIso = () => new Date().toISOString();
const uid = (prefix) => `${prefix}-${randomBytes(5).toString('hex')}`;
function navigationIndex(ids, body) {
  const current = ids.indexOf(body.questionId);
  if (current < 0) return null;
  const target = body.index ?? Math.min(current + 1, ids.length - 1);
  return Number.isInteger(target) && target >= 0 && target < ids.length ? target : null;
}
/* 把 UA 归纳成可读设备，账号与安全页展示「Chrome · Windows」这类标签 */
const deviceLabel = (req) => {
  const ua = String(req.headers['user-agent'] || '');
  const browser = /Edg\//.test(ua) ? 'Edge' : /MicroMessenger/.test(ua) ? '微信'
    : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '浏览器';
  const os = /Windows/.test(ua) ? 'Windows' : /Macintosh|Mac OS/.test(ua) ? 'macOS'
    : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} · ${os}` : browser;
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;

/* scrypt 异步校验共用 libuv 线程池；限并发避免登录高峰把文件 IO 一并挤住。 */
function createLimiter(max, maxQueue = Infinity) {
  let active = 0;
  const queue = [];
  const pump = () => {
    if (active >= max || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active -= 1; pump(); });
  };
  return (fn) => new Promise((resolve, reject) => {
    /* 排队过长时直接拒绝，避免登录洪峰把内存堆成无界队列。 */
    if (queue.length >= maxQueue) {
      return reject(Object.assign(new Error('登录请求排队过多，请稍后再试'), { status: 503 }));
    }
    queue.push({ fn, resolve, reject });
    pump();
  });
}
const scryptGate = createLimiter(Math.max(2, Number(process.env.SCRYPT_CONCURRENCY) || 6),
  Math.max(50, Number(process.env.SCRYPT_QUEUE_MAX) || 400));
/* 签名令牌仍需校验持久库中的账号、会话代数和吊销状态。 */
const TOKEN_SECRET = process.env.PLATFORM_TOKEN_SECRET || randomBytes(32).toString('hex');
const signPayload = (b64) => createHmac('sha256', TOKEN_SECRET).update(b64).digest('base64url');
/* 令牌里的密码指纹用独立 HMAC：既能随改密失效，又不把 scrypt 散列前缀暴露给持令牌者。 */
const passwordFingerprint = (hash) => createHmac('sha256', TOKEN_SECRET)
  .update('pv:' + String(hash || '')).digest('hex').slice(0, 12);
/* 令牌有效期必须覆盖「候场 + 整场考试 + 补时」：标准卷限时 120 分钟，
   学生通常提前 10–20 分钟登录，2 小时的旧值会在考试末段过期并导致交卷失败。 */
const TOKEN_TTL_MS = Math.max(60 * 60 * 1000, Number(process.env.TOKEN_TTL_HOURS || 6) * 60 * 60 * 1000);
/* 剩余有效期低于该阈值时滑动续期，避免长场次中途掉线 */
const TOKEN_RENEW_WINDOW_MS = Math.max(1, Number(process.env.TOKEN_RENEW_MINUTES || 30)) * 60 * 1000;
const issueToken = (user, deviceId, ttlMs = TOKEN_TTL_MS, sid = randomBytes(16).toString('hex')) => {
  const exp = Date.now() + ttlMs;
  const payload = {
    sub: user.id, role: user.role, name: user.name,
    pv: passwordFingerprint(user.password_hash), gen: user.auth_generation || 0, sid, exp, dev: deviceId || null
  };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { token: `v1.${b64}.${signPayload(b64)}`, expiresAt: new Date(exp).toISOString() };
};
const tokenHash = (token) => createHash('sha256').update(token).digest('hex');
const readToken = (token) => {
  if (!token.startsWith('v1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1] || !parts[2]) return null;
  const expect = signPayload(parts[1]);
  if (expect.length !== parts[2].length || !timingSafeEqual(Buffer.from(expect), Buffer.from(parts[2]))) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
  if (!payload || !payload.sub || !payload.exp || payload.exp < Date.now()) return null;
  return payload;
};
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        /* 把剩余数据读空而不是 destroy：直接断开连接会让客户端看不到 413 响应。 */
        req.resume();
        reject(Object.assign(new Error('请求体超过限制'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })); }
    });
    req.on('error', (err) => { if (!settled) reject(err); });
  });
}

/* 题库多数题干以「（）」结尾，且「。」与「（）」的前后顺序不统一。展示层统一去掉末尾括号，
   只保留一个句号；题干中间的设问括号（如“（1）……（2）……”）不受影响。 */
function cleanStem(stem) {
  const text = String(stem || '');
  return text
    .replace(/[。．.]?\s*[（(]\s*[）)]\s*[。．.]?\s*$/u, (m) => (/[。．.]/.test(m) ? '。' : ''))
    .trim();
}

/* 通知样卷的解析原文以「附件 N 参考答案：B（理由）」开头，那是附件标注而非解析，只保留理由。 */
function cleanWhy(text) {
  if (text === undefined || text === null) return text;
  const value = String(text).trim();
  const marked = value.match(/^附件\s*\d*\s*参考答案\s*[：:]\s*[A-Ea-e]?\s*[（(]([\s\S]*)[）)]\s*[。．.]?\s*$/u);
  if (marked) return marked[1].trim().replace(/[。．.]$/, '') + '。';
  return value.replace(/^附件\s*\d*\s*参考答案\s*[：:]\s*[A-Ea-e]?\s*/u, '');
}

/* 早期试点题把 _ok/_exp 这类内部判分字段写进了选项对象。选项会随取卷下发，
   若原样透传，学生在开发者工具里即可直接读到答案与解析。对外一律剔除下划线私有字段。 */
function publicOptions(list) {
  if (!Array.isArray(list)) return [];
  return list.map((option) => Object.fromEntries(
    Object.entries(option && typeof option === 'object' ? option : {}).filter(([key]) => !key.startsWith('_'))
  ));
}

function questionRowToObject(row) {
  const explanations = JSON.parse(row.explanations_json) || {};
  return {
    id: row.id, moduleId: row.module_id, pointId: row.point_id, type: row.type,
    family: row.family, difficulty: row.difficulty, stem: cleanStem(row.stem),
    options: publicOptions(JSON.parse(row.options_json)), answer: JSON.parse(row.answer_json),
    explanations: Object.fromEntries(Object.entries(explanations).map(([k, v]) => [k, cleanWhy(v)])),
    correctWhy: cleanWhy(row.correct_why),
    source: row.source, status: row.status, caseId: row.case_id, version: row.version
  };
}

/* 对外取卷：剔除答案、解析与来源，避免保留卷泄露。 */
function publicQuestion(row, seed) {
  const q = core.sessionQuestion(questionRowToObject(row), seed);
  delete q.answer;
  delete q.explanations;
  delete q.correctWhy;
  delete q.source;
  return q;
}

/* 表格导入预检：错误精确到行和列。 */
function previewImport(rows, db) {
  const validPoints = new Set(db.prepare('select id from points').all().map(row => row.id));
  const questionId = db.prepare('select id from questions where id = ?');
  return core.importPreview(rows, { hasPoint: point => validPoints.has(point), exists: id => !!questionId.get(id) });
}

/* 班级名单预检：账号必须已存在、重复学号、空值、跨班冲突。
   名单只负责“对号入座”，导入时不创建账号——避免产生无法登录的空密码账号。 */
const ROLE_LABELS = { admin: '管理员', teacher: '教师', content: '内容编辑', ops: '运维' };
function previewRoster(rows, db, classId) {
  const seen = new Set();
  /* 学号与账号是两件事：账号用于登录，学号用于导出与监考对号。
     同一账号不得出现两次；同时非空学号也必须独立查重，避免两人账号不同、学号撞车。 */
  const seenNo = new Map();
  const items = [];
  const errors = [];
  const warnings = [];
  const findUser = db.prepare('select id, name, role, disabled from users where id = ? and deleted_at is null');
  const findMember = db.prepare(`select cm.class_id, c.name as class_name from class_members cm
    left join classes c on c.id = cm.class_id where cm.student_id = ?`);
  rows.forEach((row, i) => {
    const line = i + 2;
    /* 账号用于登录，学号用于导出；表格给几列就用几列，缺的列不臆造 */
    const account = String(row['账号'] || '').trim();
    const studentNo = String(row['学号'] || '').trim();
    const studentId = account || studentNo;
    const name = String(row['姓名'] || '').trim();
    const problems = [];
    if (!studentId) {
      problems.push('账号为空');
      errors.push({ line, col: 'C', message: '账号和学号至少填写一个，否则无法对应到登录账号' });
    }
    if (studentId && seen.has(studentId)) {
      problems.push('账号重复');
      errors.push({ line, col: studentId === account ? 'C' : 'B', message: `账号 ${studentId} 在名单中重复出现` });
    }
    if (studentId) seen.add(studentId);
    /* 学号查重单独做：账号不同但学号相同，会把两人的成绩算到同一个学号上。
       没填账号时 studentId 就是学号，账号重复已经覆盖，不重复报同一件事。 */
    if (studentNo) {
      const first = seenNo.get(studentNo);
      if (first && !(studentNo === studentId && problems.includes('账号重复'))) {
        problems.push('学号重复');
        errors.push({ line, col: 'B', message: `学号 ${studentNo} 与第 ${first.line - 1} 条重复（账号 ${first.account || '—'}），请核对后再导入` });
      } else if (!first) seenNo.set(studentNo, { line, account });
    }
    const user = studentId ? findUser.get(studentId) : null;
    if (studentId && !user) {
      problems.push('账号不存在');
      errors.push({ line, col: 'C', message: `账号 ${studentId} 在系统中不存在，请先创建账号或核对名单` });
    } else if (user && user.role !== 'student') {
      problems.push('非学生账号');
      errors.push({ line, col: 'C', message: `账号 ${studentId} 是${ROLE_LABELS[user.role] || user.role}账号，不能作为学生应考` });
    } else if (user?.disabled) {
      problems.push('账号已停用');
      errors.push({ line, col: 'C', message: `账号 ${studentId} 已停用，请启用后再纳入新场次` });
    }
    /* 账号里的姓名可能只是建号时的占位（如“学生001”），姓名一律以名单为准，不做补全或比对。 */
    const existing = studentId ? findMember.get(studentId) : null;
    if (classId && existing && existing.class_id !== classId) {
      problems.push('跨班冲突');
      const where = existing.class_name ? `${existing.class_name}（${existing.class_id}）` : existing.class_id;
      errors.push({ line, col: 'A', message: `账号 ${studentId} 已在班级 ${where} 名单中；如为同一班级，请把班级填成该 ID` });
    }
    items.push({ line, studentId, studentNo, name, status: problems.length ? '阻断' : '通过', problems });
  });
  return { ok: errors.length === 0, items, errors, warnings };
}

/* 名单里的姓名是唯一可信来源：只有名单提供了姓名才写回账号显示名。
   账号表里的姓名可能只是建号占位（“学生001”），没有名单时不得臆造或覆盖。 */
function syncStudentNames(db, members) {
  const rename = db.prepare("update users set name = ? where id = ? and role = 'student' and name <> ?");
  for (const member of members) {
    const name = String(member.name || '').trim();
    if (name && member.student_id) rename.run(name, member.student_id, name);
  }
}

export function createServer(db = createDatabase(), options = {}) {
  /* 快照配置在启动时解析一次：路由与调度器共用同一份，避免两处口径不一致。 */
  const backup = options.backup || backupConfig();
  let manualBackupAt = 0;
  const backupChecks = new Map();
  function visibleSnapshots() {
    const entries = listSnapshots(backup.dir);
    const names = new Set(entries.map(item => item.name));
    for (const name of backupChecks.keys()) if (!names.has(name)) backupChecks.delete(name);
    return entries.map(({ revision, ...item }) => {
      const check = backupChecks.get(item.name);
      if (check?.revision === revision) return { ...item, status: check.ok ? 'checked' : 'invalid', checkedAt: check.checkedAt };
      return item;
    });
  }
  /*
   * 生产设置 REQUIRE_AUTH=1 后：
   * - 个人身份只从已验证会话取得，忽略请求里的学号；
   * - /api/admin/* 按角色默认拒绝；
   * - 演示模式（未开启强制鉴权）保留历史脚本兼容性。
   */
  const ROLE_GROUPS = {
    student: ['student'],
    teacher: ['admin', 'teacher'],
    admin: ['admin'],
    any: ['student', 'teacher', 'admin', 'content', 'ops']
  };
  const revokeAccountSessions = (userId) => {
    db.prepare('update users set auth_generation = auth_generation + 1 where id = ?').run(userId);
    db.prepare('update auth_sessions set revoked = 1 where user_id = ?').run(userId);
  };
  const userById = db.prepare('select * from users where id = ?');
  const isTokenRevoked = db.prepare('select 1 from token_revocations where token_hash in (?, ?)');
  function signedUser(token, payload) {
    if (!payload) return null;
    const family = payload.sid ? 'session:' + payload.sid : '';
    if (isTokenRevoked.get(tokenHash(token), family)) return null;
    const user = userById.get(payload.sub);
    if (!user || user.deleted_at || user.disabled || passwordFingerprint(user.password_hash) !== payload.pv
      || user.auth_generation !== (payload.gen || 0)) return null;
    return user;
  }
  const legacySession = db.prepare(`select s.*, u.name, u.disabled from auth_sessions s join users u on u.id = s.user_id
    where s.token = ? and s.revoked = 0 and s.expires_at > ? and u.deleted_at is null`);
  function requestIdentity(req, url) {
    if (req._identity !== undefined) return req._identity;
    const header = req.headers.authorization || '';
    let token = header.startsWith('Bearer ') ? header.slice(7) : '';
    /* 网关会改写 Authorization，优先取自定义头与 Cookie。 */
    if (!token.startsWith('v1.')) {
      const custom = req.headers['x-platform-token'];
      if (typeof custom === 'string' && custom.startsWith('v1.')) token = custom;
    }
    if (!token.startsWith('v1.')) {
      const m = /(?:^|;\s*)ai_tk=([^;]+)/.exec(req.headers.cookie || '');
      if (m) { try { token = decodeURIComponent(m[1]); } catch { /* 旧 Cookie 格式无效，重新登录即可。 */ } }
    }
    if (!token) token = url.searchParams.get('token') || '';
    if (!token) return req._identity = false;
    req._identity = null;
    const signed = readToken(token);
    if (signed) {
      const u = signedUser(token, signed);
      if (!u) return null;
      if (!req._refreshToken && signed.exp - Date.now() < TOKEN_RENEW_WINDOW_MS) {
        const renewed = issueToken(u, signed.dev, TOKEN_TTL_MS, signed.sid);
        req._refreshToken = renewed.token;
        req._refreshExpires = renewed.expiresAt;
      }
      return req._identity = { userId: u.id, role: u.role, name: u.name, token, deviceId: signed.dev, legacy: false };
    }
    if (token.startsWith('v1.')) return null;
    const s = legacySession.get(token, nowIso());
    if (!s || s.disabled) return null;
    return req._identity = { userId: s.user_id, role: s.role, name: s.name, token, deviceId: s.device_id, legacy: false };
  }

  /* 最近活跃：任何已鉴权请求都算一次活跃（60 秒节流）。只靠前端心跳不可靠——
     标签页切到后台、或多标签租约被占住时，教师明明在操作却显示成几小时前。 */
  const activityTouched = new Map();
  const touchUserActivity = (identity) => {
    if (!identity || identity.legacy) return;
    const now = Date.now();
    if (now - (activityTouched.get(identity.userId) || 0) < 60000) return;
    activityTouched.set(identity.userId, now);
    const iso = nowIso();
    try {
      db.prepare(`insert into user_usage (user_id, day, seconds, last_seen) values (?, ?, 0, ?)
        on conflict(user_id, day) do update set last_seen = excluded.last_seen`)
        .run(identity.userId, iso.slice(0, 10), iso);
    } catch { /* 活跃打点失败不影响业务请求 */ }
  };

  const requireAuth = (req, url, group = 'any') => {
    const identity = requestIdentity(req, url);
    if (identity) {
      const allowed = Array.isArray(group) ? group : (ROLE_GROUPS[group] || [group]);
      if (!allowed.includes(identity.role)) return null;
      touchUserActivity(identity);
      return identity;
    }
    if (identity === null || process.env.REQUIRE_AUTH === '1') return null;
    return {
      userId: url.searchParams.get('studentId') || 'legacy',
      role: Array.isArray(group) ? (group[0] || 'legacy') : group,
      name: '示例身份', legacy: true
    };
  };
  /* 强制鉴权时以会话身份为准；演示模式才允许请求参数指定身份。 */
  const subjectId = (identity, req, url, body) => {
    if (identity && !identity.legacy) return identity.userId;
    return (body && body.studentId) || url.searchParams.get('studentId') || 'S001';
  };
  const actorOf = (req, url, body) => {
    const identity = requireAuth(req, url, ['admin', 'teacher']);
    if (!identity) return null;
    return identity.legacy ? ((body && body.actor) || 'A001') : identity.userId;
  };
  const canAccess = (identity, ownerId) =>
    !identity || identity.legacy || identity.userId === ownerId || ['admin', 'teacher'].includes(identity.role);
  /* 场次删除口径（前后端共用一份判断）：超管全量；教师仅本人创建、仍为草稿、无人入场。
     权限问题回 403，状态冲突（已发布、有人入场）回 409，前端与运维据此区分“换个账号”还是“换条路径”。 */
  const deleteBlockedInfo = (identity, session, enteredCount) => {
    if (!identity) return { status: 403, error: '需要教师或管理员权限' };
    if (identity.role === 'admin') return null;
    if (!session.created_by || session.created_by !== identity.userId) {
      return { status: 403, error: '只能删除本人创建的场次；他人场次请由超级管理员处理' };
    }
    /* BUG-04：已收卷/已发布成绩的场次允许本人教师删除（仍有完整场次名二次确认）。
       BUG-12：进度是按时间算的（progressOf 到点即“已结束”），阻断文案必须同步按时钟判断，
       否则到点后监控页显示“已结束”、删除却提示“考试尚在进行”，前后自相矛盾。
       删除权限本身不放宽：未收卷的场次一律要求先收卷，避免把未锁定的答卷直接清掉。 */
    const finished = ['已收卷', '已发布成绩'].includes(session.status);
    const endAt = Date.parse(session.end_at || '');
    const ended = Number.isFinite(endAt) && Date.now() >= endAt;
    if (!finished && session.status !== '草稿') {
      return ended
        ? { status: 409, error: '考试已到点结束，但答卷尚未统一收卷；请先统一收卷，收卷后可删除' }
        : { status: 409, error: '考试尚在进行，不能直接删除；请先统一收卷，收卷后可选择删除或保留复查' };
    }
    if (session.status === '草稿' && enteredCount) {
      return { status: 409, error: '草稿场次已有学生入场，删除会清空其答卷；请先统一收卷再删除' };
    }
    return null;
  };
  const deleteBlockedReason = (identity, session, enteredCount) =>
    deleteBlockedInfo(identity, session, enteredCount)?.error ?? null;
  const staffCanDelete = (identity, session, enteredCount) => deleteBlockedInfo(identity, session, enteredCount) === null;

  /* ---- 学院隔离（2026-12-07）------------------------------------------------
     教师账号绑定一个学院，只能操作本学院班级的场次；超管与演示身份不受限。
     场次的学院由 class_id 关联 classes.college 决定，未关联班级的场次只允许超管操作。 */
  const classCollegeRow = db.prepare('select college from classes where id = ?');
  const userCollegeRow = db.prepare('select college from users where id = ?');
  const collegeOfSession = (session) =>
    (session?.college || (session?.class_id ? (classCollegeRow.get(session.class_id)?.college || null) : null));
  const collegeOfStaff = (identity) =>
    (!identity || identity.role === 'admin' || identity.legacy ? null : (userCollegeRow.get(identity.userId)?.college || null));
  const sessionScopeDenied = (identity, session) => {
    if (!identity || identity.legacy || identity.role === 'admin') return null;
    const mine = collegeOfStaff(identity);
    const target = collegeOfSession(session);
    /* 未绑定学院的教师只能碰到“未归类”的演示/历史场次，碰不到任何学院班级的场次。 */
    if (!mine) {
      return target
        ? { status: 403, error: '该场次属于学院班级，当前教师账号未绑定学院，无法操作；请联系超级管理员' }
        : null;
    }
    if (!target) return { status: 403, error: '该场次未关联学院班级，只有超级管理员可以操作' };
    if (target !== mine) return { status: 403, error: `只能操作本学院（${mine}）的场次，跨院场次请联系超级管理员` };
    return null;
  };
  /* 全校只读（2026-12-07）：教师显式带 scope=all 时放开“读”接口（场次列表、监控、报表），
     写接口一律继续走 sessionScopeDenied，跨院导出、重评、收卷、补时、发布、删除仍然 403。 */
  const crossCollegeRead = (url) => String(url?.searchParams?.get('scope') || '') === 'all';
  const readScopeDenied = (identity, session, url) =>
    (crossCollegeRead(url) ? null : sessionScopeDenied(identity, session));
  const visibleSessionIds = (identity) => {
    if (!identity || identity.legacy || identity.role === 'admin') return null;
    const mine = collegeOfStaff(identity);
    if (!mine) {
      /* 未绑定学院：只看得到未归类场次（历史/演示），学院场次一律不可见。 */
      return new Set(db.prepare(`select s.id from exam_sessions s
        left join classes c on c.id = s.class_id where coalesce(nullif(s.college, ''), c.college) is null`).all().map((r) => r.id));
    }
    return new Set(db.prepare(`select s.id from exam_sessions s
      left join classes c on c.id = s.class_id where coalesce(nullif(s.college, ''), c.college) = ?`).all(mine).map((r) => r.id));
  };
  /* 建场/预检的学院校验：班级必须属于本人学院，名单成员也必须都在本学院。 */
  const classScopeDenied = (identity, classId) => {
    if (!identity || identity.legacy || identity.role === 'admin') return null;
    const mine = collegeOfStaff(identity);
    const wanted = String(classId || '').trim();
    if (!wanted) {
      return mine ? { status: 403, error: `必须选择本人学院（${mine}）的班级后才能建场` } : null;
    }
    const cls = db.prepare('select id, college from classes where id = ?').get(wanted);
    if (!mine) {
      /* 未绑定学院：只能使用未归类的历史班级；学院班级一律拒绝。 */
      return cls?.college
        ? { status: 403, error: '当前教师账号未绑定学院，不能使用学院班级；请联系超级管理员' }
        : null;
    }
    if (cls && cls.college !== mine) {
      return { status: 403, error: `只能为本人学院（${mine}）的班级开设场次，请选择本学院班级` };
    }
    return null;
  };
  const rosterScopeDenied = (identity, members, forcedCollege = null) => {
    if (!identity || identity.legacy || !Array.isArray(members)) return null;
    const mine = forcedCollege || collegeOfStaff(identity);
    if (!mine) return null;
    const inCollege = db.prepare(`select 1 from class_members cm join classes c on c.id = cm.class_id
      where cm.student_id = ? and c.college = ? limit 1`);
    const outsider = members.find((m) => !inCollege.get(m.student_id, mine));
    return outsider
      ? { status: 403, error: `名单中的 ${outsider.student_id} 不属于${mine}，不能跨学院组考` }
      : null;
  };
  /* 场次进度：存储态只说明发布与否，进度要按时钟与实际作答计算。
     候场 → 进行中 → 补时中（到点仍有人在作答，通常是补时） → 已结束。 */
  const progressOf = (session, taking) => {
    const now = Date.now();
    if (session.status === '草稿') return '草稿';
    const endMs = Date.parse(session.end_at);
    /* 已收卷/已发布成绩：原定结束时间未到（提前收卷）才显示「已收卷」；
       到原定结束时间后统一显示「已结束」，不再因是否点过「统一收卷」出现两种标签。 */
    if (['已收卷', '已发布成绩'].includes(session.status)) {
      if (now < endMs) return '已收卷';
      return taking ? '补时中' : '已结束';
    }
    if (now < Date.parse(session.start_at)) return '候场';
    if (now < endMs) return '进行中';
    return taking ? '补时中' : '已结束';
  };
  /* 写路径只认本人：教师/管理员只应通过申诉更正接口改分，不应直接替学生作答。 */
  const canWrite = (identity, ownerId) =>
    !!identity && (identity.legacy || identity.userId === ownerId);
  const analysisTimeOf = (session) => Math.max(
    Date.parse(session.end_at) || 0, Date.parse(session.analysis_visible_at) || 0
  );
  /* 只要场次里还有「作答中」的答卷（含已到点但尚未被扫描锁卷的），解析就不能开放；
     否则到期后的最多 30 秒扫卷窗口里，最后一份答卷的答案会提前可见。 */
  const stillTaking = db.prepare("select 1 from exam_attempts where session_id = ? and status = '作答中' limit 1");
  /* 本人是否正在考试：正式场次与练习共用同一个公开题池，考试期间必须关闭
     练习解析、做题记录与错题回顾，否则学生可以直接查到本场试题的答案。 */
  const activeExamAttempt = db.prepare("select 1 from exam_attempts where student_id = ? and status = '作答中' and deadline_at > ? limit 1");
  const examInProgress = (studentId) => !!activeExamAttempt.get(studentId, nowIso());
  const examBusy = (res) => send(res, 409, { error: '考试进行中，练习解析暂不可用；交卷后可继续查看。' });
  const visibilityOf = (session) => {
    const now = Date.now();
    const resultVisible = !session.result_visible_at || now >= Date.parse(session.result_visible_at);
    // 提前交卷与提前收卷都不能改变原定解析时间；补时考生还在作答时也继续保密。
    const sessionId = session.session_id || session.id;
    const analysisVisible = resultVisible && now >= analysisTimeOf(session)
      && !stillTaking.get(sessionId);
    return { resultVisible, analysisVisible };
  };

  function sessionRoster(body) {
    const classId = String(body.classId || '').trim();
    const college = String(body.college || '').trim();
    const namedClass = classId && classId !== 'ALL' ? classId : '';
    const scope = namedClass ? 'class' : 'all';
    const fromClass = db.prepare(`select cm.student_id, cm.name, cm.student_no, c.name as class_name
      from class_members cm join classes c on c.id = cm.class_id join users u on u.id = cm.student_id
      where cm.class_id = ? and u.role = 'student' and u.disabled = 0 and u.deleted_at is null order by cm.student_no, cm.student_id`);
    const findStudent = db.prepare(`select u.id, u.name,
      (select cm.student_no from class_members cm where cm.student_id = u.id order by cm.class_id limit 1) as student_no,
      (select c.name from class_members cm join classes c on c.id = cm.class_id
        where cm.student_id = u.id order by cm.class_id limit 1) as class_name
      from users u where u.id = ? and u.role = 'student' and u.disabled = 0 and u.deleted_at is null`);
    if (Array.isArray(body.rosterRows)) {
      if (!body.rosterRows.length) return { error: '上传的名单没有学生记录' };
      const result = previewRoster(body.rosterRows, db, namedClass);
      /* BUG-06：错误摘要带上首条行号与原因，前端即使只展示 error 也能定位到具体行。 */
      if (!result.ok) {
        const first = result.errors[0];
        const detail = first ? `第 ${first.line} 行：${first.message}` : '';
        return {
          error: `请修正名单后重新预检${detail ? `（${detail}）` : ''}，共 ${result.errors.length} 处`,
          errors: result.errors, warnings: result.warnings
        };
      }
      const className = namedClass ? (db.prepare('select name from classes where id = ?').get(namedClass)?.name || namedClass) : '';
      return { scope: 'file', classId: namedClass || 'ROSTER', saveClass: !!namedClass, warnings: result.warnings, members: result.items.map(row => ({
        student_id: row.studentId, student_no: row.studentNo, name: row.name, class_name: className
      })) };
    }
    if (Array.isArray(body.studentIds) && body.studentIds.length) {
      const known = new Map((namedClass ? fromClass.all(namedClass) : []).map(row => [row.student_id, row]));
      const ids = [...new Set(body.studentIds.map(String))];
      const members = ids.map(id => known.get(id) || findStudent.get(id));
      if (members.some(row => !row)) return { error: '名单包含不存在或已停用的学生账号' };
      return { scope: 'file', classId: namedClass || (college ? 'COLLEGE:' + college : 'ALL'),
        members: members.map(row => row.student_id ? row
          : { student_id: row.id, name: row.name, student_no: row.student_no || '', class_name: row.class_name || namedClass }) };
    }
    /* 学院组考：研究生没有班级，直接按学院取全部学生。 */
    if (college) {
      const members = db.prepare(`select cm.student_id, cm.name, cm.student_no, c.name as class_name
        from class_members cm join classes c on c.id = cm.class_id join users u on u.id = cm.student_id
        where c.college = ? and u.role = 'student' and u.disabled = 0 and u.deleted_at is null
        order by cm.student_no, cm.student_id`).all(college);
      return members.length
        ? { scope: 'college', college, classId: 'COLLEGE:' + college, members }
        : { error: '该学院暂无可用学生账号' };
    }
    if (namedClass) {
      const members = fromClass.all(namedClass);
      return members.length ? { scope, classId: namedClass, members } : { error: '未找到该班级的学生，请核对班级或上传名单' };
    }
    const members = db.prepare(`select u.id as student_id, u.name,
      (select cm.student_no from class_members cm where cm.student_id = u.id order by cm.class_id limit 1) as student_no,
      (select c.name from class_members cm join classes c on c.id = cm.class_id
        where cm.student_id = u.id order by cm.class_id limit 1) as class_name
      from users u where u.role = 'student' and u.disabled = 0 and u.deleted_at is null order by u.id`).all();
    return members.length ? { scope, classId: 'ALL', members } : { error: '当前没有学生账号，无法创建场次' };
  }

  /* 监测接口免登录，但自身用链接 key 校验；不放进白名单会在 REQUIRE_AUTH 下被统一拦成 401。 */
  const isPublicApi = (p) =>
    p === '/api/health' || p === '/api/auth/login' ||
    p === '/api/monitor/snapshot' || p === '/api/monitor/session' || p === '/api/monitor/items' ||
    /^\/api\/(modules|units|points|questions)/.test(p);

  const loginFails = new Map();
  const rateBuckets = new Map();
  /* 题库接口专属计数：仅用于抑制脚本批量拉取，不改变鉴权与任何成功路径。 */
  const questionBuckets = new Map();
  let lastRateSweep;

  /* 按通知样卷的题型比例从全库随机组卷：40 单选 / 15 多选 / 20 判断 / 12 组案例（60 题），
     合计 135 题、150 分。模块配额按样卷结构分配，保证七个模块都有覆盖；案例整组抽取，
     避免同一材料被拆散。全库题量足够（公开 1 万余题），不做跨模块回填以外的兜底。 */
  /* 考点分值权重：用附件 1 通知样卷（135 题）逐题分值统计，作为同类题内的考点比重 */
  const POINT_WEIGHTS = (() => {
    const table = { single: {}, multiple: {}, judgment: {}, case: {} };
    (APP_DATA.sampleQuestions || []).forEach((q) => {
      const bucket = table[q.type];
      if (!bucket || !q.pointId) return;
      bucket[q.pointId] = (bucket[q.pointId] || 0) + ((APP_DATA.typeScores || {})[q.type] || 1);
    });
    return table;
  })();

  /* 某一题型内按考点分值比重分配题量，再按考点随机抽题；不足时同范围内补足 */
  function drawByPointWeights(type, total, filters = {}) {
    if (!total || total <= 0) return [];
    const { moduleId = null, pointId = null, excludeId = null, excludedIds = [] } = filters;
    const exclusion = excludedIds.length ? ' and id not in (select value from json_each(?))' : '';
    const excluded = excludedIds.length ? [JSON.stringify(excludedIds)] : [];
    const points = pointId
      ? [{ id: pointId }]
      : (moduleId ? (APP_DATA.moduleById(moduleId)?.points || []) : APP_DATA.modules.flatMap((m) => m.points));
    const weightOf = (id) => (POINT_WEIGHTS[type] || {})[id] || 0;
    const sum = points.reduce((acc, p) => acc + weightOf(p.id), 0);
    const raw = points.map((p) => (sum > 0 ? total * weightOf(p.id) / sum : total / points.length));
    const quota = raw.map(Math.floor);
    const left = total - quota.reduce((a, b) => a + b, 0);
    raw.map((v, i) => ({ i, frac: v - Math.floor(v) }))
      .sort((a, b) => b.frac - a.frac)
      .forEach((o, k) => { if (k < left) quota[o.i] += 1; });
    const pick = db.prepare(`select id from questions
      where status = '公开' and type = ? and point_id = ? and (? is null or id != ?)${exclusion}
      order by random() limit ?`);
    const ids = [];
    points.forEach((p, i) => {
      if (quota[i] <= 0) return;
      pick.all(type, p.id, excludeId, excludeId, ...excluded, quota[i]).forEach((r) => ids.push(r.id));
    });
    if (ids.length < total) {
      const seen = new Set(ids);
      db.prepare(`select id from questions
        where status = '公开' and type = ? and (? is null or module_id = ?) and (? is null or point_id = ?)
        and (? is null or id != ?)${exclusion} order by random() limit ?`)
        .all(type, moduleId, moduleId, pointId, pointId, excludeId, excludeId, ...excluded, (total - ids.length) * 3)
        .forEach((r) => { if (ids.length < total && !seen.has(r.id)) { ids.push(r.id); seen.add(r.id); } });
    }
    return ids.slice(0, total);
  }

  function selectPractice(body) {
    const { moduleId = null, pointId = null, type = null, excludeId = null } = body;
    const count = body.count ?? 10;
    if (!Number.isInteger(count) || count < 1 || count > 135 || (type === 'case' && count % 5)) {
      return { error: type === 'case' ? '案例按组练习，每组 5 题，请填写 5–135 的 5 的倍数' : '题量必须是 1–135 之间的整数' };
    }
    if ((moduleId && !APP_DATA.moduleById(moduleId)) || (pointId && !APP_DATA.pointById(pointId))
      || (type && !Object.hasOwn(APP_DATA.typeScores, type))) return { error: '筛选条件无效' };
    const fields = 'id, type, module_id as moduleId, point_id as pointId, case_id as caseId';
    const scoped = db.prepare(`select ${fields} from questions where status = '公开'
      and (? is null or module_id = ?) and (? is null or point_id = ?) and (? is null or type = ?)
      and (? is null or id != ?)`).all(moduleId, moduleId, pointId, pointId, type, type, excludeId, excludeId);
    const cases = type && type !== 'case' ? [] : db.prepare(`select ${fields} from questions where status = '公开'
      and type = 'case' and (? is null or id != ?)`).all(excludeId, excludeId);
    const byId = new Map(scoped.map(q => [q.id, q]));
    return core.practiceSelection(scoped, cases, type, count, APP_DATA.modules, (kind, n) =>
      drawByPointWeights(kind, n, { moduleId, pointId, excludeId }).map(id => byId.get(id)).filter(Boolean));
  }

  /* 整卷分值矩阵：与前端展示共用 core.scoreMatrix，避免两套配额各说各话。 */
  function buildScoreMatrix() {
    return core.scoreMatrix(APP_DATA.moduleQuotas || [], APP_DATA.paper);
  }

  function drawPaperQuestions({ excludedIds = [], excludedCases = [] } = {}) {
    const quotas = APP_DATA.moduleQuotas || [];
    const counts = APP_DATA.paper.typeCounts || { single: 40, multiple: 15, judgment: 20, case: 60 };
    const groupCount = APP_DATA.paper.caseGroups || 12;
    const buckets = { single: [], multiple: [], judgment: [] };
    const add = (type, moduleId, n) => {
      if (!n || n <= 0) return;
      drawByPointWeights(type, n, { moduleId, excludedIds }).forEach((id) => {
        if (!buckets[type].includes(id)) buckets[type].push(id);
      });
    };
    /* 按整卷分值矩阵分配：模块分值之和等于通知的 20/10/25/40/30/15/10 */
    const matrix = buildScoreMatrix();
    quotas.forEach((q, i) => {
      add('single', q.moduleId, matrix.single[i]);
      add('multiple', q.moduleId, matrix.multiple[i]);
      add('judgment', q.moduleId, matrix.judgment[i]);
    });
    /* 案例按模块分配组数，组内 5 题连续，整组抽取 */
    const caseIds = [];
    quotas.forEach((q, i) => {
      const need = matrix.caseGroups[i];
      if (!need) return;
      const groups = db.prepare(`select case_id from questions
        where status = '公开' and type = 'case' and case_id is not null and module_id = ?
          and case_id not in (select value from json_each(?))
        group by case_id having count(*) >= 5 order by random() limit ?`).all(q.moduleId, JSON.stringify(excludedCases), need);
      groups.forEach((g) => {
        db.prepare("select id from questions where status = '公开' and type = 'case' and case_id = ? order by id limit 5")
          .all(g.case_id).forEach((r) => caseIds.push(r.id));
      });
    });
    if (caseIds.length !== counts.case || caseIds.length !== groupCount * 5
      || Object.keys(buckets).some(type => buckets[type].length !== counts[type])) return [];
    return [...buckets.single, ...buckets.multiple, ...buckets.judgment, ...caseIds];
  }

  /* 显式题量组卷（BUG-01）：按通知的 40:15:20:60 分层抽样，绝不按 id 顺序取前 N 条。
     返回实际题型配比；题池不足时如实返回 actual，由调用方提示，不静默截断（BUG-07）。 */
  function drawPaperByCount(count) {
    const full = APP_DATA.paper.questionCount || 135;
    if (count >= full) {
      const ids = drawPaperQuestions();
      if (ids.length === full) {
        return { ids, exact: true, typeCounts: APP_DATA.paper.typeCounts,
          caseGroups: APP_DATA.paper.caseGroups || 12, available: full };
      }
    }
    const groups = Math.max(0, Math.round((count * ((APP_DATA.paper.caseGroups || 12) * 5) / full) / 5));
    const caseCount = groups * 5;
    const rest = Math.max(0, count - caseCount);
    const single = Math.round(rest * 40 / 75);
    const multiple = Math.round(rest * 15 / 75);
    const judgment = Math.max(0, rest - single - multiple);
    const take = {
      single: drawByPointWeights('single', single),
      multiple: drawByPointWeights('multiple', multiple),
      judgment: drawByPointWeights('judgment', judgment)
    };
    const caseIds = [];
    if (groups) {
      db.prepare(`select case_id from questions where status = '公开' and type = 'case' and case_id is not null
        group by case_id having count(*) >= 5 order by random() limit ?`).all(groups)
        .forEach((g) => db.prepare("select id from questions where status = '公开' and type = 'case' and case_id = ? order by id limit 5")
          .all(g.case_id).forEach((r) => caseIds.push(r.id)));
    }
    const ids = [...take.single, ...take.multiple, ...take.judgment, ...caseIds];
    if (ids.length < count) {
      const seen = new Set(ids);
      db.prepare(`select id from questions where status = '公开' and type <> 'case'
        and id not in (select value from json_each(?)) order by random() limit ?`)
        .all(JSON.stringify(ids), count - ids.length)
        .forEach((r) => { if (!seen.has(r.id)) { ids.push(r.id); seen.add(r.id); } });
    }
    return { ids, exact: ids.length === count, caseGroups: caseIds.length / 5, available: ids.length,
      typeCounts: { single: take.single.length, multiple: take.multiple.length, judgment: take.judgment.length, case: caseIds.length } };
  }

  /* 短卷满分按实际题型配比计算，避免返回“150 分”却只有 20 题的口径错位。 */
  function drawnTotalScore(count, typeCounts) {
    if (!typeCounts) return APP_DATA.paper.totalScore;
    const scores = APP_DATA.typeScores || {};
    return ['single', 'multiple', 'judgment', 'case']
      .reduce((sum, t) => sum + (typeCounts[t] || 0) * (scores[t] || 0), 0);
  }

  function freezeExamPaper(sessionId, selected, paper) {
    const questions = selected.map(q => core.sessionQuestion(q, sessionId, { all: true })).map(q => ({
      id: q.id, moduleId: q.moduleId, pointId: q.pointId, type: q.type, family: q.family,
      stem: cleanStem(q.stem), options: q.options, answer: q.answer,
      explanations: Object.fromEntries(Object.entries(q.explanations || {}).map(([k, v]) => [k, cleanWhy(v)])),
      correctWhy: cleanWhy(q.correctWhy), caseId: q.caseId, version: q.version
    }));
    const materials = new Set(questions.map(q => q.caseId).filter(Boolean));
    return {
      id: paper.id, version: paper.version, questionIds: questions.map(q => q.id),
      totalScore: paper.totalScore, reportCap: paper.reportCap, durationMinutes: paper.durationMinutes || 120,
      typeCounts: paper.typeCounts || null, moduleQuotas: paper.moduleQuotas || null,
      caseGroups: paper.caseGroups || null,
      cases: Array.from(new Map([...APP_DATA.standardCases, ...APP_DATA.cases].map(c => [c.id, c])).values())
        .filter(c => materials.has(c.id)),
      questions
    };
  }

  function drawMakeupQuestions(session) {
    const original = paperQuestions(session);
    const excludedIds = original.map(q => q.id);
    const excludedCases = [...new Set(original.map(q => q.caseId).filter(Boolean))];
    if (!original.length) return [];
    if (original.length === APP_DATA.paper.questionCount && session.paper_id === 'RANDOM-NOTICE-2026') {
      return drawPaperQuestions({ excludedIds, excludedCases }).map(id => questionRowToObject(questionRowForPaper.get(id)));
    }
    // 兼容已存在的短卷。逐题匹配题型和模块，同一材料的题从另一份材料中成组对应。
    const rows = db.prepare(`select id, type, module_id, point_id, case_id from questions
      where status = '公开' and id not in (select value from json_each(?))
        and (case_id is null or case_id not in (select value from json_each(?)))
      order by random()`).all(JSON.stringify(excludedIds), JSON.stringify(excludedCases));
    const groups = new Map();
    for (const row of rows) {
      if (!row.case_id) continue;
      if (!groups.has(row.case_id)) groups.set(row.case_id, []);
      groups.get(row.case_id).push(row);
    }
    const replacements = new Map();
    const used = new Set();
    for (const q of original) {
      if (replacements.has(q.id)) continue;
      if (!q.caseId) {
        const candidates = rows.filter(r => r.type === q.type && r.module_id === q.moduleId && !r.case_id && !used.has(r.id));
        const pick = candidates.find(r => r.point_id === q.pointId) || candidates[0];
        if (!pick) return [];
        replacements.set(q.id, pick.id);
        used.add(pick.id);
        continue;
      }
      const from = original.filter(x => x.caseId === q.caseId);
      let chosen = null;
      for (const [group, candidates] of groups) {
        const rest = [...candidates];
        const proposal = from.map(x => {
          const index = rest.findIndex(r => r.type === x.type && r.module_id === x.moduleId);
          return index < 0 ? null : rest.splice(index, 1)[0];
        });
        if (proposal.every(Boolean)) { chosen = proposal; groups.delete(group); break; }
      }
      if (!chosen) return [];
      from.forEach((x, i) => replacements.set(x.id, chosen[i].id));
    }
    return original.map(q => questionRowToObject(questionRowForPaper.get(replacements.get(q.id))));
  }

  const sessionMeta = db.prepare(`select id, name, status, start_at, end_at, result_visible_at, analysis_visible_at
    from exam_sessions where id = ?`);
  const readPaperSnapshot = db.prepare('select paper_snapshot from exam_sessions where id = ?');
  const readRosterSnapshot = db.prepare('select roster_snapshot from exam_sessions where id = ?');
  const attemptForStudent = db.prepare('select * from exam_attempts where session_id = ? and student_id = ?');
  const addExamAttempt = db.prepare(`insert into exam_attempts
    (id, session_id, student_id, status, entered_at, deadline_at) values (?, ?, ?, '作答中', ?, ?)`);
  const rosterCache = new Map();
  const paperCache = new Map();
  const questionRowForPaper = db.prepare('select * from questions where id = ?');
  const sessionCorrections = db.prepare(`select * from session_regrade_logs
    where session_id=? order by created_at, rowid`);

  function remember(cache, id, value) {
    cache.delete(id);
    if (cache.size === 32) cache.delete(cache.keys().next().value);
    cache.set(id, value);
    return value;
  }

  function rosterIds(s) {
    const hit = rosterCache.get(s.id);
    if (hit && (!s.roster_snapshot || hit.text === s.roster_snapshot)) return hit.ids;
    const text = s.roster_snapshot || readRosterSnapshot.get(s.id).roster_snapshot;
    const ids = new Set(JSON.parse(text).map(row => row.student_id));
    return remember(rosterCache, s.id, { text, ids }).ids;
  }

  function frozenPaper(s) {
    const id = s.session_id || s.id;
    const hit = paperCache.get(id);
    if (hit && (!s.paper_snapshot || hit.text === s.paper_snapshot)) return hit;
    const text = s.paper_snapshot || readPaperSnapshot.get(id).paper_snapshot;
    const snap = JSON.parse(text);
    const byId = new Map((snap.questions || []).map(q => [q.id, q]));
    const overrides = new Map(sessionCorrections.all(id).map(q => [q.question_id, q]));
    const questions = byId.size ? snap.questionIds.map(id => byId.get(id)).filter(Boolean)
      .map(q => correctedQuestion(q, overrides.get(q.id))) : null;
    return remember(paperCache, id, { text, snap, questions, overrides, idSet: new Set(snap.questionIds) });
  }

  function correctedQuestion(q, correction) {
    if (!correction) return q;
    return { ...q, answer: JSON.parse(correction.after_answer), explanations: {}, correctWhy: correction.explanation };
  }

  /* 老场次只有题号时沿用既有回查逻辑；新场次直接使用冻结题目。 */
  function paperQuestions(s) {
    const entry = frozenPaper(s);
    return entry.questions || entry.snap.questionIds.map(id => questionRowToObject(questionRowForPaper.get(id)))
      .filter(Boolean).map(q => correctedQuestion(q, entry.overrides.get(q.id)));
  }

  function regradeAvailability(session) {
    if (session.status === '草稿' || !visibilityOf(session).analysisVisible) return '请在本场成绩与解析开放且所有答卷锁定后重评。';
    if (!db.prepare(`select 1 from exam_attempts where session_id=? and status='已锁卷' limit 1`).get(session.id)) return '本场没有已交卷的答卷。';
    return null;
  }

  function planSessionRegrade(session, body) {
    const reason = regradeAvailability(session);
    if (reason) return { status: 409, error: reason };
    const questions = paperQuestions(session);
    const question = questions.find(q => q.id === body.questionId);
    if (!question) return { status: 404, error: '这道题不属于本场试卷' };
    const answer = core.normalizeAnswer(Array.isArray(body.answer) ? body.answer : []);
    const explanation = cleanWhy(String(body.explanation || '').trim()).slice(0, 500);
    if (!explanation || (question.type === 'multiple' ? answer.length < 2 : answer.length !== 1)
        || answer.some(id => !question.options.some(o => o.id === id))) {
      return { status: 400, error: '请选择符合题型的新标准答案，并填写更正说明' };
    }
    if (JSON.stringify(core.normalizeAnswer(question.answer)) === JSON.stringify(answer)) {
      return { status: 400, error: '新标准答案与当前答案相同' };
    }
    const plannedQuestions = questions.map(q => q.id === question.id
      ? { ...q, answer, explanations: {}, correctWhy: explanation } : q);
    const attempts = db.prepare(`select a.id, r.raw_score, r.report_score from exam_attempts a
      left join exam_reports r on r.attempt_id=a.id
      where a.session_id=? and a.status='已锁卷' order by a.id`).all(session.id);
    const rows = db.prepare(`select a.id as attempt_id, e.question_id, e.answer_json, e.revision
      from exam_attempts a join exam_answers e on e.attempt_id=a.id
      where a.session_id=? and a.status='已锁卷' order by a.id, e.question_id`).all(session.id);
    const answersByAttempt = new Map(attempts.map(a => [a.id, Object.create(null)]));
    for (const row of rows) answersByAttempt.get(row.attempt_id)[row.question_id] = JSON.parse(row.answer_json);
    const cap = Number(frozenPaper(session).snap.reportCap) || 120;
    const changes = attempts.map(a => ({
      id: a.id, oldRaw: a.raw_score, oldReport: a.report_score,
      grade: core.gradePaper(answersByAttempt.get(a.id), plannedQuestions, APP_DATA.typeScores, cap)
    }));
    const last = sessionCorrections.all(session.id).at(-1)?.id || '';
    const previewKey = createHash('sha256').update(JSON.stringify([
      session.id, session.paper_snapshot, last, question.id, answer, explanation, attempts, rows
    ])).digest('hex');
    return { question, answer, explanation, changes, summary: {
      previewKey, affected: changes.length,
      rawChanged: changes.filter(c => c.oldRaw !== c.grade.raw).length,
      reportChanged: changes.filter(c => c.oldReport !== c.grade.report).length,
      before: question.answer, after: answer
    } };
  }

  function examPaperPayload(s) {
    const entry = frozenPaper(s);
    if (entry.payload && entry.questions) return entry.payload;
    const snap = entry.snap;
    const questions = paperQuestions(s).map(q => {
      const { answer, explanations, correctWhy, ...studentQuestion } = q;
      /* 旧场次的冻结卷可能来自未清洗的题库，出卷前再兜底剔除一次私有字段。 */
      return { ...studentQuestion, options: publicOptions(studentQuestion.options) };
    });
    const caseIds = new Set(questions.map(q => q.caseId).filter(Boolean));
    const casePool = snap.cases || [...APP_DATA.cases, ...APP_DATA.standardCases];
    const payload = {
      sessionId: s.id,
      paper: {
        id: snap.id, version: snap.version, questionCount: snap.questionIds.length,
        totalScore: snap.totalScore, reportCap: snap.reportCap, typeCounts: snap.typeCounts
      },
      questions,
      cases: casePool.filter(c => caseIds.has(c.id))
    };
    if (entry.questions) entry.payload = payload;
    return payload;
  }

  function sendExamPaper(req, res, url, s) {
    const entry = frozenPaper(s);
    const payload = examPaperPayload(s);
    if (url.searchParams.get('clock') !== 'header') {
      return sendJson(req, res, 200, { ...payload, serverTime: nowIso() });
    }
    const raw = entry.raw || Buffer.from(JSON.stringify(payload));
    if (entry.questions) entry.raw = raw;
    const gzip = /(?:^|,)\s*gzip\s*(?:$|,|;\s*q=(?:1(?:\.0+)?|0\.\d*[1-9]\d*)\s*(?:,|$))/i
      .test(String(req.headers['accept-encoding'] || ''));
    const body = gzip ? entry.gzip || zlib.gzipSync(raw, { level: 4 }) : raw;
    if (gzip && entry.questions) entry.gzip = body;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'private, no-store',
      'X-Exam-Server-Time': nowIso(),
      Vary: 'Accept-Encoding',
      ...(gzip ? { 'Content-Encoding': 'gzip' } : {})
    });
    return res.end(body);
  }

  function recordWrongAnswers(studentId, answers, questions) {
    questions.forEach((q) => {
      const given = answers[q.id];
      if (!given || !given.length) return;
      const g = core.gradeQuestion(q, given, APP_DATA.typeScores);
      if (g.state === '正确') return;
      const dup = q.family
        ? db.prepare(`select 1 from wrong_records w join questions q2 on q2.id = w.question_id
            where w.student_id = ? and q2.family = ? and w.resolved = 0 limit 1`).get(studentId, q.family)
        : db.prepare('select 1 from wrong_records where student_id = ? and question_id = ? and resolved = 0')
            .get(studentId, q.id);
      if (dup) return;
      db.prepare(`insert into wrong_records (student_id, question_id, point_id, answer_json, question_snapshot, created_at, resolved)
        values (?, ?, ?, ?, ?, ?, 0)`)
        .run(studentId, q.id, q.pointId, JSON.stringify(given), JSON.stringify(core.questionReview(q)), nowIso());
    });
  }

  function releasedExamMistakes(studentId) {
    const attempts = db.prepare(
      "select a.id as attempt_id, a.session_id, s.paper_snapshot, s.result_visible_at, s.analysis_visible_at, s.end_at, a.locked_at " +
      "from exam_attempts a join exam_sessions s on s.id=a.session_id where a.student_id=? and a.status='已锁卷'"
    ).all(studentId);
    const mistakes = [];
    const saved = db.prepare('select question_id, answer_json from exam_answers where attempt_id=?');
    for (const attempt of attempts) {
      const visible = visibilityOf(attempt);
      if (!visible.resultVisible || !visible.analysisVisible) continue;
      const questions = new Map(paperQuestions(attempt).map(q => [q.id, q]));
      for (const row of saved.all(attempt.attempt_id)) {
        const q = questions.get(row.question_id);
        const answer = JSON.parse(row.answer_json);
        if (q && answer.length && core.gradeQuestion(q, answer).state === '错误') {
          mistakes.push({ ...core.questionReview(q), moduleId: q.moduleId, answer, createdAt: attempt.locked_at, resolved: 0 });
        }
      }
    }
    return mistakes;
  }

  /* 错题池与错题页同口径：只抽最近一次仍做错、且已开放解析的题。
     保留题型/模块/案例字段，供错题巩固按卷面顺序组卷、案例整组不拆。 */
  function wrongQuestionRows(studentId) {
    const ids = answerHistory(studentId, { filter: 'wrong', limit: Infinity }).items.map(q => q.id);
    if (!ids.length) return [];
    const open = new Map(db.prepare(`select id, type, module_id as moduleId, point_id as pointId, case_id as caseId
      from questions where status = '公开'`).all().map(q => [q.id, q]));
    return ids.map(id => open.get(id)).filter(Boolean);
  }

  /* 全部作答记录：专项练习、已交卷的个人模考、解析已公布的班级考试合并，同题保留最近一次。 */
  function answerHistory(studentId, { offset = 0, limit = 50, filter = 'all' } = {}) {
    const items = new Map();
    const push = (q, selected, state, at, source, earned, full) => {
      const prev = items.get(q.id);
      const next = {
        ...core.questionReview(q), caseMaterial: q.caseId ? [...APP_DATA.cases, ...APP_DATA.standardCases].find(c => c.id === q.caseId) : undefined,
        selected: core.normalizeAnswer(selected), state, at: at || nowIso(), source,
        earned: earned ?? (state === '正确' ? APP_DATA.typeScores[q.type] || 0 : 0),
        full: full ?? (APP_DATA.typeScores[q.type] || 0),
        attempts: prev ? prev.attempts + 1 : 1
      };
      if (!prev || String(next.at) >= String(prev.at)) items.set(q.id, next);
      else prev.attempts += 1;
    };
    const getRow = db.prepare('select * from questions where id = ?');
    db.prepare(`select pa.question_id, pa.answer_json, pa.state, pa.earned, pa.full, pa.updated_at, ps.mode, ps.id as session_id
      from practice_answers pa join practice_sessions ps on ps.id = pa.session_id
      where ps.student_id = ? and ps.status = '已结束'`).all(studentId).forEach((r) => {
      const row = getRow.get(r.question_id);
      if (!row) return;
      push(core.sessionQuestion(questionRowToObject(row), r.session_id), JSON.parse(r.answer_json), r.state, r.updated_at,
        r.mode === 'wrong' ? '错题专项练习' : '专项练习', r.earned, r.full);
    });
    db.prepare(`select ma.question_id, ma.answer_json, ma.updated_at, ms.id as session_id
      from mock_answers ma join mock_sessions ms on ms.id = ma.session_id
      where ms.student_id = ? and ms.status in ('已锁卷', '已评分')`).all(studentId).forEach((r) => {
      const row = getRow.get(r.question_id);
      if (!row) return;
      const q = core.sessionQuestion(questionRowToObject(row), r.session_id);
      const selected = JSON.parse(r.answer_json);
      const graded = core.gradeQuestion(q, selected, APP_DATA.typeScores);
      push(q, selected, graded.state, r.updated_at, '个人整卷模考', graded.earned, graded.full);
    });
    const attempts = db.prepare(`select a.id, a.session_id, a.locked_at, s.paper_snapshot, s.result_visible_at, s.analysis_visible_at, s.end_at
      from exam_attempts a join exam_sessions s on s.id = a.session_id
      where a.student_id = ? and a.status = '已锁卷'`).all(studentId);
    const saved = db.prepare('select question_id, answer_json, updated_at from exam_answers where attempt_id = ?');
    attempts.forEach((attempt) => {
      if (!visibilityOf(attempt).analysisVisible) return;
      const questions = new Map(paperQuestions(attempt).map((q) => [q.id, q]));
      saved.all(attempt.id).forEach((r) => {
        const q = questions.get(r.question_id);
        if (!q) return;
        const selected = JSON.parse(r.answer_json);
        const graded = core.gradeQuestion(q, selected, APP_DATA.typeScores);
        push(q, selected, graded.state, r.updated_at, '班级考试', graded.earned, graded.full);
      });
    });
    const list = [...items.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.id.localeCompare(b.id));
    const matching = filter === 'all' ? list : list.filter(q => q.state === (filter === 'wrong' ? '错误' : '正确'));
    return {
      items: matching.slice(offset, offset + limit), total: list.length, matching: matching.length,
      nextOffset: offset + limit < matching.length ? offset + limit : null,
      wrong: list.filter((q) => q.state === '错误').length,
      correct: list.filter((q) => q.state === '正确').length
    };
  }

  /* 服务端锁卷：评分、回执与终态在同一次处理中完成。 */
  const UPSERT_EXAM_ANSWER = `insert into exam_answers (attempt_id, question_id, answer_json, revision, updated_at)
    values (?, ?, ?, ?, ?)
    on conflict(attempt_id, question_id) do update set
      answer_json = excluded.answer_json, revision = excluded.revision, updated_at = excluded.updated_at`;

  const examWriteQueue = [];
  let examWriteTimer = null;
  const currentAttempt = db.prepare('select * from exam_attempts where id = ?');
  const getExamAnswer = db.prepare('select revision, answer_json from exam_answers where attempt_id = ? and question_id = ?');
  const upsertExamAnswer = db.prepare(UPSERT_EXAM_ANSWER);
  const moveExamCursor = db.prepare('update exam_attempts set cursor = ?, navigation_revision = ? where id = ?');

  function questionIdsFor(sessionId) {
    return frozenPaper({ id: sessionId }).snap.questionIds;
  }

  function drainExamWrites() {
    examWriteTimer = null;
    // 深队列才扩大批次；低流量保留短窗口，不让一次事务长期占住事件循环。
    const batch = examWriteQueue.splice(0, examWriteQueue.length >= 96 ? 64 : 32);
    if (!batch.length) return;
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const job of batch) {
        db.exec('SAVEPOINT exam_request');
        try {
          job.result = job.write();
          db.exec('RELEASE exam_request');
        } catch (err) {
          db.exec('ROLLBACK TO exam_request');
          db.exec('RELEASE exam_request');
          job.error = err;
        }
      }
      db.exec('COMMIT');
      for (const job of batch) {
        if (job.error) job.reject(job.error);
        else job.resolve(job.result);
      }
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* 开启事务失败时没有可回滚内容。 */ }
      for (const job of batch) job.reject(err);
    }
    if (examWriteQueue.length) {
      examWriteTimer = examWriteQueue.length >= 32
        ? setImmediate(drainExamWrites) : setTimeout(drainExamWrites, 3);
    }
  }

  function durableExamWrite(write) {
    // 同一小批请求共用一次磁盘提交；提交完成前不会答复任何一人。
    return new Promise((resolve, reject) => {
      examWriteQueue.push({ write, resolve, reject });
      if (!examWriteTimer) examWriteTimer = setTimeout(drainExamWrites, 3);
    });
  }

  function examWriteFailure(a) {
    if (a.status !== '作答中') return { error: '答卷已锁定，后续作答不会计入', closed: true };
    if (Date.now() >= Date.parse(a.deadline_at)) return { error: '已过本场截止时间', closed: true };
    return null;
  }

  function saveExamItems(attemptId, ids, items, opts = {}) {
    const merged = new Map(items.map(item => [item?.questionId, item]));
    const results = [];
    const savedAt = nowIso();
    for (const [questionId, item] of merged) {
      if (typeof questionId !== 'string' || !ids.has(questionId) || !Array.isArray(item?.answer)) {
        results.push({ questionId, ok: false, error: '题目或答案格式无效' });
        continue;
      }
      const current = getExamAnswer.get(attemptId, questionId);
      const expected = (current?.revision || 0) + 1;
      const answer = core.normalizeAnswer(item.answer);
      /* 交卷时携带的最终答案以客户端为准：此前未确认的批次可能仍带着旧修订号，
         若继续做乐观锁校验会把考生最后的作答丢掉。 */
      if (!opts.force && item.revision !== undefined && Number(item.revision) !== expected) {
        const serverAnswer = current ? JSON.parse(current.answer_json) : [];
        if (current && JSON.stringify(answer) === JSON.stringify(serverAnswer)) {
          // 回包丢失后的重试复用既有记录，不以多次提交推进修订号。
          results.push({ questionId, ok: true, revision: current.revision, answer });
        } else {
          results.push({ questionId, ok: false, error: '修订号冲突', serverRevision: expected, serverAnswer });
        }
        continue;
      }
      upsertExamAnswer.run(attemptId, questionId, JSON.stringify(answer), expected, savedAt);
      results.push({ questionId, ok: true, revision: expected, answer });
    }
    const saved = results.filter(row => row.ok).length;
    return { results, savedAt, saved, failed: results.length - saved };
  }

  const lockedAnswerRows = db.prepare('select question_id, answer_json from exam_answers where attempt_id = ?');
  const savedReport = db.prepare('select * from exam_reports where attempt_id = ?');
  const reservedSubmitKey = db.prepare('select 1 from exam_attempts where submit_key = ?');
  const markExamLocked = db.prepare(`update exam_attempts set status = '已锁卷',
    receipt_no = ?, locked_at = ?, submit_key = coalesce(?, submit_key) where id = ?`);
  const saveExamReport = db.prepare(`insert or replace into exam_reports
    (attempt_id, raw_score, report_score, full_score, module_stats, wrong_count, unanswered, created_at)
    values (?, ?, ?, ?, ?, ?, ?, ?)`);

  function confirmedDraftIds(answers, drafts) {
    return (Array.isArray(drafts) ? drafts.slice(0, 135) : [])
      .filter(item => typeof item?.questionId === 'string' && Object.hasOwn(answers, item.questionId)
        && Array.isArray(item.answer)
        && JSON.stringify(answers[item.questionId]) === JSON.stringify(core.normalizeAnswer(item.answer)))
      .map(item => item.questionId);
  }

  function examReceipt(a, session, committed, drafts) {
    const visibility = visibilityOf(session);
    const answers = committed?.answers || Object.fromEntries(
      lockedAnswerRows.all(a.id).map(row => [row.question_id, JSON.parse(row.answer_json)])
    );
    const row = visibility.resultVisible && !committed ? savedReport.get(a.id) : null;
    const graded = visibility.resultVisible ? committed?.graded : null;
    return {
      duplicate: !committed, attemptId: a.id, receiptNo: a.receipt_no, lockedAt: a.locked_at, submittedAt: a.locked_at,
      status: a.status, auto: Date.parse(a.locked_at) >= Date.parse(a.deadline_at), visibility,
      answeredCount: Object.values(answers).filter(answer => answer.length > 0).length,
      confirmedDrafts: confirmedDraftIds(answers, drafts),
      report: graded || row ? {
        raw: graded?.raw ?? row?.raw_score, reportScore: graded?.report ?? row?.report_score,
        full: graded?.full ?? row?.full_score,
        moduleStats: visibility.analysisVisible ? graded?.moduleStats ?? JSON.parse(row.module_stats) : null,
        wrongCount: visibility.analysisVisible ? graded?.wrong.length ?? row.wrong_count : null,
        unanswered: visibility.analysisVisible ? graded?.unanswered ?? row.unanswered : null
      } : null
    };
  }

  /* 在调用方的持久事务内写终态、回执与成绩。磁盘提交成功以后才可返回回执。 */
  function storeLockedAttempt(a, s, at, submitKey) {
    const fresh = currentAttempt.get(a.id);
    if (!fresh || fresh.status !== '作答中') return { attempt: fresh, committed: null };
    const answers = Object.fromEntries(lockedAnswerRows.all(a.id).map(row => [row.question_id, JSON.parse(row.answer_json)]));
    const graded = core.gradePaper(answers, paperQuestions(s), APP_DATA.typeScores,
      Number(frozenPaper(s).snap.reportCap) || 120);
    const receipt = uid('RCP');
    while (submitKey && reservedSubmitKey.get(submitKey)) submitKey = uid('SUB');
    markExamLocked.run(receipt, at, submitKey || null, a.id);
    saveExamReport.run(a.id, graded.raw, graded.report, graded.full, JSON.stringify(graded.moduleStats),
      graded.wrong.length, graded.unanswered, at);
    return {
      attempt: { ...fresh, status: '已锁卷', receipt_no: receipt, locked_at: at },
      committed: { graded, answers }
    };
  }

  function lockExamAttempts(attempts, at) {
    let count = 0;
    const sessions = new Map();
    // 自动或人工收卷也分批提交，避免逐人触发一次磁盘同步。
    for (let i = 0; i < attempts.length; i += 32) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const a of attempts.slice(i, i + 32)) {
          if (!sessions.has(a.session_id)) sessions.set(a.session_id, sessionMeta.get(a.session_id));
          const session = sessions.get(a.session_id);
          if (session && storeLockedAttempt(a, session, at, null).committed) count++;
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
    return count;
  }

  const mockSession = db.prepare('select * from mock_sessions where id = ?');
  const mockAnswerRows = db.prepare('select question_id, answer_json from mock_answers where session_id = ?');
  const mockAnswer = db.prepare('select revision, answer_json from mock_answers where session_id = ? and question_id = ?');
  const putMockAnswer = db.prepare(`insert into mock_answers (session_id, question_id, answer_json, revision, updated_at)
    values (?, ?, ?, ?, ?) on conflict(session_id, question_id) do update set
    answer_json = excluded.answer_json, revision = excluded.revision, updated_at = excluded.updated_at`);
  const mockAnswersFor = id => Object.fromEntries(mockAnswerRows.all(id)
    .map(row => [row.question_id, JSON.parse(row.answer_json)]));
  const mockQuestionsFor = s => JSON.parse(s.question_ids)
    .map(id => core.sessionQuestion(questionRowToObject(questionRowForPaper.get(id)), s.id));

  function applyMockDrafts(s, drafts, questions, at) {
    const byId = new Map(questions.map(q => [q.id, q]));
    const ready = new Map();
    for (const item of drafts) {
      const q = byId.get(item?.questionId);
      if (!q || !Array.isArray(item.answer)) return false;
      const answer = core.normalizeAnswer(item.answer);
      if ((q.type !== 'multiple' && answer.length > 1) || answer.some(id => !q.options.some(o => o.id === id))) return false;
      ready.set(q.id, answer);
    }
    for (const [id, answer] of ready) {
      const saved = mockAnswer.get(s.id, id);
      const encoded = JSON.stringify(answer);
      if (saved?.answer_json !== encoded) putMockAnswer.run(s.id, id, encoded, (saved?.revision || 0) + 1, at);
    }
    return true;
  }

  /* 由调用方持久提交事务；待传答案、终态与成绩要么同时写入，要么一起回滚。 */
  function storeLockedMock(s, at, submitKey = null, questions = mockQuestionsFor(s)) {
    const answers = mockAnswersFor(s.id);
    const graded = core.gradePaper(answers, questions, APP_DATA.typeScores, APP_DATA.paper.reportCap);
    recordWrongAnswers(s.student_id, answers, questions);
    const receiptNo = uid('RCP');
    db.prepare('update mock_sessions set status = ?, receipt_no = ?, locked_at = ?, submit_key = ? where id = ?')
      .run(submitKey ? '已评分' : '已锁卷', receiptNo, at, submitKey, s.id);
    db.prepare(`insert or replace into mock_reports
      (session_id, raw_score, report_score, full_score, module_stats, wrong_count, unanswered, created_at)
      values (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(s.id, graded.raw, graded.report, graded.full, JSON.stringify(graded.moduleStats),
        graded.wrong.length, graded.unanswered, at);
    return { answers, receiptNo, report: {
      raw: graded.raw, full: graded.full, reportScore: graded.report,
      moduleStats: graded.moduleStats, wrongCount: graded.wrong.length, unanswered: graded.unanswered
    } };
  }

  function submitMock(id, body) {
    const drafts = body.drafts ?? [];
    if (!Array.isArray(drafts) || drafts.length > 135) return { status: 400, body: { error: '待传答案格式不正确' } };
    const clientKey = typeof body.submitKey === 'string' && body.submitKey ? body.submitKey.slice(0, 256) : uid('SUB');
    const key = createHash('sha256').update(id + '\0' + clientKey).digest('hex');
    const confirmed = answers => ({
      answeredCount: Object.values(answers).filter(a => a.length).length,
      confirmedDrafts: confirmedDraftIds(answers, drafts)
    });
    return durableExamWrite(() => {
      const current = mockSession.get(id);
      if (current.status !== '作答中') {
        // 兼容旧版已经保存的提交键，以及没有提交键的自动收卷。
        if (current.submit_key && current.submit_key !== key && current.submit_key !== clientKey) {
          return { status: 409, body: { error: '答卷已锁定，提交键不匹配' } };
        }
        const row = db.prepare('select * from mock_reports where session_id = ?').get(id);
        return { status: 200, body: {
          duplicate: true, sessionId: id, receiptNo: current.receipt_no, lockedAt: current.locked_at,
          ...confirmed(mockAnswersFor(id)),
          report: row ? { raw: row.raw_score, reportScore: row.report_score, full: row.full_score,
            moduleStats: JSON.parse(row.module_stats), wrongCount: row.wrong_count, unanswered: row.unanswered } : null
        } };
      }
      const remaining = Date.parse(current.deadline_at) - Date.now();
      if (body.automatic === true && remaining > 0) {
        return { status: 425, body: { retryInMs: remaining, error: '服务器截止时间未到' } };
      }
      const questions = mockQuestionsFor(current);
      const at = nowIso();
      if (!applyMockDrafts(current, drafts, questions, at)) {
        return { status: 400, body: { error: '待传答案不属于本卷或选项无效，暂未交卷' } };
      }
      const { answers, receiptNo, report } = storeLockedMock(current, at, key, questions);
      return { status: 200, body: { duplicate: false, sessionId: id, receiptNo, submittedAt: at,
        auto: remaining <= 0, ...confirmed(answers), ...report } };
    });
  }

  /* 到期扫描：关闭浏览器也能收卷；服务启动后补扫。 */
  function sweepDue() {
    const stamp = nowIso();
    const dueAttempts = db.prepare("select * from exam_attempts where status = '作答中' and deadline_at <= ?").all(stamp);
    const attempts = lockExamAttempts(dueAttempts, stamp);
    const dueMocks = db.prepare("select * from mock_sessions where status = '作答中' and deadline_at <= ?").all(stamp);
    for (let i = 0; i < dueMocks.length; i += 32) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of dueMocks.slice(i, i + 32)) storeLockedMock(s, stamp);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
    return { attempts, mocks: dueMocks.length };
  }

  const logSuccessfulLogin = db.prepare(`update users set password_hash = ?, failed_attempts = 0,
    last_login_at = ?, last_login_device = ? where id = ?`);
  const addLoginSession = db.prepare(`insert into auth_sessions (token, user_id, role, device_id, device_label, created_at, expires_at)
    values (?, ?, ?, ?, ?, ?, ?)`);
  const activeDeviceSessions = db.prepare(`select device_id, device_label, created_at
    from auth_sessions where user_id = ? and revoked = 0 and expires_at > ? order by created_at desc`);
  const authTakeoverLog = db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
    values (?, ?, ?, ?, ?, ?)`);
  /* 同一账号在另一台设备仍有有效会话时，登录页需要展示设备与时间供用户确认接管。 */
  const activeDeviceConflicts = (userId, deviceId, at) => {
    const rows = activeDeviceSessions.all(userId, at)
      .filter((row) => String(row.device_id || '') !== String(deviceId || ''));
    return {
      total: rows.length,
      more: Math.max(0, rows.length - 5),
      items: rows.slice(0, 5).map((row) => ({
        deviceId: row.device_id || '',
        deviceLabel: row.device_label || (row.device_id ? '设备 ' + String(row.device_id).slice(-4) : '未知设备'),
        loginAt: row.created_at
      }))
    };
  };
  const examAnswerGroups = db.prepare(`select ea.question_id, ea.answer_json, count(*) as n
    from exam_attempts a join exam_answers ea on ea.attempt_id = a.id
    where a.session_id = ? group by ea.question_id, ea.answer_json`);
  function examItemTotals(session) {
    const questions = paperQuestions(session);
    const byId = new Map(questions.map(q => [q.id, { q, answered: 0, correct: 0, earned: 0,
      full: core.gradeQuestion(q, [], APP_DATA.typeScores).full }]));
    for (const row of examAnswerGroups.iterate(session.id)) {
      const stats = byId.get(row.question_id);
      if (!stats) continue;
      const grade = core.gradeQuestion(stats.q, JSON.parse(row.answer_json), APP_DATA.typeScores);
      if (grade.state !== '未答') stats.answered += row.n;
      if (grade.state === '正确') stats.correct += row.n;
      stats.earned += grade.earned * row.n;
    }
    return byId.values();
  }

  /* ═══════════════════════ 后台实时监测（免登录只读） ═══════════════════════ */
  /* 给 /monitor.html 使用：三个只读接口，不提供任何写入口。
     访问门槛是链接自带的 32 位 key，裸调用返回 401 且不下发任何字段，
     因此监测链接被转发时，只知道域名也拿不到数据。
     未设置环境变量时，监测接口保持关闭。 */
  const MONITOR_KEY = process.env.MONITOR_KEY || '';
  const monitorKeyOk = (given) => {
    if (!MONITOR_KEY) return false;
    const a = Buffer.from(String(given || ''));
    const b = Buffer.from(MONITOR_KEY);
    return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  };
  const monitorCache = new Map();
  const MONITOR_TTL = 3000;
  const monitorCached = (key, ttl, build) => {
    const hit = monitorCache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.body;
    const body = build();
    monitorCache.set(key, { at: Date.now(), body });
    if (monitorCache.size > 40) {
      for (const [k, v] of monitorCache) if (Date.now() - v.at > 120000) monitorCache.delete(k);
    }
    return body;
  };
  const monitorJson = (text, fallback) => {
    try { return JSON.parse(text) ?? fallback; } catch { return fallback; }
  };
  const monitorModuleName = (id) => APP_DATA.moduleById(id)?.name || '未分类';
  const monitorPointName = (id) => APP_DATA.pointById(id)?.title || '';
  const MONITOR_TYPE_LABEL = { single: '单选题', multiple: '多选题', judgment: '判断题', case: '案例分析题' };
  /* 分数按得分率分档，满分不同的场次可以直接横向比较。 */
  const MONITOR_BANDS = [
    { label: '90% 及以上', min: 0.9, max: Infinity },
    { label: '80%–89%', min: 0.8, max: 0.9 },
    { label: '70%–79%', min: 0.7, max: 0.8 },
    { label: '60%–69%', min: 0.6, max: 0.7 },
    { label: '60% 以下', min: -Infinity, max: 0.6 }
  ];
  const monitorPct = (part, total) => (total > 0 ? Math.round((part / total) * 1000) / 10 : 0);

  /* 一次扫表后在内存分组：接口每几秒被调用一次，不能对每个场次做 N+1 查询。 */
  function monitorLoadContext() {
    const sessions = db.prepare(`select id, name, class_id, college, status, start_at, end_at, created_at,
        published_at, result_visible_at, analysis_visible_at, roster_snapshot, created_by
      from exam_sessions order by start_at desc`).all();
    const attempts = db.prepare(`select id, session_id, student_id, status, entered_at, deadline_at,
        locked_at, extra_minutes, receipt_no from exam_attempts`).all();
    const bySession = new Map();
    for (const a of attempts) {
      if (!bySession.has(a.session_id)) bySession.set(a.session_id, []);
      bySession.get(a.session_id).push(a);
    }
    const anomaliesBySession = new Map();
    for (const x of db.prepare(`select id, session_id, student_id, type, reason, operator, created_at, resolved
        from exam_anomalies order by created_at desc`).all()) {
      if (!anomaliesBySession.has(x.session_id)) anomaliesBySession.set(x.session_id, []);
      anomaliesBySession.get(x.session_id).push(x);
    }
    return {
      now: Date.now(),
      sessions,
      bySession,
      anomaliesBySession,
      answerAgg: new Map(db.prepare(`select attempt_id, count(*) as answered, max(updated_at) as last_at
        from exam_answers group by attempt_id`).all().map(r => [r.attempt_id, r])),
      reports: new Map(db.prepare('select * from exam_reports').all().map(r => [r.attempt_id, r])),
      classes: new Map(db.prepare('select id, name, college from classes').all().map(c => [c.id, c]))
    };
  }

  const monitorTotalQuestions = (sessionId) => {
    try { return frozenPaper({ id: sessionId }).idSet.size; } catch { return 0; }
  };

  /* 单场汇总：人数口径、作答进度、已出分答卷的平均分与及格率。不下发学生明细。 */
  function monitorSessionSummary(session, ctx) {
    const { now, bySession, answerAgg, reports } = ctx;
    const roster = monitorJson(session.roster_snapshot, []);
    const attempts = bySession.get(session.id) || [];
    const attemptByStudent = new Map(attempts.map(a => [a.student_id, a]));
    const totalQuestions = monitorTotalQuestions(session.id);
    const startMs = Date.parse(session.start_at) || 0;
    const endMs = Date.parse(session.end_at) || 0;
    const closed = ['已收卷', '已发布成绩'].includes(session.status) || now >= endMs;
    const counts = { roster: roster.length, entered: attempts.length, taking: 0, submitted: 0, absent: 0, waiting: 0, overdue: 0, offline: 0 };
    let progressSum = 0;
    for (const m of roster) {
      const a = attemptByStudent.get(m.student_id);
      if (!a) {
        if (closed) counts.absent++;
        else counts.waiting++;
        continue;
      }
      if (a.locked_at || a.status !== '作答中') { counts.submitted++; continue; }
      if (now >= Date.parse(a.deadline_at)) { counts.overdue++; continue; }
      counts.taking++;
      progressSum += monitorPct(answerAgg.get(a.id)?.answered || 0, totalQuestions);
    }
    /* 断线是推断：在考且 3 分钟没有任何作答写入，标「疑似断线」交给巡考确认。 */
    for (const a of attempts) {
      if (a.status !== '作答中' || a.locked_at) continue;
      if (now >= Date.parse(a.deadline_at)) continue;
      const last = answerAgg.get(a.id)?.last_at || a.entered_at;
      if (last && now - Date.parse(last) > 180000) counts.offline++;
    }
    const scored = attempts.map(a => reports.get(a.id)).filter(Boolean);
    const pcts = scored.map(r => (r.full_score > 0 ? r.report_score / r.full_score : 0));
    const cls = ctx.classes.get(session.class_id);
    return {
      id: session.id, name: session.name,
      className: cls?.name || '', college: session.college || cls?.college || '',
      status: session.status, phase: progressOf(session, counts.taking > 0),
      startAt: session.start_at, endAt: session.end_at, createdAt: session.created_at,
      totalQuestions,
      counts: { ...counts, avgProgressPct: counts.taking ? Math.round(progressSum / counts.taking) : 0 },
      scored: scored.length,
      avgPct: scored.length ? Math.round(pcts.reduce((n, p) => n + p, 0) / scored.length * 1000) / 10 : null,
      passRate: scored.length ? Math.round(pcts.filter(p => p >= 0.6).length / scored.length * 1000) / 10 : null,
      anomalies: (ctx.anomaliesBySession.get(session.id) || []).slice(0, 12).map(x => ({
        id: x.id, type: x.type, reason: x.reason, operator: x.operator,
        createdAt: x.created_at, resolved: !!x.resolved
      }))
    };
  }

  /* 概览快照：实时场次 + 成绩分布 + 题库分布 + 账号活跃。响应控制在 100 KB 量级。 */
  function monitorSnapshotBody() {
    const ctx = monitorLoadContext();
    const now = ctx.now;
    const day = new Date(now).toISOString().slice(0, 10);
    const weekAgo = new Date(now - 6 * 86400000).toISOString().slice(0, 10);

    /* 取最近 8 个非草稿场次：进行中的排前面，已收卷的作为对照，保证实时区永远有内容可看。 */
    const sessions = ctx.sessions
      .filter(s => s.status !== '草稿')
      .slice(0, 8)
      .map(s => monitorSessionSummary(s, ctx))
      .sort((a, b) => {
        const rank = (x) => (['进行中', '补时中', '候场'].includes(x.phase) ? 0 : 1);
        return rank(a) - rank(b) || Date.parse(b.startAt) - Date.parse(a.startAt);
      });

    const totals = sessions.filter(s => ['候场', '进行中', '补时中'].includes(s.phase)).reduce((t, s) => ({
      taking: t.taking + s.counts.taking,
      submitted: t.submitted + s.counts.submitted,
      absent: t.absent + s.counts.absent,
      waiting: t.waiting + s.counts.waiting,
      offline: t.offline + s.counts.offline,
      overdue: t.overdue + s.counts.overdue,
      openSessions: t.openSessions + (['候场', '进行中', '补时中'].includes(s.phase) ? 1 : 0)
    }), { taking: 0, submitted: 0, absent: 0, waiting: 0, offline: 0, overdue: 0, openSessions: 0 });

    /* 成绩：以已锁卷的 exam_reports 为准，避免把进行中的半成品算进分布。 */
    const studentInfo = new Map();
    db.prepare(`select cm.student_id, max(c.college) as college, max(c.name) as class_name
      from class_members cm join classes c on c.id = cm.class_id group by cm.student_id`).all()
      .forEach(r => studentInfo.set(r.student_id, r));
    const scored = db.prepare(`select r.attempt_id, r.report_score, r.full_score, r.wrong_count, r.unanswered,
        a.session_id, a.student_id, s.name as session_name, s.college as session_college
      from exam_reports r join exam_attempts a on a.id = r.attempt_id
      join exam_sessions s on s.id = a.session_id`).all();
    const scoredPct = scored.map(r => ({
      ...r, pct: r.full_score > 0 ? (r.report_score / r.full_score) * 100 : 0,
      college: r.session_college || studentInfo.get(r.student_id)?.college || '未归类',
      className: studentInfo.get(r.student_id)?.class_name || ''
    }));
    const avg = (arr) => (arr.length ? Math.round(arr.reduce((n, x) => n + x, 0) / arr.length * 10) / 10 : null);
    const groupBy = (rows, keyFn) => {
      const map = new Map();
      rows.forEach(r => {
        const k = keyFn(r) || '未归类';
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(r);
      });
      return [...map.entries()].map(([label, list]) => ({
        label, count: list.length,
        avgPct: avg(list.map(r => r.pct)),
        passRate: Math.round(list.filter(r => r.pct >= 60).length / list.length * 1000) / 10,
        maxPct: Math.round(Math.max(...list.map(r => r.pct)) * 10) / 10,
        minPct: Math.round(Math.min(...list.map(r => r.pct)) * 10) / 10
      })).sort((a, b) => (b.avgPct ?? 0) - (a.avgPct ?? 0));
    };
    const trend = (() => {
      const map = new Map();
      scoredPct.forEach(r => {
        const key = String(r.session_name || '未命名场次');
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(r.pct);
      });
      return [...map.entries()].map(([label, list]) => ({
        label, count: list.length, avgPct: avg(list)
      })).sort((a, b) => b.count - a.count).slice(0, 8);
    })();

    const bankByType = db.prepare(`select type, count(*) as n from questions where status = '公开' group by type`).all()
      .map(r => ({ type: r.type, label: MONITOR_TYPE_LABEL[r.type] || r.type, count: r.n }))
      .sort((a, b) => b.count - a.count);
    const bankByModule = db.prepare(`select module_id, count(*) as n from questions where status = '公开' group by module_id`).all()
      .map(r => ({ moduleId: r.module_id, label: monitorModuleName(r.module_id), count: r.n }))
      .sort((a, b) => b.count - a.count);
    const bankTotal = db.prepare(`select count(*) as n from questions`).get()?.n || 0;
    const bankPublic = db.prepare(`select count(*) as n from questions where status = '公开'`).get()?.n || 0;
    const usedQuestions = db.prepare(`select count(distinct question_id) as n from exam_answers`).get()?.n || 0;

    const roles = db.prepare(`select role, count(*) as n from users where deleted_at is null group by role`).all();
    const roleCount = (name) => roles.find(r => r.role === name)?.n || 0;
    const activeToday = db.prepare(`select count(distinct user_id) as n from user_usage where day = ?`).get(day)?.n || 0;
    const activeWeek = db.prepare(`select count(distinct user_id) as n from user_usage where day >= ?`).get(weekAgo)?.n || 0;
    const secondsToday = db.prepare(`select coalesce(sum(seconds), 0) as n from user_usage where day = ?`).get(day)?.n || 0;
    const recentLogins = db.prepare(`select s.user_id, coalesce(u.name, s.user_id) as name, s.role,
        s.device_label, s.created_at from auth_sessions s left join users u on u.id = s.user_id
      where s.revoked = 0 order by s.created_at desc limit 15`).all()
      .map(r => ({ userId: r.user_id, name: r.name, role: r.role, device: r.device_label || '未知设备', at: r.created_at }));
    const failed = db.prepare(`select id, name, role, failed_attempts, last_login_at from users
      where deleted_at is null and failed_attempts > 0 order by failed_attempts desc limit 10`).all();
    const colleges = db.prepare(`select coalesce(c.college, '未归类') as college, count(distinct cm.student_id) as students,
        count(distinct c.id) as classes from classes c left join class_members cm on cm.class_id = c.id
      group by coalesce(c.college, '未归类') order by students desc`).all();

    return {
      generatedAt: new Date(now).toISOString(),
      version: VERSION,
      live: { totals, sessions },
      scores: {
        total: scored.length,
        overall: {
          avgPct: avg(scoredPct.map(r => r.pct)),
          maxPct: scoredPct.length ? Math.round(Math.max(...scoredPct.map(r => r.pct)) * 10) / 10 : null,
          minPct: scoredPct.length ? Math.round(Math.min(...scoredPct.map(r => r.pct)) * 10) / 10 : null,
          passRate: scoredPct.length ? Math.round(scoredPct.filter(r => r.pct >= 60).length / scoredPct.length * 1000) / 10 : null,
          avgWrong: avg(scoredPct.map(r => r.wrong_count)),
          avgUnanswered: avg(scoredPct.map(r => r.unanswered))
        },
        bands: MONITOR_BANDS.map(b => ({
          label: b.label,
          count: scoredPct.filter(r => r.pct >= b.min * 100 && r.pct < b.max * 100).length
        })),
        byCollege: groupBy(scoredPct, r => r.college),
        byClass: groupBy(scoredPct, r => r.className),
        bySession: trend
      },
      bank: {
        total: bankTotal, public: bankPublic, used: usedQuestions, neverUsed: Math.max(0, bankPublic - usedQuestions),
        byType: bankByType, byModule: bankByModule
      },
      accounts: {
        students: roleCount('student'), teachers: roleCount('teacher'), admins: roleCount('admin'),
        classes: db.prepare('select count(*) as n from classes').get()?.n || 0,
        colleges,
        activeToday, activeWeek,
        minutesToday: Math.round(secondsToday / 60),
        recentLogins, failed
      }
    };
  }

  /* 单场明细：逐人进度与剩余时间、本场逐题正确率。按需请求，不参与主轮询。 */
  function monitorSessionDetail(sessionId) {
    const ctx = monitorLoadContext();
    const session = ctx.sessions.find(s => s.id === sessionId);
    if (!session) return null;
    const now = ctx.now;
    const roster = monitorJson(session.roster_snapshot, []);
    const attempts = ctx.bySession.get(session.id) || [];
    const attemptByStudent = new Map(attempts.map(a => [a.student_id, a]));
    const questions = (() => { try { return paperQuestions({ id: session.id }); } catch { return []; } })();
    const questionById = new Map(questions.map(q => [q.id, q]));
    const totalQuestions = questions.length || monitorTotalQuestions(session.id);
    const fullScore = questions.reduce((n, q) => n + (APP_DATA.typeScores?.[q.type] || 0), 0);

    const itemStats = new Map(questions.map(q => [q.id, {
      questionId: q.id, type: q.type, typeLabel: MONITOR_TYPE_LABEL[q.type] || q.type,
      module: monitorModuleName(q.moduleId), point: monitorPointName(q.pointId),
      answered: 0, correct: 0
    }]));
    const answersByAttempt = new Map();
    const rows = db.prepare(`select ea.attempt_id, ea.question_id, ea.answer_json
      from exam_answers ea join exam_attempts a on a.id = ea.attempt_id where a.session_id = ?`).all(session.id);
    for (const row of rows) {
      if (!answersByAttempt.has(row.attempt_id)) answersByAttempt.set(row.attempt_id, new Map());
      const given = monitorJson(row.answer_json, []);
      answersByAttempt.get(row.attempt_id).set(row.question_id, given);
      const stat = itemStats.get(row.question_id);
      const q = questionById.get(row.question_id);
      if (!stat || !q) continue;
      stat.answered++;
      try {
        if (core.gradeQuestion(q, given, APP_DATA.typeScores).state === '正确') stat.correct++;
      } catch { /* 单题判分异常不影响整场明细 */ }
    }

    const students = roster.map(m => {
      const a = attemptByStudent.get(m.student_id);
      const agg = a ? ctx.answerAgg.get(a.id) : null;
      const map = a ? answersByAttempt.get(a.id) : null;
      let earned = 0, correct = 0, answered = 0;
      if (map) {
        for (const [qid, given] of map) {
          const q = questionById.get(qid);
          if (!q) continue;
          answered++;
          try {
            const g = core.gradeQuestion(q, given, APP_DATA.typeScores);
            if (g.state === '正确') { correct++; earned += g.earned; }
          } catch { /* 同上 */ }
        }
      }
      let state;
      if (a && (a.locked_at || a.status !== '作答中')) state = '已交卷';
      else if (a && now >= Date.parse(a.deadline_at)) state = '超时未交';
      else if (a) state = '在考';
      else if (session.status === '已发布候场' && now < Date.parse(session.start_at)) state = '候场';
      else if (['已收卷', '已发布成绩'].includes(session.status) || now >= Date.parse(session.end_at)) state = '缺考';
      else state = '未入场';
      const last = agg?.last_at && (!a?.entered_at || agg.last_at > a.entered_at)
        ? agg.last_at : (a?.entered_at || null);
      const idleSec = state === '在考' && last ? Math.max(0, Math.round((now - Date.parse(last)) / 1000)) : null;
      const report = a ? ctx.reports.get(a.id) : null;
      return {
        studentId: m.student_id, name: m.name || m.student_id, studentNo: m.student_no || '',
        state, answered, totalQuestions, correct,
        progressPct: monitorPct(answered, totalQuestions),
        score: report ? report.report_score : null,
        fullScore: report ? report.full_score : (fullScore || null),
        earned, remainingSec: a ? Math.max(0, Math.round((Date.parse(a.deadline_at) - now) / 1000)) : 0,
        extraMinutes: a?.extra_minutes || 0,
        enteredAt: a?.entered_at || null, lastActiveAt: last, idleSec,
        suspectOffline: !!(idleSec !== null && idleSec > 180)
      };
    });

    return {
      generatedAt: new Date(now).toISOString(),
      session: monitorSessionSummary(session, ctx),
      students,
      items: [...itemStats.values()].map(s => ({
        ...s, correctRate: s.answered ? Math.round(s.correct / s.answered * 1000) / 10 : null
      }))
    };
  }

  /* 全库题目表现：只用已锁卷的答卷，样本不足的题不参与排名。 */
  function monitorItemsBody() {
    const sessions = db.prepare(`select id, name from exam_sessions where status in ('已收卷', '已发布成绩')`).all();
    const stats = new Map();
    for (const s of sessions) {
      let questions = [];
      try { questions = paperQuestions({ id: s.id }); } catch { continue; }
      const byId = new Map(questions.map(q => [q.id, q]));
      const rows = db.prepare(`select ea.question_id, ea.answer_json from exam_answers ea
        join exam_attempts a on a.id = ea.attempt_id
        where a.session_id = ? and a.locked_at is not null`).all(s.id);
      for (const row of rows) {
        const q = byId.get(row.question_id);
        if (!q) continue;
        if (!stats.has(q.id)) stats.set(q.id, {
          questionId: q.id, type: q.type, typeLabel: MONITOR_TYPE_LABEL[q.type] || q.type,
          module: monitorModuleName(q.moduleId), point: monitorPointName(q.pointId),
          sessions: new Set(), answered: 0, correct: 0
        });
        const stat = stats.get(q.id);
        stat.sessions.add(s.id);
        stat.answered++;
        try {
          if (core.gradeQuestion(q, monitorJson(row.answer_json, []), APP_DATA.typeScores).state === '正确') stat.correct++;
        } catch { /* 跳过异常题 */ }
      }
    }
    const items = [...stats.values()].map(s => ({
      questionId: s.questionId, type: s.type, typeLabel: s.typeLabel, module: s.module, point: s.point,
      sessions: s.sessions.size, answered: s.answered, correct: s.correct,
      correctRate: s.answered ? Math.round(s.correct / s.answered * 1000) / 10 : null
    })).sort((a, b) => (a.correctRate ?? 100) - (b.correctRate ?? 100));
    return {
      generatedAt: new Date().toISOString(),
      totalAnswered: items.reduce((n, x) => n + x.answered, 0),
      items: items.slice(0, 400),
      /* 全对/全错只在样本 ≥ 10 时才有统计意义。 */
      suspicious: items.filter(x => x.answered >= 10 && (x.correct === 0 || x.correct === x.answered)).slice(0, 40),
      hard: items.filter(x => x.answered >= 10 && x.correctRate !== null && x.correctRate < 30).slice(0, 20)
    };
  }

  const server = http.createServer(async (req, res) => {
    /* 请求行可能畸形（裸 //、超长百分号编码等），URL 构造会抛错。
       回调是 async 函数，未捕获的 rejection 会直接结束进程，等于整站 502，
       所以这一句必须自己兜住。 */
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Bad Request');
    }
    const p = url.pathname;

    /* 鉴权成功且接近过期时，把续签令牌随响应带回；前端自行替换本地令牌 */
    const rawWriteHead = res.writeHead.bind(res);
    /* 本地预览面板用 iframe 嵌入；仅对回环地址放开嵌入限制，线上仍保持 SAMEORIGIN。 */
    const loopback = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(req.headers.host || ''));
    res.writeHead = (status, headers) => {
      /* 统一补安全响应头：禁止嗅探、禁止被外站嵌入、不向第三方泄露路径。 */
      headers = {
        'X-Content-Type-Options': 'nosniff',
        ...(loopback ? {} : { 'X-Frame-Options': 'SAMEORIGIN' }),
        'Referrer-Policy': 'same-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        /* 只用 HTTPS 访问时生效；HTTP/本地开发会被浏览器忽略。 */
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
        ...(headers || {})
      };
      if (req._refreshToken) {
        headers = { ...headers, 'X-Refresh-Token': req._refreshToken, 'X-Refresh-Expires': req._refreshExpires };
      }
      return rawWriteHead(status, headers);
    };

    try {
      const minute = Math.floor(Date.now() / 60000);
      const verified = p.startsWith('/api/') ? requestIdentity(req, url) : null;
      const bucketKey = (verified ? 'user:' + verified.userId : req.socket.remoteAddress || 'unknown') + '|' + minute;
      const hits = (rateBuckets.get(bucketKey) || 0) + 1;
      rateBuckets.set(bucketKey, hits);
      if (minute !== lastRateSweep) {
        lastRateSweep = minute;
        for (const [key] of rateBuckets) if (Number(key.split('|')[1]) < minute - 2) rateBuckets.delete(key);
        for (const [key] of questionBuckets) if (Number(key.split('|')[1]) < minute - 2) questionBuckets.delete(key);
      }
      if (hits > 5000) return send(res, 429, { error: '请求过于频繁，请稍后再试' });

      /* 题库接口反爬：仅对匿名/大批量拉取做宽松限流，阈值远高于正常教学用量。
         正常逐题练习、取卷、管理端分页都不受影响；只有脚本式高频全量抓取会命中。 */
      if (p === '/api/questions' && req.method === 'GET') {
        const qKey = (verified ? 'user:' + verified.userId : req.socket.remoteAddress || 'unknown') + '|' + minute;
        const qHits = (questionBuckets.get(qKey) || 0) + 1;
        questionBuckets.set(qKey, qHits);
        const rawLimit = Number(url.searchParams.get('limit'));
        const bulk = !url.searchParams.get('id') && (url.searchParams.get('limit') === null || rawLimit >= 200);
        /* 单题查询 240 次/分钟；批量查询 40 次/分钟（正常分页远低于此）。 */
        if (qHits > (bulk ? 40 : 240)) return send(res, 429, { error: '题库访问过于频繁，请稍后再试' });
      }

      if (p.startsWith('/api/')) {
        const method = req.method;
        let match;

        /* 默认拒绝：强制鉴权模式下，非公开接口必须有有效会话。 */
        if (process.env.REQUIRE_AUTH === '1' && !isPublicApi(p)) {
          const guest = requireAuth(req, url, 'any');
          if (!guest) return send(res, 401, { error: '需要登录' });
        }
        if (p.startsWith('/api/admin/')) {
          const staff = requireAuth(req, url, ['admin', 'teacher']);
          if (!staff) return send(res, 403, { error: '需要教师或管理员权限' });
        }

        if (p === '/api/auth/login' && method === 'POST') {
          const body = await readBody(req);
          const { portal } = body;
          if (portal !== undefined && !['student', 'teacher'].includes(portal)) {
            return send(res, 400, { error: '无效的登录入口' });
          }
          /* 账号与密码必须是字符串：对象/数组直接绑定到 SQLite 会抛错并变成 500。 */
          const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
          const password = typeof body.password === 'string' ? body.password : '';
          if (!userId || !password) return send(res, 401, { error: '账号或密码不正确' });
          const key = `${userId}|${req.socket.remoteAddress || ''}`;
          const fail = loginFails.get(key) || { count: 0, until: 0 };
          if (Date.now() < fail.until) {
            return send(res, 429, { error: '尝试次数过多，请 3 分钟后重试；也可联系管理员解锁。' });
          }
          const user = db.prepare('select * from users where id = ?').get(userId);
          /* 生产环境不再接受「demo-学号」这类快捷密码，只认数据库中的密码散列。
             校验走异步 scrypt，避免并发登录时同步占用事件循环。 */
          /* 软删除账号按「账号不存在」处理，避免暴露账号状态 */
          const passwordOk = !!user && !user.deleted_at
            && await scryptGate(() => verifyPasswordAsync(password, user.password_hash));
          const locked = !!user && user.locked_until && Date.now() < new Date(user.locked_until).getTime();
          if (!passwordOk || locked) {
            fail.count += 1;
            /* 阈值 10 次、锁定 3 分钟：正式考试期间学生手滑不至于被人恶意锁死 15 分钟，
               同时仍能挡住在线暴力猜测。 */
            fail.until = fail.count >= 10 ? Date.now() + 3 * 60 * 1000 : 0;
            if (loginFails.size > 5000) {
              const nowMs = Date.now();
              for (const [k, v] of loginFails) if (!v.until || v.until < nowMs) loginFails.delete(k);
            }
            loginFails.set(key, fail);
            /* 失败次数落库供管理员查看；不在此写 locked_until，
               避免有人拿学号连试五次就把考生账号锁死、影响正式考试。 */
            if (user && !passwordOk) {
              db.prepare('update users set failed_attempts = coalesce(failed_attempts, 0) + 1 where id = ?').run(user.id);
            }
            db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
              values (?, ?, ?, ?, ?, ?)`)
              .run('auth', userId || 'unknown', 'login-fail', userId || 'anonymous',
                passwordOk ? '账号锁定中' : '密码错误或账号不存在', nowIso());
            return send(res, 401, { error: locked ? '账号已锁定' : '账号或密码不正确' });
          }
          loginFails.delete(key);
          /* 停用状态在密码校验通过后再提示，避免向猜密码者暴露账号状态 */
          if (user.disabled) return send(res, 403, { error: '账号已停用，请联系管理员' });
          if (portal === 'teacher' && !['teacher', 'admin'].includes(user.role)) {
            return send(res, 403, { error: '请使用教师或管理员账号。' });
          }
          if (portal === 'student' && user.role !== 'student') {
            return send(res, 403, { error: '请使用学生账号。' });
          }
          const upgrade = user.password_hash.startsWith('scrypt$') ? null : hashPassword(password);
          const loginDevice = deviceLabel(req);
          const deviceId = typeof body.deviceId === 'string' ? body.deviceId.slice(0, 120) : null;
          const result = await durableExamWrite(() => {
            // scrypt 完成后重新核对状态，防止改密、停用或锁定发生在等待期间。
            const current = userById.get(user.id);
            if (!current || current.deleted_at || current.password_hash !== user.password_hash
              || current.locked_until && Date.now() < Date.parse(current.locked_until)) {
              return { status: 401, body: { error: '登录状态已变化，请重新登录' } };
            }
            if (current.disabled) return { status: 403, body: { error: '账号已停用，请联系管理员' } };
            if (portal === 'teacher' && !['teacher', 'admin'].includes(current.role)
              || portal === 'student' && current.role !== 'student') {
              return { status: 403, body: { error: '请使用对应身份的登录入口' } };
            }
            const at = nowIso();
            if (body.replaceSessions !== true) {
              const conflict = activeDeviceConflicts(current.id, deviceId, at);
              if (conflict.total > 0) {
                return { status: 409, body: {
                  error: '该账号已在其他设备登录，请确认是否结束旧设备登录',
                  code: 'DEVICE_CONFLICT',
                  conflicts: conflict.items,
                  conflictCount: conflict.total,
                  more: conflict.more
                } };
              }
            }
            if (upgrade) current.password_hash = upgrade;
            logSuccessfulLogin.run(current.password_hash, at, loginDevice, current.id);
            if (body.replaceSessions === true) {
              revokeAccountSessions(current.id);
              current.auth_generation++;
              authTakeoverLog.run('auth', current.id, 'takeover', current.id, '登录时确认多设备冲突', at);
            }
            const { token, expiresAt } = issueToken(current, deviceId);
            addLoginSession.run(token, current.id, current.role, deviceId, loginDevice, at, expiresAt);
            return { status: 200, body: {
              token, userId: current.id, role: current.role, name: current.name, expiresAt,
              mustChangePassword: !!current.must_change
            } };
          });
          return send(res, result.status, result.body);
        }

        if (p === '/api/auth/password' && method === 'POST') {
          const identity = requireAuth(req, url, ['student', 'teacher', 'admin']);
          if (!identity || identity.legacy) return send(res, 401, { error: '需要登录身份' });
          const body = await readBody(req);
          const newPassword = String(body.newPassword || '');
          if (newPassword.length < 8) return send(res, 400, { error: '新密码至少 8 位' });
          if (newPassword.length > 512) return send(res, 400, { error: '新密码过长' });
          if (!/[A-Za-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
            return send(res, 400, { error: '新密码需同时包含字母和数字' });
          }
          const user = db.prepare('select * from users where id = ?').get(identity.userId);
          if (!user) return send(res, 404, { error: '账号不存在' });
          /* 修改密码必须验证当前密码：令牌泄露时不能直接改密并长期占用账号。 */
          const oldPassword = String(body.oldPassword || '');
          if (!oldPassword) return send(res, 400, { error: '请输入当前密码' });
          if (!await scryptGate(() => verifyPasswordAsync(oldPassword, user.password_hash))) {
            return send(res, 401, { error: '当前密码不正确' });
          }
          db.prepare('update users set password_hash = ?, must_change = 0 where id = ?')
            .run(hashPassword(newPassword), user.id);
          revokeAccountSessions(user.id);
          const current = db.prepare('select * from users where id = ?').get(user.id);
          const issued = issueToken(current, identity.deviceId);
          req._refreshToken = issued.token;
          req._refreshExpires = issued.expiresAt;
          return send(res, 200, { ok: true, userId: user.id });
        }

        if (p === '/api/admin/users/password' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要管理员权限' });
          const actor = admin.userId;
          const body = await readBody(req);
          const user = db.prepare('select * from users where id = ?').get(body.userId);
          if (!user) return send(res, 404, { error: '账号不存在' });
          if (typeof body.newPassword !== 'string' || body.newPassword.length < 8 || body.newPassword.length > 512 || body.newPassword === 'demo-' + user.id) {
            return send(res, 400, { error: '新密码至少 8 位' });
          }
          db.prepare(`update users set password_hash = ?, must_change = ?, failed_attempts = 0, locked_until = null where id = ?`)
            .run(hashPassword(body.newPassword), body.mustChange === false ? 0 : 1, user.id);
          db.prepare('update auth_sessions set revoked = 1 where user_id = ?').run(user.id);
          db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
            values (?, ?, ?, ?, ?, ?)`)
            .run('auth', user.id, 'password-reset', actor, '管理员重设密码', nowIso());
          return send(res, 200, { ok: true, userId: user.id, mustChange: body.mustChange !== false });
        }

        if (p === '/api/auth/me' && method === 'GET') {
          const s = requireAuth(req, url);
          if (!s) return send(res, 401, { error: '未登录或令牌无效' });
          return send(res, 200, { userId: s.userId || s.user_id || s.id, role: s.role, name: s.name, deviceId: s.deviceId || s.device_id });
        }

        if (p === '/api/auth/logout' && method === 'POST') {
          const principal = requireAuth(req, url);
          if (principal?.token) {
            const signed = readToken(principal.token);
            db.prepare('update auth_sessions set revoked = 1 where token = ?').run(principal.token);
            if (signed) {
              const key = signed.sid ? 'session:' + signed.sid : tokenHash(principal.token);
              db.prepare('insert or ignore into token_revocations (token_hash, user_id, revoked_at) values (?, ?, ?)')
                .run(key, principal.userId, nowIso());
            }
            req._refreshToken = null;
          }
          return send(res, 200, { ok: true });
        }

        if (p === '/api/auth/takeover' && method === 'POST') {
          const body = await readBody(req);
          const previous = String(body.oldToken || '');
          const signed = readToken(previous);
          const old = signed ? signedUser(previous, signed) : null;
          const legacy = !previous.startsWith('v1.') && db.prepare(
            'select user_id, device_id from auth_sessions where token = ? and revoked = 0 and expires_at > ?'
          ).get(previous, nowIso());
          const user = old || (legacy && db.prepare('select * from users where id = ?').get(legacy.user_id));
          if (!user || user.disabled) return send(res, 401, { error: '原设备会话无效' });
          const caller = requireAuth(req, url);
          if (process.env.REQUIRE_AUTH === '1' && caller?.userId !== user.id) {
            return send(res, 403, { error: '请先凭本人账号登录，再接管旧会话' });
          }
          revokeAccountSessions(user.id);
          user.auth_generation++;
          const issued = issueToken(user, body.deviceId || null);
          db.prepare('insert into auth_sessions (token, user_id, role, device_id, device_label, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?)')
            .run(issued.token, user.id, user.role, body.deviceId || null, deviceLabel(req), nowIso(), issued.expiresAt);
          db.prepare('insert into review_logs (entity_type, entity_id, action, actor, reason, created_at) values (?, ?, ?, ?, ?, ?)')
            .run('auth', user.id, 'takeover', user.id, String(body.reason || '换机继续考试').slice(0, 500), nowIso());
          req._refreshToken = null;
          return send(res, 200, { ...issued, userId: user.id, role: user.role, oldDeviceRevoked: true });
        }

        if (p === '/api/health' && method === 'GET') {
          try {
            db.prepare('select 1 from exam_attempts limit 1').get();
            return send(res, 200, { ok: true, version: VERSION });
          } catch {
            return send(res, 503, { ok: false, version: VERSION, error: '考试数据库暂不可读' });
          }
        }

        /* ── 后台实时监测：免登录但需链接 key，全部只读 ── */
        if (p.startsWith('/api/monitor/') && method === 'GET') {
          if (!monitorKeyOk(url.searchParams.get('key'))) {
            return send(res, 401, { error: '监测链接无效或已失效' });
          }
          if (p === '/api/monitor/snapshot') {
            return send(res, 200, monitorCached('snapshot', MONITOR_TTL, monitorSnapshotBody));
          }
          if (p === '/api/monitor/session') {
            const id = String(url.searchParams.get('id') || '');
            if (!id) return send(res, 400, { error: '请指定场次' });
            const body = monitorCached('session:' + id, MONITOR_TTL, () => monitorSessionDetail(id));
            if (!body) return send(res, 404, { error: '场次不存在' });
            return send(res, 200, body);
          }
          if (p === '/api/monitor/items') {
            return send(res, 200, monitorCached('items', 30000, monitorItemsBody));
          }
          return send(res, 404, { error: '接口不存在' });
        }

        if (p === '/api/admin/reports/export' && method === 'POST') {
          const staff = requireAuth(req, url, ['admin', 'teacher']);
          if (!staff) return send(res, 403, { error: '需要教师或管理员权限' });
          const body = await readBody(req);
          if (!body.sessionId) return send(res, 400, { error: '请指定场次' });
          const exportSession = db.prepare('select * from exam_sessions where id = ?').get(body.sessionId);
          if (!exportSession) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(staff, exportSession);
          if (scope) return send(res, scope.status, { error: scope.error });
          const token = uid('EXP');
          const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
          db.prepare(`insert into export_tokens (token, session_id, operator, reason, created_at, expires_at)
            values (?, ?, ?, ?, ?, ?)`)
            .run(token, body.sessionId, actorOf(req, url, body) || 'A001', body.reason || '未填写用途', nowIso(), expiresAt);
          db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
            values (?, ?, ?, ?, ?, ?)`)
            .run('export', body.sessionId, 'issue-token', actorOf(req, url, body) || 'A001',
              `${body.reason || '未填写用途'}；5 分钟有效`, nowIso());
          return send(res, 200, { token, expiresAt, expiresInSeconds: 300, note: '仅可使用一次' });
        }

        if (p === '/api/admin/reports/download' && method === 'GET') {
          const staff = requireAuth(req, url, ['admin', 'teacher']);
          const token = url.searchParams.get('downloadToken');
          const t = token ? db.prepare('select * from export_tokens where token = ?').get(token) : null;
          if (!t) return send(res, 404, { error: '导出令牌不存在' });
          if (!staff.legacy && staff.userId !== t.operator) return send(res, 403, { error: '请使用本人申请的下载链接' });
          if (t.used_at) return send(res, 409, { error: '令牌已使用' });
          if (new Date() > new Date(t.expires_at)) return send(res, 410, { error: '令牌已过期' });
          const s = db.prepare('select * from exam_sessions where id = ?').get(t.session_id);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(staff, s);
          if (scope) return send(res, scope.status, { error: scope.error });
          const attempts = db.prepare('select * from exam_attempts where session_id = ?').all(s.id);
          const reports = db.prepare(`select r.*, a.student_id from exam_reports r
            join exam_attempts a on a.id = r.attempt_id where a.session_id = ?`).all(s.id);
          db.prepare('update export_tokens set used_at = ? where token = ?').run(nowIso(), token);
          const roster = JSON.parse(s.roster_snapshot);
          const className = db.prepare('select name from classes where id = ?').get(s.class_id)?.name;
          const attemptOf = new Map(attempts.map(row => [row.student_id, row]));
          const reportOf = new Map(reports.map(row => [row.student_id, row]));
          const snap = JSON.parse(s.paper_snapshot);
          const full = paperQuestions(s).reduce((sum, question) => sum + (APP_DATA.typeScores[question.type] || 0), 0);
          const closed = ['已收卷', '已发布成绩'].includes(s.status) || Date.now() >= Date.parse(s.end_at);
          return send(res, 200, {
            sessionId: s.id, name: s.name, startAt: s.start_at, endAt: s.end_at,
            exportedAt: nowIso(), operator: t.operator, reason: t.reason,
            attempts: attempts.map(a => ({ status: a.status, receiptNo: a.receipt_no })),
            scores: roster.map(member => {
              const attempt = attemptOf.get(member.student_id);
              const report = reportOf.get(member.student_id);
              return {
                account: member.student_id,
                /* 名单给了哪几列就输出哪几列，缺的列保持空值，由导出界面整列隐藏 */
                name: member.name || '', studentNo: member.student_no || '',
                className: member.class_name || className || '',
                state: attempt?.locked_at ? '已交卷' : attempt ? '作答中' : closed ? '缺考' : '未入场',
                raw: report?.raw_score ?? null, report: report?.report_score ?? null,
                full: report?.full_score ?? full, reportCap: full > (snap.reportCap ?? 120) ? (snap.reportCap ?? 120) : null,
                submittedAt: attempt?.locked_at ?? null
              };
            })
          });
        }

        if (p === '/api/exam/paper' && method === 'GET') {
          const s = sessionMeta.get(url.searchParams.get('sessionId'));
          if (!s) return send(res, 404, { error: '场次不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          if (!rosterIds(s).has(studentId)) return send(res, 403, { error: '不在本场名单中' });
          if (Date.now() < Date.parse(s.start_at) || s.status === '草稿') return send(res, 425, { error: '尚未开考' });
          if (process.env.REQUIRE_AUTH === '1' && !attemptForStudent.get(s.id, studentId)) {
            return send(res, 403, { error: '请先进入考场' });
          }
          return sendExamPaper(req, res, url, s);
        }

        match = p.match(/^\/api\/sessions\/([\w-]+)\/demo$/);
        if (match && method === 'GET') {
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          if (!JSON.parse(s.roster_snapshot).some((m) => m.student_id === studentId)) {
            return send(res, 403, { error: '不在本场名单中' });
          }
          if (Date.now() >= new Date(s.start_at).getTime()) {
            return send(res, 200, { demo: null, note: '已开考，候场演示题关闭' });
          }
          const q = db.prepare("select * from questions where status = '公开' order by id limit 1").get();
          /* 候场演示题同样走公开视图：早期直接回传整行，会把答案、逐项解析与来源带给学生。 */
          return send(res, 200, {
            demo: q ? publicQuestion(q, s.id) : null,
            note: '候场演示题，仅用于熟悉界面，不计入正式成绩。'
          });
        }

        if (p === '/api/appeals' && method === 'POST') {
          const body = await readBody(req);
          const a = db.prepare('select * from exam_attempts where id = ?').get(body.attemptId);
          if (!a) return send(res, 404, { error: '答卷不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || subjectId(identity, req, url, body) !== a.student_id) {
            return send(res, 403, { error: '只能申诉本人答卷' });
          }
          const session = db.prepare('select * from exam_sessions where id = ?').get(a.session_id);
          if (!a.locked_at || !session || !visibilityOf(session).analysisVisible) {
            return send(res, 409, { error: '解析公布后才能提交申诉' });
          }
          if (!body.questionId || !JSON.parse(session.paper_snapshot).questionIds.includes(body.questionId)) {
            return send(res, 400, { error: '请选择本场试卷中的题目' });
          }
          const reason = String(body.reason || '').trim();
          if (!reason || reason.length > 500) return send(res, 400, { error: '请填写 1–500 字的理由' });
          const existing = db.prepare("select id from appeals where attempt_id = ? and question_id = ? and status = '待审核'")
            .get(a.id, body.questionId);
          if (existing) return send(res, 200, { appealId: existing.id, status: '待审核', attemptId: a.id });
          const id = uid('APP');
          db.prepare(`insert into appeals (id, attempt_id, student_id, question_id, reason, status, created_at)
            values (?, ?, ?, ?, ?, ?, ?)`)
            .run(id, a.id, a.student_id, body.questionId, reason, '待审核', nowIso());
          return send(res, 201, { appealId: id, status: '待审核', attemptId: a.id });
        }

        if (p === '/api/appeals' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          const attemptId = url.searchParams.get('attemptId');
          const rows = db.prepare(`select * from appeals
            where (? is null or student_id = ?) and (? is null or attempt_id = ?) order by created_at desc`)
            .all(studentId, studentId, attemptId, attemptId);
          return send(res, 200, { appeals: rows });
        }

        if (p === '/api/admin/appeals' && method === 'GET') {
          if (!requireAuth(req, url, 'admin')) return send(res, 403, { error: '需要管理员权限' });
          const sessionId = url.searchParams.get('sessionId');
          const appeals = sessionId
            ? db.prepare(`select a.*, u.name as student_name from appeals a
                join exam_attempts e on e.id = a.attempt_id
                left join users u on u.id = a.student_id
                where e.session_id = ? order by a.created_at desc`).all(sessionId)
            : db.prepare(`select a.*, u.name as student_name from appeals a
                left join users u on u.id = a.student_id order by a.created_at desc`).all();
          return send(res, 200, { appeals });
        }

        match = p.match(/^\/api\/admin\/appeals\/([\w-]+)\/preview$/);
        if (match && method === 'POST') {
          if (!requireAuth(req, url, 'admin')) return send(res, 403, { error: '需要管理员权限' });
          const ap = db.prepare('select * from appeals where id = ?').get(match[1]);
          if (!ap) return send(res, 404, { error: '申诉不存在' });
          const answer = db.prepare('select * from exam_answers where attempt_id = ? and question_id = ?')
            .get(ap.attempt_id, ap.question_id);
          const a = db.prepare('select session_id from exam_attempts where id = ?').get(ap.attempt_id);
          const session = a && db.prepare('select * from exam_sessions where id = ?').get(a.session_id);
          const q = session && paperQuestions(session).find(item => item.id === ap.question_id);
          const graded = q ? core.gradeQuestion(q, answer ? JSON.parse(answer.answer_json) : [], APP_DATA.typeScores) : null;
          return send(res, 200, {
            appeal: ap,
            currentAnswer: answer ? JSON.parse(answer.answer_json) : [],
            revision: answer ? answer.revision : 0,
            currentScore: graded ? graded.earned : null,
            standardAnswer: q?.answer || null,
            stem: q?.stem || null,
            options: q?.options || []
          });
        }

        match = p.match(/^\/api\/admin\/appeals\/([\w-]+)\/decide$/);
        if (match && method === 'POST') {
          if (!requireAuth(req, url, 'admin')) return send(res, 403, { error: '需要管理员权限' });
          const body = await readBody(req);
          const ap = db.prepare('select * from appeals where id = ?').get(match[1]);
          if (!ap) return send(res, 404, { error: '申诉不存在' });
          if (ap.status !== '待审核') return send(res, 409, { error: '申诉已处理' });
          const decision = body.decision === '更正' ? '更正' : '维持';
          const a = db.prepare('select * from exam_attempts where id = ?').get(ap.attempt_id);
          const session = a && db.prepare('select * from exam_sessions where id = ?').get(a.session_id);
          const questions = session ? paperQuestions(session) : [];
          const question = questions.find(q => q.id === ap.question_id);
          if (!question || !a.locked_at) return send(res, 409, { error: '冻结答卷无法复核' });
          const before = db.prepare('select answer_json, revision from exam_answers where attempt_id = ? and question_id = ?')
            .get(a.id, question.id);
          const beforeAnswer = before ? JSON.parse(before.answer_json) : [];
          const afterAnswer = decision === '更正' && Array.isArray(body.newAnswer)
            ? core.normalizeAnswer(body.newAnswer) : beforeAnswer;
          if (decision === '更正' && (!Array.isArray(body.newAnswer) ||
            afterAnswer.some(id => !question.options.some(opt => opt.id === id)) ||
            question.type !== 'multiple' && afterAnswer.length > 1)) {
            return send(res, 400, { error: '更正答案必须使用本场选项' });
          }
          const beforeScore = core.gradeQuestion(question, beforeAnswer, APP_DATA.typeScores).earned;
          const afterScore = core.gradeQuestion(question, afterAnswer, APP_DATA.typeScores).earned;
          const reason = String(body.reason || ap.reason).trim().slice(0, 500);
          const operator = actorOf(req, url, body) || 'A001';
          const at = nowIso();
          db.exec('BEGIN IMMEDIATE');
          try {
            if (decision === '更正') {
              db.prepare(UPSERT_EXAM_ANSWER).run(a.id, question.id, JSON.stringify(afterAnswer), (before?.revision || 0) + 1, at);
              const answerRows = db.prepare('select question_id, answer_json from exam_answers where attempt_id = ?').all(a.id);
              const saved = Object.fromEntries(answerRows.map(row => [row.question_id, JSON.parse(row.answer_json)]));
              const grade = core.gradePaper(saved, questions, APP_DATA.typeScores,
                Number(frozenPaper(session).snap.reportCap) || 120);
              db.prepare(`update exam_reports set raw_score=?, report_score=?, full_score=?, module_stats=?,
                wrong_count=?, unanswered=? where attempt_id=?`)
                .run(grade.raw, grade.report, grade.full, JSON.stringify(grade.moduleStats),
                  grade.wrong.length, grade.unanswered, a.id);
            }
            db.prepare('update appeals set status = ?, reviewer = ?, decision = ?, decided_at = ? where id = ?')
              .run('已处理', operator, decision, at, ap.id);
            db.prepare(`insert into regrade_logs
              (id, appeal_id, attempt_id, question_id, before_answer, after_answer, before_score, after_score, reason, operator, created_at)
              values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(uid('RGL'), ap.id, a.id, question.id, JSON.stringify(beforeAnswer), JSON.stringify(afterAnswer),
                beforeScore, afterScore, reason, operator, at);
            db.exec('COMMIT');
            return send(res, 200, { appealId: ap.id, decision, beforeScore, afterScore });
          } catch (err) {
            db.exec('ROLLBACK');
            throw err;
          }
        }

        if (p === '/api/modules' && method === 'GET') {
          const modules = db.prepare('select * from modules order by id').all().map((m) => ({
            id: m.id, name: m.name, score: m.score, pdfPage: m.pdf_page,
            points: db.prepare('select id, title from points where module_id = ? order by id').all(m.id),
            unitCount: db.prepare('select count(*) n from units where module_id = ?').get(m.id).n
          }));
          return send(res, 200, { modules });
        }

        match = p.match(/^\/api\/units\/([\w-]+)$/);
        if (match && method === 'GET') {
          const u = db.prepare('select * from units where id = ?').get(match[1]);
          if (!u) return send(res, 404, { error: '单元不存在' });
          return send(res, 200, {
            unit: {
              id: u.id, moduleId: u.module_id, pointId: u.point_id, title: u.title,
              kind: u.kind, status: u.status, goal: u.goal, explanation: u.explanation,
              caseText: u.case_text, misconception: u.misconception, questionId: u.question_id
            },
            question: (() => {
              const row = db.prepare("select * from questions where id = ? and status = '公开'").get(u.question_id || '');
              return row ? publicQuestion(row) : null;
            })()
          });
        }

        if (p === '/api/questions' && method === 'GET') {
          const moduleId = url.searchParams.get('moduleId');
          const pointId = url.searchParams.get('pointId');
          const oneId = url.searchParams.get('id');
          /* 单题查询：不再为了取一道题把整库 1 万题拉下来。 */
          if (oneId) {
            const row = db.prepare("select * from questions where id = ? and status = '公开'").get(oneId);
            const who = requireAuth(req, url, 'any');
            const isStaff = who && !who.legacy && ['admin', 'teacher', 'content'].includes(who.role);
            return send(res, 200, { questions: row ? [isStaff ? questionRowToObject(row) : publicQuestion(row)] : [], total: row ? 1 : 0 });
          }
          const rawLimit = url.searchParams.get('limit');
          /* 默认 100 条：不带 limit 时不再回传整库（约 3.8MB）。 */
          const limit = rawLimit === null ? 100 : Math.max(1, Math.min(500, Math.trunc(Number(rawLimit)) || 0));
          const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset')) || 0));
          const where = "where (? is null or module_id = ?) and (? is null or point_id = ?) and status = '公开'";
          const total = db.prepare('select count(*) n from questions ' + where)
            .get(moduleId, moduleId, pointId, pointId).n;
          const sql = 'select * from questions ' + where + ' order by id' + (limit ? ' limit ? offset ?' : '');
          const rows = limit
            ? db.prepare(sql).all(moduleId, moduleId, pointId, pointId, limit, offset)
            : db.prepare(sql).all(moduleId, moduleId, pointId, pointId);
          const identity = requireAuth(req, url, 'any');
          const staff = identity && !identity.legacy && ['admin', 'teacher', 'content'].includes(identity.role);
          return send(res, 200, { questions: rows.map(staff ? questionRowToObject : publicQuestion), total });
        }

        if (p === '/api/usage/heartbeat' && method === 'POST') {
          const identity = requireAuth(req, url, ['student', 'teacher', 'admin']);
          if (!identity || identity.legacy) return send(res, 401, { error: '需要登录身份' });
          const body = await readBody(req);
          /* 单次最多计 120 秒，避免伪造心跳刷时长 */
          const seconds = Math.max(0, Math.min(120, Math.round(Number(body.seconds) || 0)));
          const now = nowIso();
          if (seconds > 0) {
            db.prepare(`insert into user_usage (user_id, day, seconds, last_seen) values (?, ?, ?, ?)
              on conflict(user_id, day) do update set seconds = min(28800, seconds + excluded.seconds), last_seen = excluded.last_seen`)
              .run(identity.userId, now.slice(0, 10), seconds, now);
          }
          return send(res, 200, { ok: true, day: now.slice(0, 10) });
        }

        if (p === '/api/admin/usage' && method === 'GET') {
          const identity = requireAuth(req, url, ['admin', 'teacher']);
          if (!identity) return send(res, 403, { error: '需要教师或管理员权限' });
          const isAdmin = identity.role === 'admin';
          const mine = collegeOfStaff(identity);
          /* 教师默认只看本学院学生（学习记录与进度），勾选“查看全校”才回全校；超管始终全校。 */
          const scopeAll = isAdmin || String(url.searchParams.get('scope') || '') === 'all';
          /* 教师端只管学生；超级管理员端才显示教师账号。两个端口都不显示超管自己。 */
          const roleClause = isAdmin ? "u.role in ('student', 'teacher')" : "u.role = 'student'";
          const collegeClause = (!isAdmin && !scopeAll && mine)
            ? `and exists (select 1 from class_members cm join classes c on c.id = cm.class_id
                 where cm.student_id = u.id and c.college = ?)`
            : '';
          const weekAgo = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
          const rows = db.prepare(`
            select u.id, u.name, u.role,
              coalesce(sum(us.seconds), 0) as total_seconds,
              coalesce(sum(case when us.day >= ? then us.seconds else 0 end), 0) as week_seconds,
              max(us.last_seen) as last_seen,
              (select group_concat(distinct c2.college) from class_members cm2
                 join classes c2 on c2.id = cm2.class_id where cm2.student_id = u.id) as colleges,
              (select count(*) from practice_answers pa
                 join practice_sessions ps on ps.id = pa.session_id where ps.student_id = u.id) as practice_count,
              (select count(*) from mock_sessions ms where ms.student_id = u.id) as mock_count,
              (select count(*) from exam_attempts ea where ea.student_id = u.id) as exam_count
            from users u left join user_usage us on us.user_id = u.id
            where u.deleted_at is null and ${roleClause} ${collegeClause}
            group by u.id, u.name, u.role
            /* 教师端按累计时长倒序看活跃度；超管端教师置顶，其余按学号升序（与下发名单表一致）。 */
            order by ${isAdmin ? "case u.role when 'teacher' then 0 else 1 end, u.id asc" : 'total_seconds desc, u.id asc'}`)
            .all(...(collegeClause ? [weekAgo, mine] : [weekAgo]));
          return send(res, 200, {
            weekStart: weekAgo,
            scope: isAdmin ? 'all' : (scopeAll ? 'all' : 'college'),
            college: mine || null,
            items: rows.map((r) => ({
              userId: r.id, name: r.name, role: r.role,
              college: r.colleges || '',
              totalSeconds: r.total_seconds, weekSeconds: r.week_seconds,
              lastSeen: r.last_seen, practiceCount: r.practice_count,
              mockCount: r.mock_count, examCount: r.exam_count
            }))
          });
        }

        /* ---------------- 超管：数据库快照 ---------------- */
        if (p === '/api/admin/backups' && method === 'GET') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const items = visibleSnapshots();
          return send(res, 200, {
            enabled: !backup.disabled,
            keep: backup.keep,
            intervalHours: backup.intervalHours,
            dir: path.basename(backup.dir),
            lastAt: items[0]?.at || null,
            items
          });
        }
        if (p === '/api/admin/backups' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          /* 手动快照用于「改数据/发版前先留一手」，5 秒内只允许一次，避免连点刷爆磁盘。 */
          const nowMs = Date.now();
          if (nowMs - (manualBackupAt || 0) < 5000) {
            return send(res, 429, { error: '刚刚已生成过快照，请稍后再试' });
          }
          manualBackupAt = nowMs;
          try {
            const result = await createSnapshot(db, { dir: backup.dir, keep: backup.keep, source: backup.source });
            if (result.skipped) return send(res, 507, { error: result.skipped });
            return send(res, 200, { ok: true, snapshot: result, items: visibleSnapshots() });
          } catch (err) {
            console.error('[backup] 手动快照失败', err.message);
            return send(res, 500, { error: '快照失败：' + err.message });
          }
        }

        if ((p === '/api/admin/backups/verify' && method === 'POST') || (p === '/api/admin/backups/download' && method === 'GET')) {
          if (!requireAuth(req, url, 'admin')) return send(res, 403, { error: '需要超级管理员权限' });
          const downloading = method === 'GET';
          const name = downloading ? url.searchParams.get('name') : (await readBody(req)).name;
          const part = downloading ? url.searchParams.get('part') : '';
          if (typeof name !== 'string' || !name || (downloading && !['database', 'manifest'].includes(part))) {
            return send(res, 400, { error: '请指定快照文件' });
          }
          const check = await verifySnapshot(backup.dir, name, part === 'database');
          if (check.revision) backupChecks.set(name, { revision: check.revision, ok: check.ok, checkedAt: check.checkedAt || nowIso() });
          if (!check.ok) return send(res, check.status, { error: check.error });
          if (!downloading) return send(res, 200, { ok: true, checkedAt: check.checkedAt, items: visibleSnapshots() });
          const filename = part === 'database' ? name : name.replace(/\.db$/i, '.manifest.json');
          res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
          if (part === 'database') return send(res, 200, check.data, 'application/octet-stream');
          return send(res, 200, { ...check.manifest, source: null, backup: name });
        }

        /* ---------------- 超管：账号与安全 ---------------- */
        const accountRows = (q, role) => {
          const like = '%' + q + '%';
          return db.prepare(`select u.id, u.name, u.role, u.disabled, u.failed_attempts, u.locked_until,
              u.last_login_at, u.last_login_device,
              (select max(us.last_seen) from user_usage us where us.user_id = u.id) as last_seen,
              (select max(s.created_at) from auth_sessions s
                 where s.user_id = u.id and s.revoked = 0 and s.expires_at > ?) as session_at
            from users u
            where u.deleted_at is null and (? = '' or u.id like ? or u.name like ?) and (? = '' or u.role = ?)
            order by case u.role when 'admin' then 0 when 'teacher' then 1 else 2 end, u.id`)
            .all(nowIso(), q, like, like, role, role);
        };
        const accountView = (r) => {
          /* 在线：15 分钟内有过心跳，或 15 分钟内建立且仍未过期的会话 */
          const onlineSince = new Date(Date.now() - 15 * 60000).toISOString();
          const online = !r.disabled && !!((r.session_at && r.session_at > onlineSince)
            || (r.last_seen && r.last_seen > onlineSince));
          return {
            userId: r.id, name: r.name, role: r.role,
            disabled: !!r.disabled,
            locked: !!r.locked_until && new Date(r.locked_until).getTime() > Date.now(),
            online,
            lastLoginAt: r.last_login_at || r.session_at || null,
            lastLoginDevice: r.last_login_device || null,
            failedAttempts: r.failed_attempts || 0
          };
        };
        /* ---------------- 超管：账号新建与软删除的公共规则 ---------------- */
        const ROLE_LABELS = { admin: '超级管理员', teacher: '教师', student: '学生' };
        const ROLE_ALIASES = {
          student: 'student', 学生: 'student',
          teacher: 'teacher', 教师: 'teacher', 老师: 'teacher',
          admin: 'admin', 超级管理员: 'admin', 管理员: 'admin', 超管: 'admin'
        };
        const normalizeAccountRole = (value) => ROLE_ALIASES[String(value ?? '').trim()] || null;
        const validateAccountInput = (raw) => {
          const userId = String(raw?.userId ?? raw?.['账号'] ?? raw?.['学号'] ?? '').trim();
          const name = String(raw?.name ?? raw?.['姓名'] ?? '').trim();
          const role = normalizeAccountRole(raw?.role ?? raw?.['身份'] ?? '') || 'student';
          if (!/^[A-Za-z0-9_.-]{2,40}$/.test(userId)) {
            return { error: `账号「${userId || '空'}」格式无效：需 2–40 位字母、数字或 _ . -` };
          }
          if (!name || name.length > 40) return { error: `账号 ${userId} 的姓名无效：需 1–40 个字符` };
          return { userId, name, role };
        };
        /* 粘贴文本、CSV、Excel 统一转成二维数组，再逐行校验。 */
        const splitAccountLine = (line) => {
          const cells = [];
          let cell = '';
          let quoted = false;
          for (let i = 0; i < line.length; i += 1) {
            const ch = line[i];
            if (ch === '"') {
              if (quoted && line[i + 1] === '"') { cell += '"'; i += 1; }
              else quoted = !quoted;
            } else if (!quoted && /[\t,，;；|]/.test(ch)) {
              cells.push(cell.trim()); cell = '';
            } else cell += ch;
          }
          cells.push(cell.trim());
          return cells.filter(Boolean);
        };
        const accountHeader = new Set(['账号', '学号', '用户名', '用户id', '登录账号', '姓名', '身份', '角色',
          'name', 'role', 'userid', 'account', 'username']);
        const parseAccountImport = (body) => {
          let matrix;
          if (Array.isArray(body.rows)) {
            matrix = body.rows.map((r) => [r?.userId ?? r?.['账号'] ?? r?.['学号'],
              r?.name ?? r?.['姓名'], r?.role ?? r?.['身份']]);
          } else if (typeof body.text === 'string' && body.text.trim()) {
            matrix = body.text.replace(/^\ufeff/, '').split(/\r?\n/)
              .map(splitAccountLine).filter((cells) => cells.length);
          } else if (typeof body.data === 'string' && body.data.trim()) {
            const buffer = Buffer.from(body.data, 'base64');
            if (buffer.subarray(0, 2).toString() === 'PK') matrix = parseXlsx(buffer);
            else matrix = buffer.toString('utf8').replace(/^\ufeff/, '').split(/\r?\n/)
              .map(splitAccountLine).filter((cells) => cells.length);
          } else return { error: '没有收到名单内容' };
          if (!matrix.length) return { error: '名单里没有可识别的账号记录' };
          const first = (matrix[0] || []).map((v) => String(v ?? '').trim().toLowerCase());
          const bodyRows = first.some((cell) => accountHeader.has(cell)) ? matrix.slice(1) : matrix;
          if (!bodyRows.length) return { error: '名单只有表头，没有账号记录' };
          if (bodyRows.length > 50) return { error: '一次最多导入 50 个账号，请分批提交' };
          return { rows: bodyRows.map((cells, i) => {
            const parsed = validateAccountInput({ userId: cells[0], name: cells[1], role: cells[2] });
            return parsed.error ? { line: i + 2, error: parsed.error } : parsed;
          }) };
        };
        const temporaryPassword = () => randomBytes(15).toString('base64url');

        /* 撤销某账号全部会话：会话行标失效，签名令牌登记到吊销名单 */
        if (p === '/api/admin/accounts' && method === 'GET') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
          const role = url.searchParams.get('role') || '';
          const items = accountRows(q, role).map(accountView);
          return send(res, 200, {
            items,
            summary: {
              total: items.length,
              online: items.filter((x) => x.online).length,
              disabled: items.filter((x) => x.disabled).length,
              locked: items.filter((x) => x.locked).length
            }
          });
        }

        if (p === '/api/admin/accounts/export' && method === 'GET') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
          const role = url.searchParams.get('role') || '';
          const filter = url.searchParams.get('state') || '';
          if (!['', 'online', 'offline', 'locked', 'disabled'].includes(filter)) {
            return send(res, 400, { error: '账号状态筛选无效' });
          }
          const roleName = { admin: '超级管理员', teacher: '教师', student: '学生' };
          /* CSV 公式注入：以 = + - @ 或制表符开头的单元格前补单引号，Excel 才会按文本处理。 */
          const cell = (v) => {
            let text = String(v ?? '');
            if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
            return '"' + text.replace(/"/g, '""') + '"';
          };
          const lines = [['账号', '姓名', '身份', '状态', '最近登录', '登录设备', '失败次数'].map(cell).join(',')];
          accountRows(q, role).map(accountView).filter(r => !filter || (filter === 'offline'
            ? !r.online && !r.disabled && !r.locked : r[filter])).forEach((r) => {
            const state = r.disabled ? '已停用' : r.locked ? '已锁定' : r.online ? '在线' : '离线';
            lines.push([
              r.userId, r.name, roleName[r.role] || r.role, state,
              r.lastLoginAt ? new Date(r.lastLoginAt).toLocaleString('zh-CN') : '从未登录',
              r.lastLoginDevice || '—', r.failedAttempts
            ].map(cell).join(','));
          });
          return send(res, 200, '\ufeff' + lines.join('\r\n'), 'text/csv; charset=utf-8');
        }

        if (p === '/api/admin/accounts/action' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const body = await readBody(req);
          const action = String(body.action || '');
          const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map((v) => String(v)).filter(Boolean))];
          if (!ids.length) return send(res, 400, { error: '请选择账号' });
          /* 批量重置会逐个做 scrypt，一次最多 50 个，避免单请求长时间占用连接。 */
          if (ids.length > 50) return send(res, 400, { error: '一次最多操作 50 个账号，请分批处理' });
          if (!['reset', 'revoke', 'lock', 'unlock', 'disable', 'enable'].includes(action)) {
            return send(res, 400, { error: '不支持的操作' });
          }
          /* 重置密码是不可逆的高危操作：必须重新验证操作者本人的密码，
             防止借用未锁屏的管理员会话批量改密。 */
          if (action === 'reset') {
            const self = db.prepare('select password_hash from users where id = ?').get(admin.userId);
            const pwd = typeof body.adminPassword === 'string' ? body.adminPassword : '';
            if (!pwd || !self || !await scryptGate(() => verifyPasswordAsync(pwd, self.password_hash))) {
              return send(res, 401, { error: '管理员密码不正确' });
            }
          }
          /* 任何操作都不作用于当前操作者，避免超管把自己停用或锁死 */
          const targets = ids.filter((id) => id !== admin.userId);
          const found = targets.map((id) => db.prepare('select id, name, role from users where id = ? and deleted_at is null').get(id)).filter(Boolean);
          const farFuture = '9999-12-31T00:00:00.000Z';
          const temporary = [];
          for (const u of found) {
            if (action === 'reset') {
              const password = randomBytes(15).toString('base64url');
              const hashed = await hashPasswordAsync(password);
              db.prepare('update users set password_hash = ?, must_change = 1, failed_attempts = 0, locked_until = null where id = ?')
                .run(hashed, u.id);
              revokeAccountSessions(u.id);
              temporary.push({ userId: u.id, password });
            } else if (action === 'revoke') {
              revokeAccountSessions(u.id);
            } else if (action === 'lock') {
              db.prepare('update users set locked_until = ? where id = ?').run(farFuture, u.id);
              revokeAccountSessions(u.id);
            } else if (action === 'unlock') {
              db.prepare('update users set locked_until = null, failed_attempts = 0 where id = ?').run(u.id);
            } else if (action === 'disable') {
              db.prepare('update users set disabled = 1 where id = ?').run(u.id);
              revokeAccountSessions(u.id);
            } else if (action === 'enable') {
              db.prepare('update users set disabled = 0 where id = ?').run(u.id);
            }
            /* 登录失败计数在内存里按「账号|IP」维护，清库里的 locked_until 不够；
               reset / unlock / enable 都要同步清掉内存锁，否则管理员解锁后学生仍进不来。 */
            if (['reset', 'unlock', 'enable'].includes(action)) {
              for (const key of loginFails.keys()) {
                if (key.startsWith(u.id + '|')) loginFails.delete(key);
              }
            }
            db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
              values (?, ?, ?, ?, ?, ?)`)
              .run('user', u.id, 'account-' + action, admin.userId, '账号与安全操作', nowIso());
          }
          return send(res, 200, { ok: true, action, affected: found.length, skipped: ids.length - found.length, temporary });
        }

        /* 单个新建：账号、姓名、身份与初始密码都由超管提交，密码可手动指定或自动生成。 */
        if (p === '/api/admin/accounts/create' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const body = await readBody(req);
          const parsed = validateAccountInput(body);
          if (parsed.error) return send(res, 400, { error: parsed.error });
          const autoPassword = body.autoPassword === true || !body.password;
          const password = autoPassword ? temporaryPassword() : String(body.password);
          if (!autoPassword && (password.length < 8 || password.length > 128)) {
            return send(res, 400, { error: '手动设置的初始密码需为 8–128 个字符' });
          }
          if (db.prepare('select 1 from users where id = ?').get(parsed.userId)) {
            return send(res, 409, { error: '账号已存在；如需重新启用，请联系管理员恢复' });
          }
          const hashed = await scryptGate(() => hashPasswordAsync(password));
          try {
            db.prepare(`insert into users
              (id, name, role, password_hash, must_change, failed_attempts, disabled, deleted_at)
              values (?, ?, ?, ?, ?, 0, 0, null)`)
              .run(parsed.userId, parsed.name, parsed.role, hashed, autoPassword ? 1 : 0);
          } catch (err) {
            if (String(err.message).includes('UNIQUE')) return send(res, 409, { error: '账号已存在' });
            throw err;
          }
          db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
            values (?, ?, ?, ?, ?, ?)`)
            .run('user', parsed.userId, 'account-create', admin.userId,
              `新建${ROLE_LABELS[parsed.role] || parsed.role}账号 ${parsed.userId}`, nowIso());
          return send(res, 201, {
            ok: true, userId: parsed.userId, role: parsed.role,
            mustChange: autoPassword, temporary: autoPassword ? password : null
          });
        }

        /* 批量新建：文件（xlsx/csv）与粘贴文本共用校验，允许部分行失败并逐条回报。 */
        if (p === '/api/admin/accounts/batch-create' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const body = await readBody(req);
          const parsed = parseAccountImport(body);
          if (parsed.error) return send(res, 400, { error: parsed.error });
          const errors = [];
          const candidates = [];
          const seen = new Set();
          parsed.rows.forEach((row, index) => {
            const line = row.line || index + 2;
            if (row.error) { errors.push({ line, error: row.error }); return; }
            if (seen.has(row.userId) || db.prepare('select 1 from users where id = ?').get(row.userId)) {
              errors.push({ line, error: `账号 ${row.userId} 重复或已存在` });
              return;
            }
            seen.add(row.userId);
            candidates.push(row);
          });
          const passwords = candidates.map(() => temporaryPassword());
          const hashes = await Promise.all(passwords.map((pwd) => scryptGate(() => hashPasswordAsync(pwd))));
          const created = [];
          db.exec('begin immediate');
          try {
            const exists = db.prepare('select 1 from users where id = ?');
            candidates.forEach((row, i) => {
              if (exists.get(row.userId)) return errors.push({ line: row.line || i + 2, error: `账号 ${row.userId} 已存在` });
              db.prepare(`insert into users
                (id, name, role, password_hash, must_change, failed_attempts, disabled, deleted_at)
                values (?, ?, ?, ?, 1, 0, 0, null)`)
                .run(row.userId, row.name, row.role, hashes[i]);
              created.push({ userId: row.userId, name: row.name, role: row.role, password: passwords[i] });
            });
            db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
              values (?, ?, ?, ?, ?, ?)`)
              .run('user', 'batch', 'account-batch-create', admin.userId,
                `批量新建 ${created.length} 个账号，失败 ${errors.length} 行`, nowIso());
            db.exec('commit');
          } catch (err) {
            db.exec('rollback');
            throw err;
          }
          return send(res, 200, { ok: true, created: created.length, failed: errors.length, errors, temporary: created });
        }

        /* 软删除：账号立即下线且无法登录，用户行与姓名保留，历史答卷与成绩仍可追溯。 */
        if (p === '/api/admin/accounts/delete' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const body = await readBody(req);
          const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [body.userId])
            .map((v) => String(v || '').trim()).filter(Boolean))];
          if (!ids.length) return send(res, 400, { error: '请选择要删除的账号' });
          if (ids.length > 50) return send(res, 400, { error: '一次最多删除 50 个账号，请分批处理' });
          if (ids.includes(admin.userId)) return send(res, 400, { error: '不能删除当前登录的账号' });
          const self = db.prepare('select password_hash from users where id = ? and deleted_at is null').get(admin.userId);
          const pwd = typeof body.adminPassword === 'string' ? body.adminPassword : '';
          if (!self || !pwd || !await scryptGate(() => verifyPasswordAsync(pwd, self.password_hash))) {
            return send(res, 401, { error: '管理员密码不正确' });
          }
          const targets = ids.map((id) => db.prepare('select id, name, role from users where id = ? and deleted_at is null').get(id)).filter(Boolean);
          if (!targets.length) return send(res, 404, { error: '账号不存在或已被删除' });
          const activeAdmins = db.prepare("select count(*) n from users where role = 'admin' and disabled = 0 and deleted_at is null").get().n;
          const deletingAdmins = new Set(targets.filter((u) => u.role === 'admin').map((u) => u.id)).size;
          if (activeAdmins - deletingAdmins < 1) return send(res, 400, { error: '不能删除最后一个超级管理员' });
          const at = nowIso();
          db.exec('begin immediate');
          try {
            for (const u of targets) {
              revokeAccountSessions(u.id);
              db.prepare('update users set deleted_at = ?, disabled = 1, locked_until = null, failed_attempts = 0 where id = ?')
                .run(at, u.id);
              db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
                values (?, ?, ?, ?, ?, ?)`)
                .run('user', u.id, 'account-delete', admin.userId, '软删除账号，历史成绩保留', at);
            }
            db.exec('commit');
          } catch (err) {
            db.exec('rollback');
            throw err;
          }
          return send(res, 200, { ok: true, affected: targets.length, skipped: ids.length - targets.length });
        }

        if (p === '/api/practice/availability' && method === 'POST') {
          if (!requireAuth(req, url, 'student')) return send(res, 401, { error: '需要学生身份' });
          const plan = selectPractice(await readBody(req));
          if (plan.error) return send(res, 400, { error: plan.error });
          return send(res, 200, { available: plan.available, count: plan.questions.length });
        }

        if (p === '/api/practice' && method === 'POST') {
          const body = await readBody(req);
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url, body);
          const moduleId = body.moduleId || null;
          const pointId = body.pointId || null;
          const count = body.count ?? 10;
          if (!Number.isInteger(count) || count < 1 || count > 135) return send(res, 400, { error: '题量必须是 1–135 之间的整数' });
          const user = db.prepare('select * from users where id = ? and role = ? and deleted_at is null').get(studentId, 'student');
          if (!user) return send(res, 403, { error: '学生账号不存在' });
          /* 错题专项练习：只从本人当前错题池抽题，忽略模块/考点/题型筛选 */
          let rows;
          if (body.mode === 'wrong') {
            const pool = wrongQuestionRows(studentId);
            if (!pool.length) return send(res, 400, { error: '暂无错题，完成一组练习后再来巩固' });
            rows = core.orderWrongQuestions(pool, APP_DATA.modules, count);
          } else {
            const plan = selectPractice(body);
            if (plan.error) return send(res, 400, { error: plan.error });
            rows = plan.questions;
          }
          if (!rows.length) return send(res, 400, { error: '当前筛选条件下没有可用题目' });
          const id = uid('PRC') + '-mix';
          db.prepare(`insert into practice_sessions
            (id, student_id, mode, module_id, point_id, question_ids, created_at, status)
            values (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, studentId, body.mode || 'practice', moduleId, pointId,
              JSON.stringify(rows.map((r) => r.id)), nowIso(), '进行中');
          const getRow = db.prepare('select * from questions where id = ?');
          const questions = rows.map(row => publicQuestion(getRow.get(row.id), id));
          return send(res, 201, { sessionId: id, questionIds: questions.map(q => q.id), questions,
            cases: APP_DATA.cases.filter(c => questions.some(q => q.caseId === c.id)), count: rows.length });
        }

        match = p.match(/^\/api\/practice\/([\w-]+)$/);
        if (match && method === 'GET') {
          const s = db.prepare('select * from practice_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '练习会话不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canAccess(identity, s.student_id)) return send(res, 403, { error: '无权查看他人练习' });
          const answers = db.prepare('select * from practice_answers where session_id = ?').all(s.id);
          return send(res, 200, {
            session: { id: s.id, studentId: s.student_id, mode: s.mode, questionIds: JSON.parse(s.question_ids), status: s.status },
            answers: answers.map((a) => ({
              questionId: a.question_id, answer: JSON.parse(a.answer_json),
              ...(s.status === '已结束' ? { state: a.state, earned: a.earned, full: a.full } : {})
            }))
          });
        }

        match = p.match(/^\/api\/practice\/([\w-]+)\/answers$/);
        if (match && method === 'POST') {
          const body = await readBody(req);
          const s = db.prepare('select * from practice_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '练习会话不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, s.student_id)) return send(res, 403, { error: '无权改写他人练习' });
          if (s.status !== '进行中') return send(res, 409, { error: '会话已结束，不能改写答案' });
          const q = db.prepare('select * from questions where id = ?').get(body.questionId);
          if (!q) return send(res, 404, { error: '题目不存在' });
          if (!JSON.parse(s.question_ids).includes(q.id)) return send(res, 400, { error: '题目不属于该会话' });
          const selected = core.normalizeAnswer(Array.isArray(body.answer) ? body.answer : []);
          /* 同样的选项可以安全重试，分数与解析等整组结束再返回。 */
          const existed = db.prepare('select answer_json from practice_answers where session_id = ? and question_id = ?')
            .get(s.id, q.id);
          if (existed) {
            if (JSON.stringify(JSON.parse(existed.answer_json)) !== JSON.stringify(selected)) {
              return send(res, 409, { error: '本题已作答，不能返回修改', locked: true });
            }
            return send(res, 200, { saved: true });
          }
          const graded = core.gradeQuestion(core.sessionQuestion(questionRowToObject(q), s.id), selected);
          db.prepare(`insert into practice_answers
            (session_id, question_id, answer_json, state, earned, full, updated_at)
            values (?, ?, ?, ?, ?, ?, ?)`)
            .run(s.id, q.id, JSON.stringify(selected), graded.state, graded.earned, graded.full, nowIso());
          return send(res, 200, { saved: true });
        }

        match = p.match(/^\/api\/practice\/([\w-]+)\/finish$/);
        if (match && method === 'POST') {
          const s = db.prepare('select * from practice_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '练习会话不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, s.student_id)) return send(res, 403, { error: '无权提交他人练习' });
          /* 以练习会话的归属人为准：能走到这里说明写权限已校验为本人。 */
          if (examInProgress(s.student_id)) return examBusy(res);
          const answers = db.prepare('select * from practice_answers where session_id = ?').all(s.id);
          const answerMap = {};
          answers.forEach((a) => { answerMap[a.question_id] = JSON.parse(a.answer_json); });
          const ids = JSON.parse(s.question_ids);
          const getQuestion = db.prepare('select * from questions where id = ?');
          const questions = ids.map(id => core.sessionQuestion(questionRowToObject(getQuestion.get(id)), s.id));
          /* 练习卷不折算报告分，封顶传 null。 */
          const report = core.gradePaper(answerMap, questions, APP_DATA.typeScores, null);
          if (s.status !== '已结束') {
            db.exec('BEGIN IMMEDIATE');
            try {
              recordWrongAnswers(s.student_id, answerMap, questions);
              db.prepare("update practice_sessions set status = '已结束', finished_at = ? where id = ?").run(nowIso(), s.id);
              db.exec('COMMIT');
            } catch (error) {
              db.exec('ROLLBACK');
              throw error;
            }
          }
          return send(res, 200, {
            sessionId: s.id, alreadyFinished: s.status === '已结束', raw: report.raw, full: report.full,
            report: s.mode === 'mock' ? report.report : null,
            moduleStats: report.moduleStats, unanswered: report.unanswered, wrongCount: report.wrong.length,
            review: core.practiceReview(report, questions)
          });
        }

        /* ---------------- 第 4 周：统一考试组织 ---------------- */
        if (p === '/api/admin/roster-xlsx' && method === 'POST') {
          const body = await readBody(req);
          if (!actorOf(req, url, body)) return send(res, 403, { error: '需要教师或管理员权限' });
          const data = String(body.data || '');
          if (!data) return send(res, 400, { error: '没有收到文件内容' });
          try {
            const rows = parseRosterMatrix(parseXlsx(Buffer.from(data, 'base64')));
            return send(res, 200, { rows, count: rows.length });
          } catch (error) {
            console.error('[roster-xlsx]', error.message);
            /* 超行数、超体积这类拒绝原因要让上传老师看到，不能被一句“解析失败”盖掉。 */
            return send(res, 400, { error: error.message || 'Excel 解析失败，请确认文件是标准 xlsx 且未加密' });
          }
        }

        /* 学院列表：研究生按学院组考，建场只需选学院。 */
        if (p === '/api/admin/colleges' && method === 'GET') {
          const identity = requireAuth(req, url, ['admin', 'teacher']);
          if (!identity) return send(res, 403, { error: '需要教师或管理员权限' });
          const mine = collegeOfStaff(identity);
          const colleges = db.prepare(`select c.college, count(distinct cm.student_id) as count
            from classes c left join class_members cm on cm.class_id = c.id
            where c.college is not null ${mine ? 'and c.college = ?' : ''}
            group by c.college order by c.college`).all(...(mine ? [mine] : []));
          return send(res, 200, { colleges, college: mine || null });
        }

        /* 学院学生名单：教师只能读本学院，超管按参数读任意学院。 */
        if (p === '/api/admin/college-students' && method === 'GET') {
          const identity = requireAuth(req, url, ['admin', 'teacher']);
          if (!identity) return send(res, 403, { error: '需要教师或管理员权限' });
          const mine = collegeOfStaff(identity);
          const raw = String(url.searchParams.get('college') || mine || '').trim();
          /* 超管可选“全校学生”（college=ALL）：跨学院建场或临时统一考试时使用。 */
          const all = raw === 'ALL' || raw === '';
          if (all && identity.role !== 'admin') return send(res, 400, { error: '请指定学院' });
          if (!all && mine && raw !== mine) return send(res, 403, { error: `只能查看本学院（${mine}）的学生` });
          const students = all
            ? db.prepare(`select cm.student_id as studentId, cm.name, cm.student_no as studentNo, c.college
                from class_members cm join classes c on c.id = cm.class_id join users u on u.id = cm.student_id
                where u.role = 'student' and u.deleted_at is null and u.disabled = 0
                order by cm.student_no, cm.student_id`).all()
            : db.prepare(`select cm.student_id as studentId, cm.name, cm.student_no as studentNo, c.college
                from class_members cm join classes c on c.id = cm.class_id join users u on u.id = cm.student_id
                where c.college = ? and u.role = 'student' and u.deleted_at is null and u.disabled = 0
                order by cm.student_no, cm.student_id`).all(raw);
          return send(res, 200, { college: all ? 'ALL' : raw, students });
        }

        /* 可建场班级：教师只看到本学院班级，超管看全部（学院隔离的前端数据源）。 */
        if (p === '/api/admin/classes' && method === 'GET') {
          const identity = requireAuth(req, url, ['admin', 'teacher']);
          if (!identity) return send(res, 403, { error: '需要教师或管理员权限' });
          const mine = collegeOfStaff(identity);
          const sql = `select c.id, c.name, c.college,
              (select count(*) from class_members m where m.class_id = c.id) as count
            from classes c ${mine ? 'where c.college = ?' : ''} order by c.id`;
          const classes = mine ? db.prepare(sql).all(mine) : db.prepare(sql).all();
          return send(res, 200, { classes, college: mine || null });
        }

        /* 班级学生名单：教师建场时直接勾选应考学生（无需上传文件）。 */
        match = p.match(/^\/api\/admin\/classes\/([\w-]+)\/students$/);
        if (match && method === 'GET') {
          const identity = requireAuth(req, url, ['admin', 'teacher']);
          if (!identity) return send(res, 403, { error: '需要教师或管理员权限' });
          const denied = classScopeDenied(identity, match[1]);
          if (denied) return send(res, denied.status, { error: denied.error });
          const cls = db.prepare('select id, name, college from classes where id = ?').get(match[1]);
          if (!cls) return send(res, 404, { error: '班级不存在' });
          const students = db.prepare(`select cm.student_id as studentId, cm.name, cm.student_no as studentNo
            from class_members cm join users u on u.id = cm.student_id
            where cm.class_id = ? and u.role = 'student' and u.deleted_at is null and u.disabled = 0
            order by cm.student_no, cm.student_id`).all(match[1]);
          return send(res, 200, { class: cls, students });
        }

        if (p === '/api/admin/classes/import' && method === 'POST') {
          const body = await readBody(req);
          const classId = body.classId || uid('CLS');
          const className = body.className || '未命名班级';
          const rows = Array.isArray(body.rows) ? body.rows : [];
          const result = previewRoster(rows, db, classId);
          const actor = actorOf(req, url, body) || 'A001';
          db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
            values (?, ?, ?, ?, ?, ?)`)
            .run('class', classId, body.commit ? 'import-commit' : 'import-preview',
              actor, `${rows.length} 条，${result.errors.length} 处错误`, nowIso());
          /* 预检只读，不写班级、成员或账号。 */
          if (!body.commit) return send(res, 200, { ...result, classId, committed: false });
          if (!result.ok) {
            const first = result.errors[0];
            const detail = first ? `第 ${first.line} 行：${first.message}` : '';
            return send(res, 200, {
              ...result, classId, committed: false,
              error: `名单预检未通过${detail ? `（${detail}）` : ''}，共 ${result.errors.length} 处`
            });
          }
          db.prepare('insert or ignore into classes (id, name, created_at) values (?, ?, ?)')
            .run(classId, className, nowIso());
          const insMember = db.prepare('insert or replace into class_members (class_id, student_id, name, student_no) values (?, ?, ?, ?)');
          /* 账号由管理员预先创建，导入只负责建立班级成员关系，不再建号。 */
          const imported = [];
          rows.forEach((r) => {
            const account = String(r['账号'] || r['学号'] || '').trim();
            const studentNo = String(r['学号'] || '').trim();
            const name = String(r['姓名'] || '').trim();
            insMember.run(classId, account, name, studentNo);
            imported.push({ student_id: account, name });
          });
          syncStudentNames(db, imported);
          return send(res, 200, { ...result, classId, committed: true, count: rows.length });
        }

        /* ---- 压测临时数据维护（仅超管）------------------------------------
           临时账号固定为 LT###（三位序号），临时场次固定以 [E2E] 开头。
           创建与清理都只认这两个特征，因此即使误调用也不会碰到正式账号和正式场次。 */
        if (p === '/api/admin/maintenance/test-students' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要管理员权限' });
          const body = await readBody(req);
          const count = Number(body.count);
          const password = String(body.password || '');
          if (!Number.isInteger(count) || count < 1 || count > 500) {
            return send(res, 400, { error: '临时账号数量需为 1–500 的整数' });
          }
          if (password.length < 8) return send(res, 400, { error: '临时账号口令至少 8 位' });
          /* 同一批账号共用一次散列结果：scrypt 不便宜，200 个逐个算会白等十几秒。 */
          const hash = hashPassword(password);
          const upsert = db.prepare(`insert into users (id, name, role, password_hash) values (?, ?, 'student', ?)
            on conflict(id) do update set name = excluded.name, role = 'student', password_hash = excluded.password_hash,
              disabled = 0, must_change = 0, failed_attempts = 0, locked_until = null`);
          db.exec('begin immediate');
          let changed = 0;
          try {
            for (let i = 1; i <= count; i += 1) {
              changed += upsert.run('LT' + String(i).padStart(3, '0'), '压测学生 ' + i, hash).changes;
            }
            db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
              values (?, ?, ?, ?, ?, ?)`)
              .run('user', 'LT###', 'provision-test', admin.userId, count + ' 个临时账号', nowIso());
            db.exec('commit');
          } catch (err) {
            db.exec('rollback');
            throw err;
          }
          return send(res, 200, { ok: true, count, changed, prefix: 'LT' });
        }

        if (p === '/api/admin/maintenance/purge-test-data' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要管理员权限' });
          const body = await readBody(req);
          if (body.confirm !== 'PURGE-E2E') {
            return send(res, 400, { error: '需要 confirm: "PURGE-E2E" 才能清理' });
          }
          const removed = { sessions: 0, attempts: 0, answers: 0, reports: 0, accounts: 0, members: 0, tokens: 0 };
          db.exec('begin immediate');
          try {
            const sessions = db.prepare("select id from exam_sessions where name like '[E2E]%'").all();
            for (const s of sessions) {
              removed.answers += db.prepare('delete from exam_answers where attempt_id in (select id from exam_attempts where session_id = ?)').run(s.id).changes;
              removed.reports += db.prepare('delete from exam_reports where attempt_id in (select id from exam_attempts where session_id = ?)').run(s.id).changes;
              db.prepare('delete from regrade_logs where attempt_id in (select id from exam_attempts where session_id = ?)').run(s.id);
              db.prepare('delete from appeals where attempt_id in (select id from exam_attempts where session_id = ?)').run(s.id);
              db.prepare('delete from exam_anomalies where session_id = ?').run(s.id);
              db.prepare('delete from session_regrade_logs where session_id = ?').run(s.id);
              removed.tokens += db.prepare('delete from export_tokens where session_id = ?').run(s.id).changes;
              removed.attempts += db.prepare('delete from exam_attempts where session_id = ?').run(s.id).changes;
              db.prepare('delete from exam_sessions where id = ?').run(s.id);
              removed.sessions += 1;
            }
            /* 账号只在「已无任何答卷引用」时才删，避免误删仍在用的账号。 */
            const accounts = db.prepare("select id from users where id glob 'LT[0-9][0-9][0-9]'").all();
            for (const u of accounts) {
              if (db.prepare('select 1 from exam_attempts where student_id = ? limit 1').get(u.id)) continue;
              removed.members += db.prepare('delete from class_members where student_id = ?').run(u.id).changes;
              db.prepare('delete from practice_answers where session_id in (select id from practice_sessions where student_id = ?)').run(u.id);
              db.prepare('delete from practice_sessions where student_id = ?').run(u.id);
              db.prepare('delete from mock_answers where session_id in (select id from mock_sessions where student_id = ?)').run(u.id);
              db.prepare('delete from mock_reports where session_id in (select id from mock_sessions where student_id = ?)').run(u.id);
              db.prepare('delete from mock_sessions where student_id = ?').run(u.id);
              db.prepare('delete from wrong_records where student_id = ?').run(u.id);
              db.prepare('delete from learning_progress where student_id = ?').run(u.id);
              db.prepare('delete from user_usage where user_id = ?').run(u.id);
              db.prepare('delete from auth_sessions where user_id = ?').run(u.id);
              removed.accounts += db.prepare('delete from users where id = ?').run(u.id).changes;
            }
            db.prepare("delete from class_members where class_id like 'LTE2E%'").run();
            db.prepare("delete from classes where id like 'LTE2E%'").run();
            db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
              values (?, ?, ?, ?, ?, ?)`)
              .run('session', '[E2E]', 'purge-test', admin.userId, JSON.stringify(removed), nowIso());
            db.exec('commit');
          } catch (err) {
            db.exec('rollback');
            throw err;
          }
          return send(res, 200, { ok: true, removed });
        }

        if (p === '/api/admin/sessions' && method === 'GET') {
          const identity = requireAuth(req, url, ['admin', 'teacher']);
          /* 学院隔离：教师默认只看到本学院班级的场次；显式 scope=all 时开放全校只读视图；超管看全部。 */
          const scopeAll = String(url.searchParams.get('scope') || '') === 'all';
          const mine = collegeOfStaff(identity);
          const crossReadAllowed = !!identity && identity.role === 'teacher' && scopeAll;
          const visible = crossReadAllowed ? null : visibleSessionIds(identity);
          const sessions = db.prepare(`select s.id, s.name, s.class_id, s.college, s.status, s.start_at, s.end_at, s.created_by,
              (select count(*) from exam_attempts a where a.session_id = s.id) as entered,
              (select count(*) from exam_attempts a where a.session_id = s.id
                 and a.status = '作答中' and a.locked_at is null) as taking
            from exam_sessions s where (? = 0 or s.id <> ?) order by s.created_at desc, s.id desc`)
            .all(Number(process.env.REQUIRE_AUTH === '1'), 'SES-DEMO-C001')
            .filter(s => !visible || visible.has(s.id))
            .map(s => {
              /* 外院场次在全校视图里只读：前端据此隐藏/置灰发布、收卷、补时、删除、导出等入口。 */
              const college = collegeOfSession(s);
              const readOnly = !!identity && identity.role === 'teacher' && college !== mine;
              return {
                id: s.id, name: s.name, class_id: s.class_id, status: s.status, start_at: s.start_at, end_at: s.end_at,
                college: college || '',
                readOnly,
                progress: progressOf(s, s.taking > 0),
                deletable: !readOnly && staffCanDelete(identity, s, s.entered),
                deleteBlockedReason: readOnly ? '外院场次仅可查看报表，操作请由本学院教师或超级管理员进行' : deleteBlockedReason(identity, s, s.entered)
              };
            });
          return send(res, 200, { scope: crossReadAllowed ? 'all' : 'college', college: mine || null, sessions });
        }

        if (p === '/api/admin/sessions/roster-preview' && method === 'POST') {
          const identity = requireAuth(req, url, ['admin', 'teacher']);
          const body = await readBody(req);
          const mine = collegeOfStaff(identity);
          const wanted = String(body.college || '').trim()
            || (body.classId ? (classCollegeRow.get(String(body.classId).trim())?.college || '') : '')
            || mine || '';
          if (mine && wanted && wanted !== mine) {
            return send(res, 403, { error: `只能使用本学院（${mine}）的名单，不能跨学院组考` });
          }
          /* 兼容旧调用：管理员不指定学院且不传班级时预览全部学生。 */
          const roster = String(body.classId || '').trim()
            ? sessionRoster({ ...body, college: '' })
            : sessionRoster({ ...body, college: wanted });
          if (roster.error) return send(res, 400, { error: roster.error, errors: roster.errors || [], warnings: roster.warnings || [] });
          const rosterDenied = rosterScopeDenied(identity, roster.members, wanted);
          if (rosterDenied) return send(res, rosterDenied.status, { error: rosterDenied.error });
          return send(res, 200, { scope: roster.scope, college: wanted, rosterCount: roster.members.length, warnings: roster.warnings || [] });
        }

        if (p === '/api/admin/sessions' && method === 'POST') {
          const body = await readBody(req);
          const staff = requireAuth(req, url, ['admin', 'teacher']);
          if (!staff) return send(res, 403, { error: '需要教师或管理员权限' });
          /* 记下创建人：普通教师只能删除本人建且未开考的草稿场次。 */
          const creator = staff.legacy ? (actorOf(req, url) || null) : staff.userId;
          /* 学院组考：教师锁定本人学院；超管必须指定学院。研究生没有班级，不再要求选班。
             兼容旧调用：只传 classId 时按该班级的学院推断。 */
          const mine = collegeOfStaff(staff);
          const legacyClassId = String(body.classId || '').trim();
          const bodyCollege = String(body.college || '').trim()
            || (legacyClassId ? (classCollegeRow.get(legacyClassId)?.college || '') : '');
          if (mine && bodyCollege && bodyCollege !== mine) {
            return send(res, 403, { error: `只能为本人学院（${mine}）开设场次，不能跨学院组考` });
          }
          const targetCollege = mine || bodyCollege;
          /* 兼容旧调用：只给 classId 或只给名单时允许创建无学院场次（仅超管可见）。 */
          const hasRoster = Array.isArray(body.rosterRows) || Array.isArray(body.studentIds);
          if (!targetCollege && !legacyClassId && !hasRoster) return send(res, 400, { error: '请选择开考学院' });
          if (targetCollege && !db.prepare('select 1 from classes where college = ? limit 1').get(targetCollege)) {
            return send(res, 400, { error: '学院不存在：' + targetCollege });
          }
          /* 名单先按学院预筛，避免被“跨班冲突”的通用预检错误掩盖学院越界。 */
          if (Array.isArray(body.rosterRows)) {
            const pendingIds = body.rosterRows
              .map((r) => String(r?.['账号'] ?? r?.['学号'] ?? r?.studentId ?? '').trim())
              .filter(Boolean);
            const earlyDenied = rosterScopeDenied(staff, pendingIds.map((student_id) => ({ student_id })), targetCollege);
            if (earlyDenied) return send(res, earlyDenied.status, { error: earlyDenied.error });
          }
          const roster = sessionRoster(legacyClassId ? { ...body, college: '' } : { ...body, college: targetCollege });
          if (roster.error) return send(res, 400, { error: roster.error, errors: roster.errors || [], warnings: roster.warnings || [] });
          const {classId, members} = roster;
          const rosterDenied = rosterScopeDenied(staff, members, targetCollege);
          if (rosterDenied) return send(res, rosterDenied.status, { error: rosterDenied.error });
          const start = Date.parse(body.startAt);
          const end = Date.parse(body.endAt);
          const resultTime = body.resultVisibleAt ? Date.parse(body.resultVisibleAt) : null;
          const analysisTime = body.analysisVisibleAt ? Date.parse(body.analysisVisibleAt) : null;
          if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start ||
              (resultTime !== null && (!Number.isFinite(resultTime) || resultTime < start)) ||
              (analysisTime !== null && (!Number.isFinite(analysisTime) || analysisTime < Math.max(end, resultTime ?? 0)))) {
            return send(res, 400, { error: '解析不得早于原定结束时间或出分时间；请检查场次安排' });
          }
          if (body.paperId === 'DEMO') return send(res, 400, { error: '演示短卷已下架，请选择随机整卷' });
          /* STD-2026 是固定样卷：40 道单选答案全为 B、多选全为 ACD、判断全为 B、案例全为 A，
             直接建场会让「盲填固定字母」拿到满分。该卷只用于结构校验，不开放正式组卷。 */
          if (body.paperId === 'STD-2026') {
            return send(res, 400, { error: '标准卷 STD-2026 仅用于结构校验，不能用于正式考试；请选择「按标准卷比例随机组卷」' });
          }
          /* 显式题量用于短卷与测试；未指定时按通知比例组 135 题 */
          const explicitCount = Number(body.questionCount) > 0
            ? Math.max(1, Math.min(135, Math.trunc(Number(body.questionCount)))) : 0;
          const paperDef = { ...APP_DATA.paper, id: 'RANDOM-NOTICE-2026', caseGroups: 12 };
          const getRow = db.prepare('select * from questions where id = ?');
          /* BUG-01：显式题量也按题型配比分层抽样，短卷满分随实际配比计算。 */
          let questionIds;
          if (explicitCount) {
            const drawn = drawPaperByCount(explicitCount);
            questionIds = drawn.ids;
            paperDef.totalScore = drawnTotalScore(questionIds.length, drawn.typeCounts);
            paperDef.typeCounts = drawn.typeCounts;
            paperDef.caseGroups = drawn.caseGroups;
          } else {
            questionIds = drawPaperQuestions();
          }
          const selected = questionIds.map((qid) => questionRowToObject(getRow.get(qid))).filter(Boolean);
          if (!selected.length) return send(res, 409, { error: '当前可抽题量不足以组成满足题型和模块要求的完整试卷' });
          const id = uid('SES') + (explicitCount ? '' : '-mix');
          const paperSnapshot = freezeExamPaper(id, selected, paperDef);
          db.exec('begin immediate');
          try {
            if (Array.isArray(body.rosterRows)) {
              if (roster.saveClass) {
                db.prepare('insert or ignore into classes (id, name, created_at) values (?, ?, ?)').run(classId, classId, nowIso());
                const addMember = db.prepare('insert or replace into class_members (class_id, student_id, name, student_no) values (?, ?, ?, ?)');
                members.forEach(row => addMember.run(classId, row.student_id, row.name, row.student_no));
              }
              /* 名单给了姓名就同步为账号显示名（学生端页头、成绩页都用它）；
                 没给姓名不动原值，账号里的占位名保持原样。 */
              syncStudentNames(db, members);
              /* 不再自动创建账号：预检已保证每个账号都存在且是学生，避免空密码账号。 */
            }
            db.prepare(`insert into exam_sessions
            (id, name, class_id, college, paper_id, start_at, end_at, status, result_visible_at, analysis_visible_at,
             roster_snapshot, paper_snapshot, created_at, created_by)
            values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, body.name || '统一模考场次', classId, targetCollege || null, paperSnapshot.id,
              new Date(start).toISOString(), new Date(end).toISOString(), '草稿',
              /* 未指定出分时间时存空值（NULL 表示交卷即出分）；答案与解析仍由 analysis_visible_at 控制，默认等到原定结束。 */
              resultTime !== null ? new Date(resultTime).toISOString() : null,
              new Date(analysisTime ?? Math.max(end, resultTime ?? 0)).toISOString(),
              JSON.stringify(members), JSON.stringify(paperSnapshot), nowIso(), creator);
            db.exec('commit');
          } catch (error) {
            db.exec('rollback');
            throw error;
          }
          return send(res, 201, {
            sessionId: id, name: body.name || '统一模考场次', classId,
            rosterCount: members.length, questionCount: questionIds.length, status: '草稿'
          });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/reopen$/);
        if (match && method === 'POST') {
          const staff = requireAuth(req, url, ['admin', 'teacher']);
          if (!staff) return send(res, 403, { error: '需要教师或管理员权限' });
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(staff, s);
          if (scope) return send(res, scope.status, { error: scope.error });
          const entered = db.prepare("select count(*) n from exam_attempts where session_id = ?").get(s.id).n;
          if (entered) return send(res, 409, { error: '已有学生入场，不能撤回为草稿；请新建场次' });
          db.prepare("update exam_sessions set status = '草稿', published_at = null where id = ?").run(s.id);
          return send(res, 200, { ok: true, sessionId: s.id, status: '草稿' });
        }

        /* 修改草稿场次：名称、学院/名单、试卷（可选重抽）、时间与出分/解析时间都可改。
           仅限「草稿」且无人入场——一旦发布或有人入场，必须走撤回/新建，避免改卷改人影响现场。 */
        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)$/);
        if (match && method === 'PATCH') {
          const staff = requireAuth(req, url, ['admin', 'teacher']);
          if (!staff) return send(res, 403, { error: '需要教师或管理员权限' });
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(staff, s);
          if (scope) return send(res, scope.status, { error: scope.error });
          if (s.status !== '草稿') return send(res, 409, { error: '只有草稿场次可以修改；已发布的场次请先「撤回为草稿」' });
          const entered = db.prepare('select count(*) n from exam_attempts where session_id = ?').get(s.id).n;
          if (entered) return send(res, 409, { error: '已有学生入场，不能修改；请新建场次' });
          const body = await readBody(req);
          const mine = collegeOfStaff(staff);
          const legacyClassId = String(body.classId || '').trim();
          const bodyCollege = String(body.college || '').trim()
            || (legacyClassId ? (classCollegeRow.get(legacyClassId)?.college || '') : '');
          if (mine && bodyCollege && bodyCollege !== mine) {
            return send(res, 403, { error: `只能修改本人学院（${mine}）的场次，不能跨学院组考` });
          }
          const targetCollege = mine || bodyCollege || (String(s.college || '').trim());
          /* 名单：显式传了 studentIds/rosterRows 才重建，否则沿用原名单。 */
          let roster = { classId: s.class_id, members: JSON.parse(s.roster_snapshot) };
          if (Array.isArray(body.studentIds) || Array.isArray(body.rosterRows)) {
            const next = sessionRoster(legacyClassId ? { ...body, college: '' } : { ...body, college: targetCollege });
            if (next.error) return send(res, 400, { error: next.error, errors: next.errors || [], warnings: next.warnings || [] });
            const denied = rosterScopeDenied(staff, next.members, targetCollege);
            if (denied) return send(res, denied.status, { error: denied.error });
            roster = next;
          }
          let start = body.startAt ? Date.parse(body.startAt) : Date.parse(s.start_at);
          let end = body.endAt ? Date.parse(body.endAt) : Date.parse(s.end_at);
          let resultTime = body.resultVisibleAt !== undefined
            ? (body.resultVisibleAt ? Date.parse(body.resultVisibleAt) : null)
            : (s.result_visible_at ? Date.parse(s.result_visible_at) : null);
          let analysisTime = body.analysisVisibleAt !== undefined
            ? (body.analysisVisibleAt ? Date.parse(body.analysisVisibleAt) : null)
            : Date.parse(s.analysis_visible_at);
          if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
            return send(res, 400, { error: '请检查场次起止时间：结束必须晚于开始' });
          }
          /* 改了开考时间后，旧的出分/解析时点可能落到开始之前，这里自动顺延而不是拦下整次保存。 */
          if (resultTime !== null && (!Number.isFinite(resultTime) || resultTime < start)) resultTime = start;
          const floor = Math.max(end, resultTime ?? 0);
          if (analysisTime !== null && (!Number.isFinite(analysisTime) || analysisTime < floor)) analysisTime = floor;
          /* 试卷：显式要求重抽时才换卷，避免只改名字也把整卷打散。 */
          let paperId = s.paper_id;
          let paperSnapshot = JSON.parse(s.paper_snapshot);
          if (body.redrawPaper === true) {
            if (body.paperId === 'DEMO' || body.paperId === 'STD-2026') {
              return send(res, 400, { error: '该试卷不开放正式组卷，请选择「按标准卷比例随机组卷」' });
            }
            const explicitCount = Number(body.questionCount) > 0
              ? Math.max(1, Math.min(135, Math.trunc(Number(body.questionCount)))) : 0;
            const paperDef = { ...APP_DATA.paper, id: 'RANDOM-NOTICE-2026', caseGroups: 12 };
            const getRow = db.prepare('select * from questions where id = ?');
            let questionIds;
            if (explicitCount) {
              const drawn = drawPaperByCount(explicitCount);
              questionIds = drawn.ids;
              paperDef.totalScore = drawnTotalScore(questionIds.length, drawn.typeCounts);
              paperDef.typeCounts = drawn.typeCounts;
              paperDef.caseGroups = drawn.caseGroups;
            } else {
              questionIds = drawPaperQuestions();
            }
            const selected = questionIds.map((qid) => questionRowToObject(getRow.get(qid))).filter(Boolean);
            if (!selected.length) return send(res, 409, { error: '当前可抽题量不足以组成满足题型和模块要求的完整试卷' });
            paperSnapshot = freezeExamPaper(s.id, selected, paperDef);
            paperId = paperSnapshot.id;
          }
          const name = String(body.name || s.name || '统一模考场次').trim().slice(0, 80) || '统一模考场次';
          db.prepare(`update exam_sessions set name = ?, class_id = ?, college = ?, paper_id = ?,
            start_at = ?, end_at = ?, result_visible_at = ?, analysis_visible_at = ?,
            roster_snapshot = ?, paper_snapshot = ? where id = ?`)
            .run(name, roster.classId || s.class_id, targetCollege || null, paperId,
              new Date(start).toISOString(), new Date(end).toISOString(),
              resultTime !== null ? new Date(resultTime).toISOString() : null,
              new Date(analysisTime ?? Math.max(end, resultTime ?? 0)).toISOString(),
              JSON.stringify(roster.members), JSON.stringify(paperSnapshot), s.id);
          return send(res, 200, {
            ok: true, sessionId: s.id, name, classId: roster.classId || s.class_id,
            rosterCount: roster.members.length,
            questionCount: (paperSnapshot.questionIds || []).length, status: '草稿'
          });
        }

        /* 删除场次：超管可删任意场次；普通教师只能删本人创建、仍是草稿且无人入场的场次。
           必须回填完整场次名确认，删除前自动留一份快照。
           场次的答卷、成绩、答案、申诉、异常、导出令牌与会话内改分记录一并清理，避免留孤儿数据。 */
        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)$/);
        if (match && method === 'DELETE') {
          const staff = requireAuth(req, url, ['admin', 'teacher']);
          if (!staff) return send(res, 403, { error: '需要教师或管理员权限' });
          const target = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!target) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(staff, target);
          if (scope) return send(res, scope.status, { error: scope.error });
          /* 永久删除会连答卷与成绩一起清掉，普通教师只保留清理自己未开考草稿的能力。 */
          const enteredNow = db.prepare('select count(*) n from exam_attempts where session_id = ?').get(target.id).n;
          const blocked = deleteBlockedInfo(staff, target, enteredNow);
          if (blocked) return send(res, blocked.status, { error: blocked.error });
          const body = await readBody(req);
          const confirmName = typeof body.confirmName === 'string' ? body.confirmName.trim() : '';
          if (confirmName !== target.name) {
            return send(res, 400, { error: '请输入完整场次名称以确认删除', needConfirm: target.name });
          }
          const attemptIds = db.prepare('select id from exam_attempts where session_id = ?').all(target.id).map(r => r.id);
          const reportCount = db.prepare('select count(*) n from exam_reports where attempt_id in (select id from exam_attempts where session_id = ?)').get(target.id).n;
          let snapshot = null;
          if (!backup.disabled) {
            try {
              const snap = await createSnapshot(db, { dir: backup.dir, keep: backup.keep, source: backup.source });
              if (snap.skipped) return send(res, 507, { error: '备份空间不足，已取消删除：' + snap.skipped });
              snapshot = snap.name || null;
            } catch (err) {
              console.error('[backup] 删除场次前快照失败', err.message);
              return send(res, 500, { error: '删除前备份失败，已取消删除：' + err.message });
            }
          }
          db.exec('begin immediate');
          try {
            const delAnswers = db.prepare('delete from exam_answers where attempt_id = ?');
            const delAppeals = db.prepare('delete from appeals where attempt_id = ?');
            attemptIds.forEach(id => { delAnswers.run(id); delAppeals.run(id); });
            db.prepare('delete from exam_reports where attempt_id in (select id from exam_attempts where session_id = ?)').run(target.id);
            db.prepare('delete from exam_anomalies where session_id = ?').run(target.id);
            db.prepare('delete from exam_attempts where session_id = ?').run(target.id);
            db.prepare('delete from export_tokens where session_id = ?').run(target.id);
            db.prepare('delete from session_regrade_logs where session_id = ?').run(target.id);
            db.prepare('delete from exam_sessions where id = ?').run(target.id);
            db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
              values (?, ?, ?, ?, ?, ?)`)
              .run('session', target.id, 'delete-session', staff.userId || 'system',
                JSON.stringify({ name: target.name, attempts: attemptIds.length, reports: reportCount, snapshot }), nowIso());
            db.exec('commit');
          } catch (err) {
            db.exec('rollback');
            throw err;
          }
          return send(res, 200, {
            ok: true, sessionId: target.id, name: target.name,
            removed: { attempts: attemptIds.length, reports: reportCount }, snapshot
          });
        }

        /* 清空测试数据：只保留账号、班级名单与题库内容，其余业务数据全部清空。
           需要管理员本人密码 + 固定确认词，执行前自动快照；不可撤销。 */
        if (p === '/api/admin/test-data' && method === 'GET') {
          if (!requireAuth(req, url, 'admin')) return send(res, 403, { error: '需要超级管理员权限' });
          const cleared = TEST_DATA_TABLES.map(table => ({
            /* 上次清空留下的审计记录不算“待清理数据”，否则清完永远显示 1 条。 */
            table, rows: table === 'review_logs'
              ? db.prepare("select count(*) n from review_logs where action <> 'reset'").get().n
              : db.prepare(`select count(*) n from ${table}`).get().n
          }));
          return send(res, 200, {
            total: cleared.reduce((sum, item) => sum + item.rows, 0),
            tables: cleared,
            keep: { students: db.prepare("select count(*) n from users where role='student' and deleted_at is null").get().n,
              teachers: db.prepare("select count(*) n from users where role='teacher' and deleted_at is null").get().n,
              admins: db.prepare("select count(*) n from users where role='admin' and deleted_at is null").get().n,
              classes: db.prepare('select count(*) n from classes').get().n,
              members: db.prepare('select count(*) n from class_members').get().n,
              questions: db.prepare('select count(*) n from questions').get().n }
          });
        }

        if (p === '/api/admin/test-data/reset' && method === 'POST') {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const body = await readBody(req);
          if (String(body.confirmText || '').trim() !== '清空测试数据') {
            return send(res, 400, { error: '请按提示输入确认词「清空测试数据」' });
          }
          const self = db.prepare('select password_hash from users where id = ? and deleted_at is null').get(admin.userId);
          const pwd = typeof body.adminPassword === 'string' ? body.adminPassword : '';
          if (!self || !pwd || !await scryptGate(() => verifyPasswordAsync(pwd, self.password_hash))) {
            return send(res, 401, { error: '管理员密码不正确' });
          }
          let snapshot = null;
          if (!backup.disabled) {
            try {
              const snap = await createSnapshot(db, { dir: backup.dir, keep: backup.keep, source: backup.source });
              if (snap.skipped) return send(res, 507, { error: '备份空间不足，已取消清空：' + snap.skipped });
              snapshot = snap.name || null;
            } catch (err) {
              console.error('[backup] 清空测试数据前快照失败', err.message);
              return send(res, 500, { error: '清空前备份失败，已取消：' + err.message });
            }
          }
          const removed = {};
          db.exec('begin immediate');
          try {
            TEST_DATA_TABLES.forEach(table => {
              removed[table] = db.prepare(`delete from ${table}`).run().changes;
            });
            /* 令所有已签发的登录令牌立即失效：令牌校验看 users.auth_generation，
               只清 auth_sessions 不足以让其他设备掉线。当前管理员也会被登出。 */
            removed.authGeneration = db.prepare('update users set auth_generation = auth_generation + 1').run().changes;
            /* 清空后补一条审计记录：谁在什么时候清了多少行，备份文件名是什么。 */
            db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
              values (?, ?, ?, ?, ?, ?)`)
              .run('system', 'test-data', 'reset', admin.userId || 'system',
                JSON.stringify({ removed, snapshot }), nowIso());
            db.exec('commit');
          } catch (err) {
            db.exec('rollback');
            throw err;
          }
          return send(res, 200, { ok: true, removed, snapshot, signedOut: true });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/publish$/);
        if (match && method === 'POST') {
          const sessionId = match[1];
          const publishTarget = db.prepare('select * from exam_sessions where id = ?').get(sessionId);
          if (!publishTarget) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(requireAuth(req, url, ['admin', 'teacher']), publishTarget);
          if (scope) return send(res, scope.status, { error: scope.error });
          const operator = actorOf(req, url) || 'A001';
          const result = await durableExamWrite(() => {
            const s = db.prepare('select * from exam_sessions where id = ?').get(sessionId);
            if (!s) return { status: 404, body: { error: '场次不存在' } };
            if (s.status !== '草稿') return { status: 409, body: { error: '场次已发布或已结束' } };
            const paper = frozenPaper(s).snap;
            const at = nowIso();
            if (paper.makeupOf) {
              if (!paper.startsOnPublish) {
                return { status: 409, body: { error: '该草稿由旧版复用原卷生成，请从原场次重新创建独立补考。' } };
              }
              const end = new Date(Date.parse(at) + paper.durationMinutes * 60000).toISOString();
              db.prepare(`update exam_sessions set status='已发布候场', published_at=?, start_at=?, end_at=?,
                result_visible_at=?, analysis_visible_at=? where id=?`).run(at, at, end, end, end, s.id);
            } else db.prepare("update exam_sessions set status = '已发布候场', published_at = ? where id = ?").run(at, s.id);
            db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
              values (?, ?, ?, ?, ?, ?)`)
              .run('session', s.id, 'publish', operator, '冻结名单与试卷版本', at);
            return { status: 200, body: { ok: true, sessionId: s.id, status: '已发布候场' } };
          });
          return send(res, result.status, result.body);
        }

        if (p === '/api/sessions' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          /* BUG-02：草稿场次只在教师端可见；学生端由服务端强制过滤，不依赖前端隐藏。 */
          const sessions = db.prepare("select * from exam_sessions where status <> '草稿' and (? = 0 or id <> ?) order by start_at desc")
            .all(Number(process.env.REQUIRE_AUTH === '1'), 'SES-DEMO-C001')
            .filter((s) => JSON.parse(s.roster_snapshot).some((m) => m.student_id === studentId))
            .map((s) => {
              const attempt = db.prepare('select * from exam_attempts where session_id = ? and student_id = ?').get(s.id, studentId);
              let state = '候场';
              if (s.status === '草稿') state = '草稿';
              else if (['已收卷', '已发布成绩'].includes(s.status)) state = '已收卷';
              else if (attempt && !attempt.locked_at && Date.now() < Date.parse(attempt.deadline_at)) state = '进行中';
              else if (Date.now() > new Date(s.end_at).getTime()) state = attempt && attempt.locked_at ? '已结束' : '已收卷';
              else if (Date.now() >= new Date(s.start_at).getTime()) state = attempt ? '进行中' : '可开考';
              if (attempt && attempt.locked_at) state = visibilityOf(s).resultVisible ? '已交卷 · 成绩已公布' : '已交卷待公布';
              return {
                id: s.id, name: s.name, startAt: s.start_at, endAt: s.end_at,
                status: s.status, state, resultVisibleAt: s.result_visible_at,
                analysisVisibleAt: s.analysis_visible_at, hasAttempt: !!attempt
              };
            });
          return send(res, 200, { sessions });
        }

        match = p.match(/^\/api\/sessions\/([\w-]+)\/enter$/);
        if (match && method === 'POST') {
          const body = await readBody(req);
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url, body);
          const s = sessionMeta.get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          if (!rosterIds(s).has(studentId)) return send(res, 403, { error: '不在本场名单中' });
          const reply = await durableExamWrite(() => {
            const session = sessionMeta.get(s.id);
            if (session.status !== '已发布候场') return { status: 409, body: { error: '场次未发布' } };
            const now = Date.now();
            if (now < Date.parse(session.start_at)) return { status: 425, body: { error: '尚未开考，候场中' } };
            const existing = attemptForStudent.get(s.id, studentId);
            if (!existing && now > Date.parse(session.end_at)) return { status: 410, body: { error: '场次已结束，不能入场' } };
            const id = existing?.id || uid('ATT');
            if (!existing) addExamAttempt.run(id, s.id, studentId, nowIso(), session.end_at);
            /* BUG-03：回执与考场页头必须显示真实场次名，不能靠前端默认文案兜底。 */
            const frozen = frozenPaper(session);
            const questionIds = questionIdsFor(s.id);
            return { status: existing ? 200 : 201, body: {
              reused: !!existing, attemptId: id, status: existing?.status || '作答中',
              deadlineAt: existing?.deadline_at || session.end_at, receiptNo: existing?.receipt_no || null,
              sessionId: s.id, sessionName: session.name,
              questionCount: questionIds.length,
              durationMinutes: frozen?.snap?.durationMinutes || 120,
              totalScore: frozen?.snap?.totalScore ?? null,
              caseGroups: frozen?.snap?.caseGroups ?? null,
              questionIds, cursor: existing?.cursor || 0,
              navigationRevision: existing?.navigation_revision || 0
            } };
          });
          return send(res, reply.status, reply.status < 300 ? { ...reply.body, serverTime: nowIso() } : reply.body);
        }

        match = p.match(/^\/api\/attempts\/([\w-]+)\/answers$/);
        if (match && (method === 'PATCH' || method === 'POST')) {
          const body = await readBody(req);
          const a = db.prepare('select * from exam_attempts where id = ?').get(match[1]);
          if (!a) return send(res, 404, { error: '答卷不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, a.student_id)) return send(res, 403, { error: '无权改写他人答卷' });
          if (a.status !== '作答中') return send(res, 409, { error: '答卷已锁定，不能改写' });
          if (Date.now() >= Date.parse(a.deadline_at)) return send(res, 409, { error: '已过统一截止时间' });
          const s = db.prepare('select * from exam_sessions where id = ?').get(a.session_id);
          const paperIds = JSON.parse(s.paper_snapshot).questionIds;
          if (!paperIds.includes(body.questionId)) {
            return send(res, 400, { error: '题目不属于该场次试卷' });
          }
          const current = db.prepare('select revision, answer_json from exam_answers where attempt_id = ? and question_id = ?')
            .get(a.id, body.questionId);
          const expected = current ? current.revision + 1 : 1;
          if (body.revision !== undefined && Number(body.revision) !== expected) {
            return send(res, 409, { error: '修订号冲突', serverRevision: expected, serverAnswer: current ? JSON.parse(current.answer_json) : [] });
          }
          const selected = core.normalizeAnswer(Array.isArray(body.answer) ? body.answer : []);
          db.prepare(`insert into exam_answers (attempt_id, question_id, answer_json, revision, updated_at)
            values (?, ?, ?, ?, ?)
            on conflict(attempt_id, question_id) do update set
              answer_json = excluded.answer_json, revision = excluded.revision, updated_at = excluded.updated_at`)
            .run(a.id, body.questionId, JSON.stringify(selected), expected, nowIso());
          return send(res, 200, { questionId: body.questionId, revision: expected, answer: selected, savedAt: nowIso(), state: '已保存' });
        }

        /* 批量保存：把多题的逐次提交合并为一次请求，单事务落库。
           发布网关的单请求固定开销远高于数据库写入，合并请求是降低整体时长的关键。
           逐题仍按 revision 乐观锁校验，冲突项单独回传，语义与单题接口一致。 */
        match = p.match(/^\/api\/attempts\/([\w-]+)\/answers\/batch$/);
        if (match && method === 'POST') {
          const body = await readBody(req);
          const a = currentAttempt.get(match[1]);
          if (!a) return send(res, 404, { error: '答卷不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, a.student_id)) return send(res, 403, { error: '无权改写他人答卷' });
          if (!Array.isArray(body.items) || !body.items.length || body.items.length > 40) {
            return send(res, 400, { error: '一次请提交 1 至 40 题' });
          }
          const result = await durableExamWrite(() => {
            const closed = examWriteFailure(currentAttempt.get(a.id));
            if (closed) return { status: 409, body: closed };
            const saved = saveExamItems(a.id, frozenPaper({ id: a.session_id }).idSet, body.items);
            return { status: 200, body: { ...saved, state: saved.failed ? '部分已保存' : '已保存' } };
          });
          return send(res, result.status, result.body);
        }

        match = p.match(/^\/api\/attempts\/([\w-]+)\/advance$/);
        if (match && method === 'POST') {
          const body = await readBody(req);
          const a = currentAttempt.get(match[1]);
          if (!a) return send(res, 404, { error: '答卷不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, a.student_id)) return send(res, 403, { error: '无权改写他人答卷' });
          const items = body.items ?? [];
          if (!Array.isArray(items) || items.length > 40) return send(res, 400, { error: '最多可同时保存 40 道题' });
          const paper = frozenPaper({ id: a.session_id });
          const ids = paper.snap.questionIds;
          const target = navigationIndex(ids, body);
          if (target === null) return send(res, 400, { error: '题号不属于该场次试卷' });
          const result = await durableExamWrite(() => {
            const current = currentAttempt.get(a.id);
            const closed = examWriteFailure(current);
            if (closed) return { status: 409, body: closed };
            const previous = current.navigation_revision;
            const revision = body.navigationRevision;
            const replay = revision === previous - 1 && target === current.cursor;
            if (revision !== undefined && revision !== previous && !replay) {
              return { status: 409, body: {
                error: '答题位置已更新，请再点一次目标题号', cursor: current.cursor, navigationRevision: previous
              } };
            }
            const saved = saveExamItems(a.id, paper.idSet, items);
            const moved = !saved.failed;
            const nextRevision = moved && !replay ? previous + 1 : previous;
            const cursor = moved ? target : current.cursor;
            if (nextRevision !== previous) moveExamCursor.run(cursor, nextRevision, a.id);
            return { status: 200, body: {
              ...saved, cursor, index: cursor, total: ids.length, navigationRevision: nextRevision, moved
            } };
          });
          return send(res, result.status, result.body);
        }

        match = p.match(/^\/api\/attempts\/([\w-]+)\/submit$/);
        if (match && method === 'POST') {
          const body = await readBody(req);
          const a = db.prepare('select * from exam_attempts where id = ?').get(match[1]);
          if (!a) return send(res, 404, { error: '答卷不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, a.student_id)) return send(res, 403, { error: '无权提交他人答卷' });
          const s = sessionMeta.get(a.session_id);
          const result = await durableExamWrite(() => {
            const fresh = currentAttempt.get(a.id);
            const remaining = Date.parse(fresh.deadline_at) - Date.now();
            if (body.automatic === true && fresh.status === '作答中' && remaining > 0) {
              return { retryInMs: remaining };
            }
            /* 交卷请求里可能还带着客户端未收到确认的答案（自动交卷时尤其常见）。
               必须在锁卷之前落库，否则这些答案会永久丢失，成绩已经封存无法补救。 */
            if (fresh.status === '作答中' && Array.isArray(body.drafts) && body.drafts.length) {
              const paper = frozenPaper({ id: a.session_id });
              saveExamItems(a.id, paper.idSet, body.drafts.slice(0, 135), { force: true });
            }
            return storeLockedAttempt(a, s, nowIso(), body.submitKey || uid('SUB'));
          });
          if (result.retryInMs > 0) return send(res, 425, { retryInMs: result.retryInMs, error: '服务器截止时间未到' });
          return send(res, 200, examReceipt(result.attempt, s, result.committed, body.drafts));
        }

        if (p === '/api/admin/collect-due' && method === 'POST') {
          const body = await readBody(req);
          const result = sweepDue();
          db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
            values (?, ?, ?, ?, ?, ?)`)
            .run('system', 'due-sweep', 'collect-due', actorOf(req, url, body) || 'A001',
              `自动锁定 ${result.attempts} 份班级答卷、${result.mocks} 份个人模考`, nowIso());
          return send(res, 200, { ok: true, ...result });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/collect$/);
        if (match && method === 'POST') {
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(requireAuth(req, url, ['admin', 'teacher']), s);
          if (scope) return send(res, scope.status, { error: scope.error });
          /* 只有已发布候场的场次可以收卷：草稿被误收卷后会变成不可再发布的死场次。 */
          if (s.status !== '已发布候场') {
            return send(res, 409, { error: s.status === '草稿' ? '草稿场次尚未发布，无需收卷' : '场次已收卷或已结束' });
          }
          const active = db.prepare("select * from exam_attempts where session_id = ? and status = '作答中'").all(s.id);
          const collected = lockExamAttempts(active, nowIso());
          db.prepare("update exam_sessions set status = '已收卷' where id = ?").run(s.id);
          return send(res, 200, { ok: true, sessionId: s.id, collected });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/extend$/);
        if (match && method === 'POST') {
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(requireAuth(req, url, ['admin', 'teacher']), s);
          if (scope) return send(res, scope.status, { error: scope.error });
          const body = await readBody(req);
          /* BUG-05：参数校验前置，缺学生或分钟数非法时返回 400，不再把 undefined 传给 SQL 触发 500。 */
          const targetStudent = String(body.studentId || '').trim();
          if (!targetStudent) return send(res, 400, { error: '请指定需要补时的学生账号' });
          const minutesInput = Number(body.minutes);
          if (!Number.isFinite(minutesInput) || minutesInput <= 0) {
            return send(res, 400, { error: '补时分钟数需为大于 0 的整数（上限 180 分钟）' });
          }
          const a = db.prepare('select * from exam_attempts where session_id = ? and student_id = ?')
            .get(s.id, targetStudent);
          if (!a) return send(res, 404, { error: '该学生没有本场答卷' });
          if (a.locked_at) return send(res, 409, { error: '答卷已锁定，应开独立补考场' });
          /* 补时只允许 1–180 分钟：超大值会把截止时间推到几百年后，也会让补时统计失真。 */
          const minutes = Math.max(1, Math.min(180, Math.trunc(minutesInput)));
          const anomalyId = uid('ANO');
          const newDeadline = new Date(new Date(a.deadline_at).getTime() + minutes * 60000).toISOString();
          db.prepare('update exam_attempts set deadline_at = ?, extra_minutes = extra_minutes + ?, anomaly_id = ? where id = ?')
            .run(newDeadline, minutes, anomalyId, a.id);
          db.prepare(`insert into exam_anomalies (id, session_id, student_id, type, reason, operator, created_at)
            values (?, ?, ?, ?, ?, ?, ?)`)
            .run(anomalyId, s.id, targetStudent, '个人补时', body.reason || '未填写原因', actorOf(req, url, body) || 'A001', nowIso());
          return send(res, 200, { ok: true, attemptId: a.id, anomalyId, deadlineAt: newDeadline, extraMinutes: minutes });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/makeup$/);
        if (match && method === 'POST') {
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '原场次不存在' });
          /* 补考场继承原场次的学院归属，因此先按原场次做学院校验。 */
          const scope = sessionScopeDenied(requireAuth(req, url, ['admin', 'teacher']), s);
          if (scope) return send(res, scope.status, { error: scope.error });
          const body = await readBody(req);
          const ids = Array.isArray(body.studentIds) ? [...new Set(body.studentIds.map(String))] : [];
          if (!ids.length) return send(res, 400, { error: '请指定补考学生' });
          if (s.status === '草稿' || !['已收卷', '已发布成绩'].includes(s.status) && Date.now() < Date.parse(s.end_at)
              || stillTaking.get(s.id)) return send(res, 409, { error: '请在原场次结束且所有答卷收齐后创建补考' });
          const roster = JSON.parse(s.roster_snapshot).filter((m) => ids.includes(m.student_id));
          if (roster.length !== ids.length) return send(res, 400, { error: '补考学生不在原名单中' });
          const enabledStudent = db.prepare("select id from users where id = ? and role = 'student' and disabled = 0");
          if (roster.some(m => !enabledStudent.get(m.student_id))) return send(res, 400, { error: '所选学生存在已停用或不可用的账号' });
          const reason = String(body.reason || '').trim().slice(0, 240);
          if (!reason) return send(res, 400, { error: '请填写补考原因' });
          const minutes = Math.max(1, Math.min(180, Math.trunc(Number(body.durationMinutes) || 60)));
          const now = Date.now();
          const id = uid('SES');
          const selected = drawMakeupQuestions(s);
          const original = frozenPaper(s).snap;
          if (selected.length !== original.questionIds.length || !selected.length || new Set(selected.map(q => q.id)).size !== selected.length) {
            return send(res, 409, { error: '可用题目不足以排除原卷并保持同等配分，请补充题库后再试' });
          }
          const paperSnapshot = {
            ...freezeExamPaper(id, selected, { ...original, id: id + '-PAPER', durationMinutes: minutes }),
            makeupOf: s.id, originalPaperId: s.paper_id, startsOnPublish: true
          };
          const start = new Date(now).toISOString();
          const end = new Date(now + minutes * 60000).toISOString();
          const anomalyId = uid('ANO');
          /* BUG-11：补考场必须继承原场次的学院归属（原场次未写 college 时回退到班级），
             否则补考场落库后 college 为空，教师发布/删除会被当成“未关联学院”的场次拒掉。 */
          const makeupCollege = collegeOfSession(s);
          await durableExamWrite(() => {
            db.prepare(`insert into exam_sessions
              (id, name, class_id, paper_id, start_at, end_at, status, result_visible_at, analysis_visible_at,
               roster_snapshot, paper_snapshot, created_at, published_at, college)
              values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(id, s.name + ' · 独立补考场', s.class_id, paperSnapshot.id, start, end, '草稿', end, end,
                JSON.stringify(roster), JSON.stringify(paperSnapshot), start, null, makeupCollege);
            db.prepare(`insert into exam_anomalies (id, session_id, student_id, type, reason, operator, created_at)
              values (?, ?, ?, ?, ?, ?, ?)`)
              .run(anomalyId, s.id, ids.join(','), '独立补考场', reason + '；补考场 ' + id,
                actorOf(req, url, body) || 'A001', start);
          });
          return send(res, 201, {
            sessionId: id, originalSessionId: s.id, rosterCount: roster.length,
            durationMinutes: minutes, questionCount: selected.length, status: '草稿', anomalyId
          });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/release$/);
        if (match && method === 'POST') {
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const scope = sessionScopeDenied(requireAuth(req, url, ['admin', 'teacher']), s);
          if (scope) return send(res, scope.status, { error: scope.error });
          // 兼容旧操作入口，只允许已到出分时间的已收卷场次变更状态，不覆写时间。
          if (!['已收卷', '已发布成绩'].includes(s.status) || !visibilityOf(s).resultVisible) {
            return send(res, 409, { error: '成绩按原定时间开放，不能提前发布' });
          }
          db.prepare("update exam_sessions set status = '已发布成绩' where id = ?").run(s.id);
          return send(res, 200, { ok: true, sessionId: s.id, status: '已发布成绩' });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/monitor$/);
        if (match && method === 'GET') {
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const scope = readScopeDenied(requireAuth(req, url, ['admin', 'teacher']), s, url);
          if (scope) return send(res, scope.status, { error: scope.error });
          const roster = JSON.parse(s.roster_snapshot);
          const attempts = db.prepare('select * from exam_attempts where session_id = ?').all(s.id);
          const byStudent = Object.fromEntries(attempts.map((a) => [a.student_id, a]));
          const nameOf = db.prepare('select name from users where id = ?');
          const students = roster.map((m) => {
            const a = byStudent[m.student_id];
            return {
              /* 名单没写姓名时退回账号当前显示名；导入过实名名单后即为真实姓名 */
              studentId: m.student_id, studentNo: m.student_no || m.student_id,
              name: m.name || nameOf.get(m.student_id)?.name || '',
              status: a ? a.status : '未进入', receiptNo: a ? a.receipt_no : null,
              deadlineAt: a ? a.deadline_at : null, extraMinutes: a ? a.extra_minutes : 0
            };
          });
          const anomalies = db.prepare('select * from exam_anomalies where session_id = ?').all(s.id);
          /* 存储态只说明“发布过没有”，不说明“现在考到哪”。
             教师端要按时钟与实际入场算进度：候场 / 进行中 / 补时中 / 已结束，避免开考后仍显示“已发布候场”。 */
          const taking = attempts.some(a => a.status === '作答中' && !a.locked_at);
          const progress = progressOf(s, taking);
          const identity = requireAuth(req, url, ['admin', 'teacher']);
          /* 与删除接口同一口径：超管可删任意场次；教师只能删本人创建、仍是草稿且无人入场。 */
          const blocked = deleteBlockedReason(identity, s, attempts.length);
          return send(res, 200, {
            session: { id: s.id, name: s.name, status: s.status, progress, startAt: s.start_at, endAt: s.end_at,
              rosterCount: roster.length, resultVisibleAt: s.result_visible_at, analysisVisibleAt: s.analysis_visible_at,
              enteredCount: attempts.length, publishedAt: s.published_at, creator: s.created_by || null,
              deletable: blocked === null, deleteBlockedReason: blocked },
            students, anomalies
          });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/audit$/);
        if (match && method === 'GET') {
          if (!requireAuth(req, url, 'admin')) return send(res, 403, { error: '需要管理员权限' });
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const items = Array.from(examItemTotals(s), ({ q, ...counts }) => ({
            id: q.id, moduleId: q.moduleId, pointId: q.pointId, type: q.type, ...counts
          }));
          const reportRows = db.prepare(`select r.* from exam_reports r
            join exam_attempts a on a.id = r.attempt_id where a.session_id = ?`).all(s.id);
          const reportEarned = reportRows.reduce((sum, r) => sum + r.raw_score, 0);
          const itemEarned = items.reduce((sum, i) => sum + i.earned, 0);
          return send(res, 200, {
            sessionId: s.id, items, reportEarned, itemEarned,
            balanced: reportEarned === itemEarned,
            attempts: db.prepare('select count(*) n from exam_attempts where session_id = ?').get(s.id).n,
            reports: reportRows.length
          });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/regrade(?:\/(preview|apply))?$/);
        if (match && ((!match[2] && method === 'GET') || (match[2] && method === 'POST'))) {
          const admin = requireAuth(req, url, 'admin');
          if (!admin) return send(res, 403, { error: '需要超级管理员权限' });
          const session = db.prepare('select * from exam_sessions where id=?').get(match[1]);
          if (!session) return send(res, 404, { error: '场次不存在' });
          if (!match[2]) {
            const unavailable = regradeAvailability(session);
            const id = url.searchParams.get('questionId');
            const q = id && !unavailable ? paperQuestions(session).find(q => q.id === id) : null;
            if (id && !unavailable && !q) return send(res, 404, { error: '这道题不属于本场试卷' });
            return send(res, 200, {
              available: !unavailable, reason: unavailable,
              question: q ? { id: q.id, stem: q.stem, type: q.type, options: q.options, answer: q.answer } : null,
              history: sessionCorrections.all(session.id).reverse().map(q => ({
                questionId: q.question_id, before: JSON.parse(q.before_answer), after: JSON.parse(q.after_answer),
                operator: q.operator, at: q.created_at, affected: q.affected,
                rawChanged: q.raw_changed, reportChanged: q.report_changed, explanation: q.explanation
              }))
            });
          }
          const body = await readBody(req);
          const currentSession = db.prepare('select * from exam_sessions where id=?').get(session.id);
          if (!currentSession) return send(res, 404, { error: '场次不存在' });
          const plan = planSessionRegrade(currentSession, body);
          if (plan.error) return send(res, plan.status, { error: plan.error });
          if (match[2] === 'preview') return send(res, 200, plan.summary);
          if (body.previewKey !== plan.summary.previewKey) {
            return send(res, 409, { error: '答卷或更正内容已变化，请重新预览后确认' });
          }
          const at = nowIso();
          db.exec('BEGIN IMMEDIATE');
          try {
            const write = db.prepare(`insert into exam_reports
              (attempt_id, raw_score, report_score, full_score, module_stats, wrong_count, unanswered, created_at)
              values (?,?,?,?,?,?,?,?) on conflict(attempt_id) do update set raw_score=excluded.raw_score,
              report_score=excluded.report_score, full_score=excluded.full_score, module_stats=excluded.module_stats,
              wrong_count=excluded.wrong_count, unanswered=excluded.unanswered`);
            for (const { id, grade } of plan.changes) {
              write.run(id, grade.raw, grade.report, grade.full, JSON.stringify(grade.moduleStats),
                grade.wrong.length, grade.unanswered, at);
            }
            db.prepare(`insert into session_regrade_logs
              (id,session_id,question_id,before_answer,after_answer,before_explanation,explanation,
                operator,affected,raw_changed,report_changed,created_at) values (?,?,?,?,?,?,?,?,?,?,?,?)`)
              .run(uid('REG'), session.id, plan.question.id, JSON.stringify(plan.question.answer),
                JSON.stringify(plan.answer), plan.question.correctWhy || '', plan.explanation, admin.userId,
                plan.summary.affected, plan.summary.rawChanged, plan.summary.reportChanged, at);
            db.exec('COMMIT');
          } catch (err) {
            db.exec('ROLLBACK');
            throw err;
          }
          paperCache.delete(session.id);
          return send(res, 200, { ok: true, affected: plan.summary.affected,
            rawChanged: plan.summary.rawChanged, reportChanged: plan.summary.reportChanged });
        }

        match = p.match(/^\/api\/admin\/sessions\/([\w-]+)\/report$/);
        if (match && method === 'GET') {
          const s = db.prepare('select * from exam_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '场次不存在' });
          const scope = readScopeDenied(requireAuth(req, url, ['admin', 'teacher']), s, url);
          if (scope) return send(res, scope.status, { error: scope.error });
          const roster = JSON.parse(s.roster_snapshot);
          const attempts = db.prepare('select * from exam_attempts where session_id = ?').all(s.id);
          const reports = db.prepare(`select r.* from exam_reports r join exam_attempts a on a.id = r.attempt_id
            where a.session_id = ?`).all(s.id);
          const rawScores = reports.map((r) => r.raw_score);
          const reportScores = reports.map((r) => r.report_score).filter(score => score != null);
          const itemStats = Array.from(examItemTotals(s), ({ q, ...counts }) => ({
            id: q.id, moduleId: q.moduleId || '',
            moduleName: (APP_DATA.moduleById && APP_DATA.moduleById(q.moduleId)?.name) || APP_DATA.modules?.find(m => m.id === q.moduleId)?.name || q.moduleId || '',
            pointId: q.pointId || '', pointName: APP_DATA.pointById(q.pointId)?.title || '',
            stem: q.stem, type: q.type, ...counts
          }));
          return send(res, 200, {
            sessionId: s.id, name: s.name, expected: roster.length, actual: attempts.filter((a) => a.entered_at).length,
            absent: roster.length - attempts.filter((a) => a.entered_at).length,
            locked: attempts.filter((a) => a.locked_at).length,
            abnormal: db.prepare('select count(*) n from exam_anomalies where session_id = ?').get(s.id).n,
            /* 名单只有姓名+账号或学号+账号时，导出界面据此整列隐藏空缺字段 */
            rosterFields: {
              hasName: roster.some((m) => String(m.name || '').trim()),
              hasStudentNo: roster.some((m) => String(m.student_no || '').trim())
            },
            raw: { count: rawScores.length, avg: rawScores.length ? rawScores.reduce((x, y) => x + y, 0) / rawScores.length : 0, max: Math.max(0, ...rawScores), min: rawScores.length ? Math.min(...rawScores) : 0 },
            report: { count: reportScores.length, avg: reportScores.length ? reportScores.reduce((x, y) => x + y, 0) / reportScores.length : 0 },
            items: itemStats
          });
        }

        match = p.match(/^\/api\/attempts\/([\w-]+)$/);
        if (match && method === 'GET') {
          const a = db.prepare('select * from exam_attempts where id = ?').get(match[1]);
          if (!a) return send(res, 404, { error: '答卷不存在' });
          const identity = requireAuth(req, url, ['student', 'teacher', 'admin']);
          if (!identity) return send(res, 401, { error: '需要登录' });
          const privileged = !identity.legacy && ['admin', 'teacher'].includes(identity.role);
          const studentId = subjectId(identity, req, url);
          if (!privileged && studentId !== a.student_id) return send(res, 403, { error: '无权查看他人答卷' });
          const s = db.prepare('select * from exam_sessions where id = ?').get(a.session_id);
          const visibility = visibilityOf(s);
          const answers = (privileged || a.status === '作答中' || visibility.analysisVisible)
            ? db.prepare('select * from exam_answers where attempt_id = ?').all(a.id) : [];
          const report = (privileged || visibility.resultVisible)
            ? db.prepare('select * from exam_reports where attempt_id = ?').get(a.id) : null;
          return send(res, 200, {
            attempt: { id: a.id, sessionId: a.session_id, studentId: a.student_id, status: a.status,
              deadlineAt: a.deadline_at, receiptNo: a.receipt_no, extraMinutes: a.extra_minutes },
            visibility,
            answers: answers.map((r) => ({ questionId: r.question_id, answer: JSON.parse(r.answer_json), revision: r.revision })),
            cursor: a.cursor || 0, navigationRevision: a.navigation_revision,
            report: report ? { raw: report.raw_score, reportScore: report.report_score, full: report.full_score,
              moduleStats: visibility.analysisVisible || privileged ? JSON.parse(report.module_stats) : null,
              wrongCount: visibility.analysisVisible || privileged ? report.wrong_count : null,
              unanswered: visibility.analysisVisible || privileged ? report.unanswered : null } : null,
            serverTime: nowIso()
          });
        }

        if (p === '/api/server-time' && method === 'GET') {
          return send(res, 200, { now: nowIso() });
        }

        if (p === '/api/learning/progress' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          return send(res, 200, {
            progress: db.prepare('select * from learning_progress where student_id = ?').all(studentId)
          });
        }

        if (p === '/api/learning/progress' && method === 'POST') {
          const body = await readBody(req);
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url, body);
          const unitId = typeof body.unitId === 'string' ? body.unitId.trim() : '';
          if (!unitId || unitId.length > 80) return send(res, 400, { error: '学习单元无效' });
          const status = body.status === '学习中' ? '学习中' : '已学习';
          db.prepare(`insert into learning_progress (student_id, unit_id, status, updated_at)
            values (?, ?, ?, ?)
            on conflict(student_id, unit_id) do update set status = excluded.status, updated_at = excluded.updated_at`)
            .run(studentId, unitId, status, nowIso());
          return send(res, 200, { ok: true, studentId, unitId, status });
        }

        if (p === '/api/mock/current' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          const paper = url.searchParams.get('paper');
          const kind = paper === 'sample26' ? 'sample26' : paper === 'random' ? 'random-notice-2026' : null;
          const s = db.prepare(`select * from mock_sessions where student_id = ? and status = '作答中'
            and deadline_at > ? and (? is null or paper_id = ?) order by started_at desc limit 1`).get(studentId, nowIso(), kind, kind);
          return send(res, 200, { session: s ? { sessionId: s.id, deadlineAt: s.deadline_at, startedAt: s.started_at, status: s.status, cursor: s.cursor || 0 } : null });
        }

        if (p === '/api/results/history' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          const mock = db.prepare(`select s.id, s.paper_id, s.started_at, s.status, s.receipt_no,
            r.raw_score, r.report_score, r.full_score from mock_sessions s
            left join mock_reports r on r.session_id = s.id
            where s.student_id = ? order by s.started_at desc`).all(studentId);
          const exams = db.prepare(`select a.id, a.session_id, a.status, a.receipt_no, a.locked_at,
            s.name, s.result_visible_at, s.analysis_visible_at, s.end_at,
            exists(select 1 from session_regrade_logs l where l.session_id=s.id) as has_regrade,
            r.raw_score, r.report_score, r.full_score from exam_attempts a
            join exam_sessions s on s.id = a.session_id
            left join exam_reports r on r.attempt_id = a.id
            where a.student_id = ? order by a.entered_at desc`).all(studentId)
            .map((r) => {
              const v = visibilityOf(r);
              return {
                ...r,
                raw_score: v.resultVisible ? r.raw_score : null,
                report_score: v.resultVisible ? r.report_score : null,
                analysisVisible: !!r.locked_at && v.analysisVisible,
                statusText: !r.locked_at ? '进行中' : v.resultVisible
                  ? (r.has_regrade ? '已出分 · 已重评' : '已出分') : '成绩待公布'
              };
            });
          return send(res, 200, { mock, exams });
        }

        /* ---------------- 第 3 周：个人整卷模考 ---------------- */
        if (p === '/api/mock/start' && method === 'POST') {
          const body = await readBody(req);
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url, body);
          const user = db.prepare('select * from users where id = ? and role = ? and deleted_at is null').get(studentId, 'student');
          if (!user) return send(res, 403, { error: '学生账号不存在' });
          const count = Math.max(1, Math.min(135, Number(body.count) || APP_DATA.paper.questionCount || 135));
          /* 显式传 count 时按题型分层抽样（BUG-01），默认按通知比例组 135 题。
             sample26 与 seed 仅保留给历史会话与调试。 */
          let rows;
          let paperTypeCounts = null;
          let warning = null;
          if (body.paper === 'sample26') {
            rows = APP_DATA.sampleQuestions.map(({ id }) => ({ id }));
          } else if (body.paper === 'seed') {
            rows = db.prepare("select id from questions where status = '公开' order by id limit ?").all(count);
          } else if (Number(body.count) > 0) {
            const drawn = drawPaperByCount(count);
            rows = drawn.ids.map((id) => ({ id }));
            paperTypeCounts = drawn.typeCounts;
            /* BUG-07：题池不足时明确告知实际题量，不再静默截断。 */
            if (!drawn.exact) {
              warning = `按题型配比仅能组出 ${drawn.available} 题（申请 ${count} 题），本次按实际题量出卷`;
            }
          } else {
            rows = drawPaperQuestions().map((id) => ({ id }));
          }
          if (!rows.length) return send(res, 409, { error: '当前可抽题量不足以组成满足题型和模块要求的完整试卷' });
          const paperId = body.paper === 'sample26' ? 'sample26' : 'random-notice-2026';
          const id = uid('MCK') + (paperId !== 'sample26' ? '-mix' : '');
          /* fresh=1：重新抽卷时把该学生尚未交卷的旧模考标记为已放弃 */
          if (body.fresh) {
            db.prepare("update mock_sessions set status = '已放弃' where student_id = ? and paper_id = ? and status = '作答中'").run(studentId, paperId);
          }
          const startedAt = new Date();
          const deadlineAt = new Date(startedAt.getTime() + APP_DATA.paper.durationMinutes * 60 * 1000);
          db.prepare(`insert into mock_sessions
            (id, student_id, paper_id, question_ids, started_at, deadline_at, status)
            values (?, ?, ?, ?, ?, ?, ?)`)
            .run(id, studentId, paperId, JSON.stringify(rows.map((r) => r.id)),
              startedAt.toISOString(), deadlineAt.toISOString(), '作答中');
          return send(res, 201, {
            sessionId: id, studentId, questionIds: rows.map((r) => r.id),
            startedAt: startedAt.toISOString(), deadlineAt: deadlineAt.toISOString(),
            serverTime: startedAt.toISOString(),
            durationMinutes: APP_DATA.paper.durationMinutes,
            warning,
            paper: { id: paperId, name: paperId === 'sample26' ? '2026 统测演示样卷' : '个人模考 · 随机整卷',
              questionCount: rows.length, totalScore: drawnTotalScore(rows.length, paperTypeCounts),
              reportCap: APP_DATA.paper.reportCap, typeCounts: paperTypeCounts }
          });
        }

        if (p === '/api/mock/paper' && method === 'GET') {
          const sessionId = url.searchParams.get('sessionId');
          const s = sessionId ? db.prepare('select * from mock_sessions where id = ?').get(sessionId) : null;
          if (!s) return send(res, 404, { error: '模考会话不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canAccess(identity, s.student_id)) return send(res, 403, { error: '无权读取他人答卷' });
          const questions = JSON.parse(s.question_ids)
            .map((id) => db.prepare('select * from questions where id = ?').get(id))
            .filter(Boolean).map(row => publicQuestion(row, s.id));
          return send(res, 200, { sessionId: s.id, questions, cases: APP_DATA.cases.filter(c => questions.some(q => q.caseId === c.id)) });
        }

        if (p === '/api/mock/history' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          const rows = db.prepare(`select s.id, s.paper_id, s.started_at, s.deadline_at, s.status,
            s.receipt_no, r.raw_score, r.report_score, r.full_score, r.wrong_count, r.unanswered
            from mock_sessions s left join mock_reports r on r.session_id = s.id
            where s.student_id = ? order by s.started_at desc`).all(studentId);
          return send(res, 200, { history: rows });
        }

        match = p.match(/^\/api\/mock\/([\w-]+)$/);
        if (match && method === 'GET') {
          const s = db.prepare('select * from mock_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '模考会话不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canAccess(identity, s.student_id) || (url.searchParams.has('studentId') && url.searchParams.get('studentId') !== s.student_id)) return send(res, 403, { error: '无权读取他人答卷' });
          const answers = db.prepare('select * from mock_answers where session_id = ?').all(s.id);
          const report = db.prepare('select * from mock_reports where session_id = ?').get(s.id);
          return send(res, 200, {
            session: {
              id: s.id, studentId: s.student_id, paperId: s.paper_id,
              questionIds: JSON.parse(s.question_ids), startedAt: s.started_at,
              deadlineAt: s.deadline_at, status: s.status, receiptNo: s.receipt_no,
              submitKey: s.submit_key, cursor: s.cursor || 0
            },
            serverTime: nowIso(),
            answers: answers.map((a) => ({ questionId: a.question_id, answer: JSON.parse(a.answer_json), revision: a.revision, savedAt: a.updated_at })),
            report: report ? {
              raw: report.raw_score, reportScore: report.report_score, full: report.full_score,
              moduleStats: JSON.parse(report.module_stats), wrongCount: report.wrong_count, unanswered: report.unanswered
            } : null
          });
        }

        match = p.match(/^\/api\/mock\/([\w-]+)\/answers$/);
        if (match && (method === 'PATCH' || method === 'POST')) {
          const body = await readBody(req);
          const s = db.prepare('select * from mock_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '模考会话不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, s.student_id)) return send(res, 403, { error: '无权改写他人答卷' });
          if (s.status !== '作答中') return send(res, 409, { error: '答卷已锁定，不能改写' });
          if (new Date() > new Date(s.deadline_at)) {
            return send(res, 409, { error: '已过截止时间，本地更改不能落库；请提交并进入复核。' });
          }
          if (!JSON.parse(s.question_ids).includes(body.questionId)) {
            return send(res, 400, { error: '题目不属于该答卷' });
          }
          const current = db.prepare('select revision, answer_json from mock_answers where session_id = ? and question_id = ?')
            .get(s.id, body.questionId);
          const expected = current ? current.revision + 1 : 1;
          if (body.revision !== undefined && Number(body.revision) !== expected) {
            return send(res, 409, { error: '修订号冲突', serverRevision: expected, serverAnswer: current ? JSON.parse(current.answer_json) : [] });
          }
          const selected = core.normalizeAnswer(Array.isArray(body.answer) ? body.answer : []);
          db.prepare(`insert into mock_answers (session_id, question_id, answer_json, revision, updated_at)
            values (?, ?, ?, ?, ?)
            on conflict(session_id, question_id) do update set
              answer_json = excluded.answer_json, revision = excluded.revision, updated_at = excluded.updated_at`)
            .run(s.id, body.questionId, JSON.stringify(selected), expected, nowIso());
          return send(res, 200, {
            questionId: body.questionId, revision: expected, answer: selected,
            savedAt: nowIso(), serverTime: nowIso(), state: '已保存'
          });
        }

        match = p.match(/^\/api\/mock\/([\w-]+)\/advance$/);
        if (match && method === 'POST') {
          const s = db.prepare('select * from mock_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '模考会话不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, s.student_id)) return send(res, 403, { error: '无权改写他人答卷' });
          if (s.status !== '作答中') return send(res, 409, { error: '答卷已锁定，不能继续作答' });
          const body = await readBody(req);
          const ids = JSON.parse(s.question_ids);
          if (Date.now() >= Date.parse(s.deadline_at)) return send(res, 409, { error: '已过截止时间' });
          const cursor = navigationIndex(ids, body);
          if (cursor === null) return send(res, 400, { error: '题号不属于该答卷' });
          db.prepare('update mock_sessions set cursor = ? where id = ?').run(cursor, s.id);
          return send(res, 200, { cursor, index: cursor, total: ids.length });
        }

        match = p.match(/^\/api\/mock\/([\w-]+)\/submit$/);
        if (match && method === 'POST') {
          const s = db.prepare('select * from mock_sessions where id = ?').get(match[1]);
          if (!s) return send(res, 404, { error: '模考会话不存在' });
          const identity = requireAuth(req, url, 'student');
          if (!identity || !canWrite(identity, s.student_id)) return send(res, 403, { error: '无权提交他人答卷' });
          const body = await readBody(req);
          const result = await submitMock(s.id, body);
          return send(res, result.status, result.body);
        }

        if (p === '/api/history' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          if (examInProgress(studentId)) return examBusy(res);
          const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset')) || 0));
          const limit = Math.min(100, Math.max(1, Math.trunc(Number(url.searchParams.get('limit')) || 50)));
          const filter = url.searchParams.get('filter');
          const data = answerHistory(studentId, { offset, limit, filter: ['wrong', 'correct'].includes(filter) ? filter : 'all' });
          return send(res, 200, {
            items: data.items, matching: data.matching, nextOffset: data.nextOffset,
            summary: { total: data.total, wrong: data.wrong, correct: data.correct }
          });
        }

        if (p === '/api/wrong' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          if (examInProgress(studentId)) return examBusy(res);
          const rows = db.prepare(`select q.*, w.answer_json as submitted_answer, w.question_snapshot, w.created_at, w.resolved from wrong_records w
            left join questions q on q.id = w.question_id
            where w.student_id = ? order by w.created_at desc`).all(studentId);
          const mistakes = rows.flatMap(r => {
            const review = r.question_snapshot ? JSON.parse(r.question_snapshot) : r.id ? core.questionReview(questionRowToObject(r)) : null;
            return review ? [{ ...review, moduleId: r.module_id, answer: JSON.parse(r.submitted_answer), createdAt: r.created_at, resolved: r.resolved }] : [];
          });
          /* 错题本与错题专项练习同序：题型 → 模块 → 题号，案例整组连续。 */
          return send(res, 200, {
            wrong: core.orderWrongQuestions(mistakes.concat(releasedExamMistakes(studentId)), APP_DATA.modules)
          });
        }

        if (p === '/api/recommend' && method === 'GET') {
          const identity = requireAuth(req, url, 'student');
          if (!identity) return send(res, 401, { error: '需要学生身份' });
          const studentId = subjectId(identity, req, url);
          const rows = db.prepare(`select point_id, count(*) n from wrong_records
            where student_id = ? and resolved = 0 group by point_id`).all(studentId);
          return send(res, 200, {
            recommendations: [...releasedExamMistakes(studentId).reduce((counts, q) => counts.set(q.pointId, (counts.get(q.pointId) || 0) + 1),
              new Map(rows.map(r => [r.point_id, r.n])))]
              .map(([point_id, n]) => ({point_id, n})).sort((a,b) => b.n - a.n).slice(0,3).map((r) => ({
              pointId: r.point_id,
              name: APP_DATA.pointById(r.point_id)?.title || r.point_id,
              reason: `该考点有 ${r.n} 条待巩固记录。`,
              count: r.n
            }))
          });
        }

        /* 题库 Excel 行解析：先把 xlsx 转成与 CSV/JSON 相同的字段对象，再走同一套预检。 */
        if (p === '/api/admin/import-xlsx-rows' && method === 'POST') {
          const admin = requireAuth(req, url, ['admin', 'teacher']);
          if (!admin) return send(res, 403, { error: '需要教师或管理员权限' });
          const body = await readBody(req);
          const data = String(body.data || '').trim();
          if (!data) return send(res, 400, { error: '没有收到 Excel 文件' });
          const buffer = Buffer.from(data, 'base64');
          if (buffer.subarray(0, 2).toString() !== 'PK') return send(res, 400, { error: '不是有效的 xlsx 文件' });
          try {
            const rows = parseQuestionMatrix(parseXlsx(buffer));
            return send(res, 200, { rows });
          } catch (err) {
            return send(res, 400, { error: err.message || 'Excel 解析失败' });
          }
        }

        if (p === '/api/admin/import-preview' && method === 'POST') {
          const body = await readBody(req);
          const rows = Array.isArray(body.rows) ? body.rows : [];
          const result = previewImport(rows, db);
          db.prepare('insert into import_drafts (payload_json, preview_json, created_at, status) values (?, ?, ?, ?)')
            .run(JSON.stringify(rows), JSON.stringify(result), nowIso(), result.ok ? '待发布' : '阻断');
          return send(res, 200, result);
        }

        if (p === '/api/admin/publish' && method === 'POST') {
          const body = await readBody(req);
          const q = db.prepare('select * from questions where id = ?').get(body.id);
          if (!q) return send(res, 404, { error: '题目不存在' });
          db.prepare("update questions set status = '公开', version = version + 1 where id = ?").run(body.id);
          db.prepare(`insert into review_logs (entity_type, entity_id, action, actor, reason, created_at)
            values (?, ?, ?, ?, ?, ?)`)
            .run('question', body.id, 'publish', actorOf(req, url, body) || 'A001', body.reason || '', nowIso());
          return send(res, 200, { ok: true, id: body.id, status: '公开' });
        }

        if (p === '/api/admin/review-log' && method === 'GET') {
          return send(res, 200, { logs: db.prepare('select * from review_logs order by id desc limit 50').all() });
        }


        return send(res, 404, { error: '接口不存在' });
      }

      /* 静态文件：仅允许的公开页面与目录；真实路径校验，禁止触碰源码/数据库/文档。 */
      let decoded;
      try {
        decoded = decodeURIComponent(p === '/' ? '/index.html' : p);
      } catch {
        return send(res, 400, 'Bad Request', 'text/plain; charset=utf-8');
      }
      const allowedFiles = new Set([
        '/index.html', '/learn.html', '/learn-detail.html', '/practice.html', '/history.html', '/exam.html',
        '/result.html', '/login.html', '/sample.html', '/monitor.html'
      ]);
      const strict = process.env.REQUIRE_AUTH === '1';
      /* 考场页专用合并包：把 6 个脚本压成一个请求，减少入场阶段的网关往返。
         顺序与 exam.html 原始引用一致；questions/sample 在服务端模式下用不到，已剔除。 */
      if (decoded === '/js/exam-bundle.js') {
        const files = ['data/catalog.js', 'data/paper.js', 'data/learning.js', 'js/core.js', 'js/api.js', 'js/nav.js', 'js/exam-drafts.js'];
        /* 考场页不再加载题库，但 paper.js 会读取 APP_DATA.questions；
           这里先补空数组，避免远程模式下试卷元数据构造时崩掉整个合并包。 */
        const shim = 'window.APP_DATA = window.APP_DATA || {};\n'
          + 'window.APP_DATA.questions = window.APP_DATA.questions || [];\n'
          + 'window.APP_DATA.cases = window.APP_DATA.cases || [];\n';
        const body = shim + files.map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n;\n');
        return sendStatic(req, res, Buffer.from(body), TYPES['.js'], true);
      }
      /* 考场页样式合并：site.css 原本 @import 两层，形成串行瀑布，这里一次性给出 */
      if (decoded === '/css/exam.css') {
        const css = ['css/tokens.css', 'css/fonts.css', 'css/site.css']
          .map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8'))
          .join('\n')
          .replace(/@import\s+url\("\.\/(?:fonts|tokens)\.css"\);\s*/g, '');
        return sendStatic(req, res, Buffer.from(css), TYPES['.css'], true);
      }
      if (decoded === '/js/practice-bank.js') {
        const questions = APP_DATA.questions.filter(q => q.status === '公开' && !q.id.startsWith('sample26-'))
          .map(({ id, moduleId, pointId, type, stem, options, caseId, status }) =>
            ({ id, moduleId, pointId, type, stem, options: publicOptions(options), caseId, status }));
        const cases = APP_DATA.cases.filter(c => questions.some(q => q.caseId === c.id));
        return sendStatic(req, res, Buffer.from('Object.assign(window.APP_DATA, ' + JSON.stringify({ questions, cases }) +
          '); window.APP_DATA.questionById = id => window.APP_DATA.questions.find(q => q.id === id);' +
          'window.APP_DATA.caseById = id => window.APP_DATA.cases.find(c => c.id === id);'), TYPES['.js'], true);
      }
      if (decoded === '/js/paper-structure.js') {
        const questions = APP_DATA.standardQuestions.map(({ id, moduleId, type, caseId }) => ({ id, moduleId, type, caseId }));
        return sendStatic(req, res, Buffer.from('Object.assign(window.APP_DATA, ' + JSON.stringify({
          standardPaper: APP_DATA.standardPaper, standardQuestions: questions
        }) + ');'), TYPES['.js'], true);
      }
      if (decoded === '/favicon.ico') {
        /* 静态白名单会把它当成未知路径返回 403，浏览器每页都会报一条错；直接给空图标。 */
        res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
        return res.end();
      }
      
      const assets = /^\/(?:css\/[\w-]+\.css|js\/[\w-]+\.js|admin\/[\w-]+\.html|assets\/(?:fonts\/[\w-]+\.woff2|[\w-]+\.(?:png|svg))|data\/(?:catalog|resources|paper|learning|syllabus|demo)\.js)$/;
      if ((!allowedFiles.has(decoded) && !assets.test(decoded)) ||
          (strict && ['/data/demo.js', '/data/standard.js', '/data/sample.js'].includes(decoded))) {
        return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
      }
      const target = path.resolve(ROOT, '.' + decoded);
      let realTarget;
      let realRoot;
      try {
        realRoot = fs.realpathSync(ROOT);
        realTarget = fs.realpathSync(target);
      } catch (err) {
        return send(res, 404, 'Not Found', 'text/plain; charset=utf-8');
      }
      if (!realTarget.startsWith(realRoot + path.sep)) return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
      if (!fs.statSync(realTarget).isFile()) return send(res, 404, 'Not Found', 'text/plain; charset=utf-8');
      /* assets 下的 .html 是演示说明的正文片段（由页面 fetch 注入），
         不属于平台页面，跳过注入与题库改写，原样返回。 */
      const isFragment = realTarget.startsWith(path.join(realRoot, 'assets') + path.sep);
      if (strict && realTarget.endsWith('.html') && !isFragment) {
        let html = fs.readFileSync(realTarget, 'utf8').replace('<head>', '<head><meta name="platform-api" content="1">')
          .replace(/(?:\.\.\/)?data\/standard\.js/g, '/js/paper-structure.js')
          /* 样卷解析只在本地演示模式使用；正式模式一律不加载，避免匿名可读。 */
          .replace(/[ \t]*<script src="(?:\.\.\/)?data\/sample\.js"><\/script>\r?\n?/g, '');
        /* 考场页在服务端模式下从 /api/sessions/:id/paper 取卷，本地题库是纯负担：
           全量公开题库未压缩约 5.8 MB、gzip 后仍约 1.6 MB，是入场阶段最重的一个请求。
           同时把脚本与样式合并成单请求，把入场请求数从 11 个降到 4 个。 */
        if (/exam\.html$/.test(realTarget)) {
          html = html.replace(/[ \t]*<script src="(?:\.\.\/)?data\/questions\.js"><\/script>\r?\n?/g, '')
            .replace(/[ \t]*<script src="(?:\.\.\/)?data\/sample\.js"><\/script>\r?\n?/g, '')
            .replace(/[ \t]*<script src="data\/catalog\.js"><\/script>[\s\S]*?<script src="js\/nav\.js"><\/script>\s*<script src="js\/exam-drafts\.js"><\/script>/,
              `<script src="/js/exam-bundle.js?v=${encodeURIComponent(VERSION)}"></script>`)
            .replace(/<link rel="stylesheet" href="css\/site\.css"\s*\/?>/,
              `<link rel="stylesheet" href="/css/exam.css?v=${encodeURIComponent(VERSION)}" />`);
        } else {
          html = html.replace(/(?:\.\.\/)?data\/questions\.js/g, '/js/practice-bank.js');
        }
        return sendStatic(req, res, Buffer.from(html), TYPES['.html'], false);
      }
      /* 字体已是压缩格式，只做缓存协商；其余静态资源走 gzip 与 10 分钟强缓存 */
      return sendStatic(req, res, fs.readFileSync(realTarget),
        TYPES[path.extname(realTarget)] || 'application/octet-stream', !realTarget.endsWith('.woff2'));
    } catch (err) {
      if (err.status) return send(res, err.status, { error: err.message });
      console.error('[request-error]', req.method, req.url, err.message);
      return send(res, 500, { error: '服务器内部错误' });
    }
  });

  /* 每 30 秒扫描到期答卷；定时器不阻止进程退出。 */
  // 登录、入场、取卷通常紧接发生，延长短连接的复用窗口以减少重建连接。
  server.keepAliveTimeout = 12000;
  try { sweepDue(); } catch (err) { console.error('启动补扫失败', err.message); }
  const timer = setInterval(() => {
    try { sweepDue(); } catch (err) { console.error('到期扫描失败', err.message); }
  }, 30 * 1000);
  timer.unref();
  server.on('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  /* 进程级兜底：单个请求或异步任务抛错时不结束服务。
     Node 15+ 默认把未处理的 rejection 升级为崩溃，考试期间一次意外就等于整站不可用，
     这里降级为记录日志，交给后续请求继续服务。仅对「正式启动」生效，不影响测试。 */
  process.on('uncaughtException', (err) => {
    console.error('[uncaught-exception]', err && err.stack ? err.stack : err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandled-rejection]', reason && reason.stack ? reason.stack : reason);
  });

  const formal = process.env.REQUIRE_AUTH === '1';
  const configuredPath = process.env.PLATFORM_DB_PATH;
  if (formal && (!configuredPath || !path.isAbsolute(configuredPath) || !fs.statSync(configuredPath, { throwIfNoEntry: false })?.isFile())) {
    throw new Error('正式启动需要 PLATFORM_DB_PATH 指向已初始化的持久数据库');
  }
  if (formal && (!process.env.PLATFORM_TOKEN_SECRET || process.env.PLATFORM_TOKEN_SECRET.length < 32)) {
    throw new Error('正式启动需要配置至少 32 字符的独立 PLATFORM_TOKEN_SECRET');
  }
  const dbPath = configuredPath || path.join(ROOT, 'data', 'platform.db');
  const db = createDatabase(dbPath);
  if (formal && !db.prepare("select 1 from users where role='admin' and disabled=0 and deleted_at is null limit 1").get()) {
    db.close();
    throw new Error('正式数据库没有启用的管理员，先完成账号初始化或恢复');
  }
  const backupCfg = { ...backupConfig(dbPath), source: dbPath };
  const server = createServer(db, { backup: backupCfg });
  const port = Number(process.env.PORT) || 8080;
  
  server.listen(port, '127.0.0.1', 2048, () => {
    console.log(`平台已启动：http://127.0.0.1:${port}`);
    /* 监听就绪后再做快照：整库备份会占几百毫秒，不该挡在健康检查前面。 */
    startBackupScheduler(db, backupCfg);
  });
}
