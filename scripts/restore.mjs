#!/usr/bin/env node
/**
 * 从经过验证的备份恢复。--force 仅在服务停止后使用，并保留原数据库和旁路文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const opt = (name) => args.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const suffixes = ['', '-wal', '-shm', '-journal'];

function verify(file, manifest) {
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (manifest && sha256 !== manifest.sha256) throw new Error('备份 SHA-256 与清单不一致');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare('pragma integrity_check').get();
    if (integrity.integrity_check !== 'ok') throw new Error('SQLite 完整性检查未通过');
    const tables = db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all();
    if (!['users', 'exam_sessions', 'exam_attempts', 'exam_answers', 'exam_reports'].every(name => tables.some(t => t.name === name))) {
      throw new Error('此文件不是可恢复的平台数据库');
    }
    for (const { name } of tables) {
      const count = db.prepare('select count(*) n from "' + name.replaceAll('"', '""') + '"').get().n;
      if (manifest && Object.hasOwn(manifest.tableCounts, name) && manifest.tableCounts[name] !== count) {
        throw new Error('备份行数与校验清单不一致：' + name);
      }
    }
    return sha256;
  } finally { db.close(); }
}

function restore() {
  if (!opt('from')) throw new Error('请使用 --from 指定已校验的备份');
  const from = fs.realpathSync(opt('from'));
  const to = path.resolve(opt('to') || path.join(root, 'data', 'platform-restored.db'));
  const targets = suffixes.map(suffix => to + suffix).filter(f => fs.existsSync(f));
  if (targets.some(f => fs.realpathSync(f) === from)) throw new Error('目标与备份是同一文件');
  if (targets.length && !args.includes('--force')) throw new Error('目标文件或旁路文件已存在。请先停服，再指定新路径或使用 --force');
  if (suffixes.slice(1).some(suffix => fs.existsSync(from + suffix))) throw new Error('请使用在线备份生成的独立文件，不能恢复仍带旁路文件的活库');
  const manifestPath = from.replace(/\.db$/i, '.manifest.json');
  const manifest = manifestPath !== from && fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  const expectedHash = verify(from, manifest);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tag = crypto.randomUUID();
  const stage = to + '.restore-' + tag;
  const archived = [];
  try {
    fs.copyFileSync(from, stage, fs.constants.COPYFILE_EXCL);
    if (verify(stage, manifest) !== expectedHash) throw new Error('恢复副本与源已验证的备份不一致');
    for (const original of targets) {
      const archive = original + '.before-restore-' + tag;
      fs.renameSync(original, archive);
      archived.push([original, archive]);
    }
    fs.renameSync(stage, to);
  } catch (err) {
    for (const [original, archive] of archived.reverse()) fs.renameSync(archive, original);
    throw err;
  } finally {
    for (const suffix of suffixes) fs.rmSync(stage + suffix, { force: true });
  }
  console.log(JSON.stringify({ restored: to, sha256: expectedHash, manifestChecked: !!manifest, archived: archived.map(([, f]) => f) }, null, 2));
  console.log('RESTORE=OK');
}

try { restore(); }
catch (err) { console.error(err.message); console.error('RESTORE=FAIL'); process.exitCode = 1; }
