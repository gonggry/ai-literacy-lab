/**
 * 运行时数据库快照。
 *
 * 为什么需要：线上库是单文件 SQLite。`scripts/backup.mjs` 只能人工执行，
 * 一旦库被误删、写坏或迁移出错，管理员需要可核查的近期副本。运行时与手工备份共用一套能力：
 * 默认每天一份、保留 7 份，产出物与手工备份完全一致（.db + .manifest.json）。
 *
 * 说明：只做本机滚动快照，防逻辑损坏与误操作；不防整盘丢失，也不是异地容灾。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';

/* 文件名用 UTC：托管机时区不可控，带 Z 后缀才不会让运维误读时间。 */
const SNAPSHOT_RE = /^platform-\d{8}-\d{6}Z(?:-\d+)?\.db$/;

const pad = (n, width = 2) => String(n).padStart(width, '0');

function stamp(date) {
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

/** 备份配置：目录默认与数据库同级的 backups/，可用环境变量覆盖。 */
export function backupConfig(dbPath = process.env.PLATFORM_DB_PATH) {
  const base = dbPath && path.isAbsolute(dbPath)
    ? path.dirname(dbPath)
    : path.join(process.cwd(), 'data');
  const dir = process.env.PLATFORM_BACKUP_DIR
    ? path.resolve(process.env.PLATFORM_BACKUP_DIR)
    : path.join(base, 'backups');
  const keep = Math.max(1, Math.min(60, Math.trunc(Number(process.env.PLATFORM_BACKUP_KEEP) || 7)));
  const intervalHours = Math.max(1, Math.min(168, Number(process.env.PLATFORM_BACKUP_INTERVAL_HOURS) || 24));
  return { dir, keep, intervalHours, disabled: process.env.PLATFORM_BACKUP_DISABLED === '1' };
}

/** 列出快照，最新在前。只认符合命名规则的文件，避免误删同目录其他内容。 */
function snapshotEntry(dir, name) {
  if (!SNAPSHOT_RE.test(name)) return null;
  const file = path.join(dir, name);
  const manifestFile = file.replace(/\.db$/i, '.manifest.json');
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return null;
    let manifest, manifestStat;
    try {
      manifestStat = fs.lstatSync(manifestFile);
      if (manifestStat.isFile() && manifestStat.size < 1048576) manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch { /* 独立标记清单缺失或不可读 */ }
    const validManifest = manifest?.integrity === 'ok' && /^[0-9a-f]{64}$/i.test(manifest.sha256);
    const when = Date.parse(manifest?.createdAt);
    const modified = stat.size !== manifest?.bytes || (manifestStat && stat.mtimeMs > manifestStat.mtimeMs + 5);
    return {
      name, file, manifest, bytes: stat.size, at: Number.isFinite(when) ? new Date(when).toISOString() : stat.mtime.toISOString(),
      integrity: validManifest ? 'ok' : null,
      status: !validManifest ? 'unverified' : modified ? 'changed' : 'created',
      revision: [stat.size, stat.mtimeMs, stat.ctimeMs, manifestStat?.mtimeMs, manifest?.sha256].join(':')
    };
  } catch { return null; }
}

export function listSnapshots(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map(name => snapshotEntry(dir, name)).filter(Boolean)
    .map(({ file, manifest, ...entry }) => entry)
    .sort((a, b) => (Date.parse(b.at) - Date.parse(a.at)) || (a.name < b.name ? 1 : -1));
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 生成时通过仅说明过去的状态。核验和下载都核对当前文件的校验值。 */
export async function verifySnapshot(dir, name, includeFile = false) {
  const entry = snapshotEntry(dir, name);
  if (!entry) return { ok: false, status: 404, error: '快照不存在或文件名无效' };
  if (!entry.integrity || entry.manifest.bytes !== entry.bytes) {
    return { ...entry, ok: false, status: 409, error: '文件大小或清单不一致，请使用其他快照' };
  }
  try {
    const data = includeFile ? await fs.promises.readFile(entry.file) : null;
    const sha = data ? crypto.createHash('sha256').update(data).digest('hex') : await sha256File(entry.file);
    if (sha !== entry.manifest.sha256 || snapshotEntry(dir, name)?.revision !== entry.revision) {
      return { ...entry, ok: false, status: 409, error: '快照校验值不匹配，或文件在读取期间变化' };
    }
    return { ...entry, ok: true, checkedAt: new Date().toISOString(), data };
  } catch {
    return { ...entry, ok: false, status: 409, error: '快照读取失败，请刷新列表后重试' };
  }
}

/**
 * 给快照统计行数：恢复前就能确认「这份文件里到底有没有数据」。
 *
 * 这里必须用读写连接并切回 delete journal：备份过程中目标库会沿用 WAL，
 * 只读打开还会留下 -wal/-shm 旁路文件，恢复脚本会判定它是「活库」而拒绝。
 * 切模式会做一次 checkpoint 并清掉旁路文件，产物才是可搬移的独立文件。
 */
function inspect(file) {
  const probe = new DatabaseSync(file);
  try {
    try { probe.exec('pragma journal_mode=delete'); } catch { /* 已被占用时保持原样 */ }
    const integrity = probe.prepare('pragma integrity_check').get().integrity_check;
    const tables = probe.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
      .all().map((row) => row.name);
    const tableCounts = {};
    for (const table of tables) {
      tableCounts[table] = probe.prepare(`select count(*) n from "${table}"`).get().n;
    }
    return { integrity, tableCounts };
  } finally {
    probe.close();
    for (const suffix of ['-wal', '-shm']) {
      try {
        const side = file + suffix;
        if (fs.existsSync(side) && fs.statSync(side).size === 0) fs.rmSync(side, { force: true });
      } catch { /* 忽略 */ }
    }
  }
}

/**
 * 用 SQLite 在线备份 API 生成一致性副本，并写出带 sha256 的校验清单。
 * 与 scripts/backup.mjs 共用：手工备份和定时快照产物格式一致，恢复流程不用分两套。
 */
export async function snapshotTo(sourceDb, outPath, meta = {}) {
  if (fs.existsSync(outPath)) throw new Error('备份目标已存在，请指定新文件。');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  await backup(sourceDb, outPath);
  try {
    const { integrity, tableCounts } = inspect(outPath);
    if (integrity !== 'ok') throw new Error('备份完整性检查失败：' + integrity);
    const manifest = {
      createdAt: new Date().toISOString(),
      source: meta.source || null,
      backup: outPath,
      bytes: fs.statSync(outPath).size,
      sha256: await sha256File(outPath),
      integrity,
      tableCounts
    };
    fs.writeFileSync(outPath.replace(/\.db$/i, '.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    return manifest;
  } catch (err) {
    /* 校验不过的副本必须删掉：留着会让恢复时误以为「有备份」。 */
    try { fs.rmSync(outPath, { force: true }); } catch { /* 忽略 */ }
    throw err;
  }
}

function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * 生成一份快照并清理超出保留份数的旧文件（含对应 manifest）。
 * @returns {Promise<{name: string, bytes: number, pruned: string[], tableCounts?: object, skipped?: string}>}
 */
const pendingSnapshots = new WeakMap();

export async function createSnapshot(db, options) {
  if (pendingSnapshots.has(db)) return pendingSnapshots.get(db);
  const pending = writeSnapshot(db, options);
  pendingSnapshots.set(db, pending);
  try { return await pending; }
  finally { pendingSnapshots.delete(db); }
}

async function writeSnapshot(db, options) {
  const dir = options?.dir;
  if (!dir) throw new Error('缺少快照目录');
  const keep = Math.max(1, Math.trunc(Number(options.keep) || 7));
  const at = options.at instanceof Date ? options.at : new Date();
  const minFree = Number.isFinite(options.minFreeBytes) ? options.minFreeBytes : 128 * 1024 * 1024;

  fs.mkdirSync(dir, { recursive: true });

  const free = freeBytes(dir);
  if (free !== null && free < minFree) {
    return {
      name: '', bytes: 0, pruned: [],
      skipped: `磁盘剩余 ${(free / 1048576).toFixed(0)}MB，低于 ${(minFree / 1048576).toFixed(0)}MB，跳过快照`
    };
  }

  /* 同一秒内多次触发时加序号，避免备份目标已存在。 */
  const base = `platform-${stamp(at)}`;
  let name = `${base}.db`;
  for (let i = 1; fs.existsSync(path.join(dir, name)); i += 1) {
    name = `${base}-${i}.db`;
    if (i > 50) throw new Error('快照文件名冲突过多');
  }
  const target = path.join(dir, name);

  const manifest = await snapshotTo(db, target, { source: options.source });
  const pruned = [];
  for (const item of listSnapshots(dir).slice(keep)) {
    try {
      fs.rmSync(path.join(dir, item.name), { force: true });
      fs.rmSync(path.join(dir, item.name.replace(/\.db$/i, '.manifest.json')), { force: true });
      pruned.push(item.name);
    } catch (err) {
      console.error('[backup] 清理旧快照失败', item.name, err.message);
    }
  }

  return { name, bytes: manifest.bytes, pruned, tableCounts: manifest.tableCounts };
}

/** 距上一份快照是否已经到了该备份的时机。 */
export function needsSnapshot(items, intervalHours, now = Date.now()) {
  if (!items.length) return true;
  const newest = Date.parse(items[0].at);
  if (!Number.isFinite(newest)) return true;
  /* 留 5 分钟余量：避免「23:59 建过、00:01 重启」被判定为还不到时间。 */
  return now - newest >= intervalHours * 3600000 - 5 * 60000;
}

/**
 * 启动快照调度：立刻补一次（重启不丢当天快照），之后每 30 分钟检查一次。
 * 定时器 unref，不阻止进程退出；同一时刻只允许一个备份在跑。
 */
export function startBackupScheduler(db, config = backupConfig()) {
  if (config.disabled) {
    console.log('[backup] 已通过 PLATFORM_BACKUP_DISABLED=1 关闭');
    return { stop() {}, run: async () => null };
  }

  let running = false;
  const run = async (reason = 'manual') => {
    if (running) return null;
    running = true;
    try {
      const items = listSnapshots(config.dir).filter(item => item.status === 'created');
      if (reason !== 'manual' && !needsSnapshot(items, config.intervalHours)) return null;
      const result = await createSnapshot(db, { dir: config.dir, keep: config.keep, source: config.source });
      if (result.skipped) {
        console.log('[backup] ' + result.skipped);
        return null;
      }
      console.log(`[backup] 已生成 ${result.name}（${(result.bytes / 1048576).toFixed(1)}MB）`
        + (result.pruned.length ? `，清理 ${result.pruned.length} 份旧快照` : ''));
      return result;
    } catch (err) {
      console.error('[backup] 快照失败：' + err.message);
      return null;
    } finally {
      running = false;
    }
  };

  run('startup');
  const timer = setInterval(() => { run('tick'); }, 30 * 60 * 1000);
  timer.unref();
  return { stop: () => clearInterval(timer), run };
}
