import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { snapshotTo } from '../lib/backup.mjs';

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const hit = argv.find((x) => x.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : def;
};
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = path.resolve(opt('db', process.env.PLATFORM_DB_PATH || path.join(ROOT, 'data', 'platform.db')));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = path.resolve(opt('out', path.join(ROOT, '..', 'work', 'ai05-load', `platform-${stamp}.db`)));

if (!fs.existsSync(DB)) {
  console.error('源数据库不存在：' + DB);
  process.exit(1);
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });

/* 与定时快照共用同一实现：产物都是 .db + .manifest.json，恢复流程不分两套。 */
const source = new DatabaseSync(DB, { readOnly: true });
let manifest;
try {
  manifest = await snapshotTo(source, OUT, { source: DB });
} finally {
  source.close();
}
const manifestPath = OUT.replace(/\.db$/i, '.manifest.json');
console.log(JSON.stringify({
  backup: OUT, manifest: manifestPath, sha256: manifest.sha256,
  tables: Object.keys(manifest.tableCounts).length
}, null, 2));
console.log('BACKUP=OK');
