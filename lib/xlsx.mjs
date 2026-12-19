/* 读取 .xlsx 的表格内容：只用 Node 内置 zlib 解析 ZIP 与工作表 XML，不引入第三方依赖。
   支持共享字符串（t="s"）、内联字符串（t="inlineStr"）与普通数值。 */
import zlib from 'node:zlib';

const decodeXml = (text) => String(text)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&');

function endOfCentralDirectory(buf) {
  const floor = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= floor; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function readZipEntries(buf) {
  const eocd = endOfCentralDirectory(buf);
  if (eocd < 0) throw new Error('不是有效的 xlsx 文件（缺少 ZIP 结尾标记）');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.slice(offset + 46, offset + 46 + nameLength).toString('utf8');
    entries.set(name, { method, compressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/* 解包上限：只限上传体积挡不住“压缩后很小、解开极大”的工作簿。
   四个维度分别设限——单个条目、解包总量、行数、单元格文本长度——任何一个越界都直接拒绝并说明原因。 */
export const XLSX_LIMITS = {
  entryBytes: 8 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
  rows: 5000,
  columns: 200,
  cellChars: 4096
};

const tooLarge = (what, limit) => new Error(`Excel 解包后${what}超过上限（${Math.round(limit / 1024 / 1024)} MB），请拆分或精简后再导入`);

function readEntry(buf, entry, budget, limit = XLSX_LIMITS.entryBytes) {
  const nameLength = buf.readUInt16LE(entry.localOffset + 26);
  const extraLength = buf.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const raw = buf.slice(start, start + entry.compressedSize);
  /* maxOutputLength 让 zlib 在越界处中止，而不是先解出整块内存再判断。 */
  let data;
  try {
    data = entry.method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: limit });
  } catch (err) {
    if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /buffer/i.test(err.message || ''))) throw tooLarge('单个工作表', limit);
    throw new Error('Excel 文件已损坏，无法解包：' + (err.message || err));
  }
  if (data.length > limit) throw tooLarge('单个工作表', limit);
  if (budget) {
    budget.total += data.length;
    if (budget.total > XLSX_LIMITS.totalBytes) throw tooLarge('总量', XLSX_LIMITS.totalBytes);
  }
  return data;
}

function sharedStrings(buf, entries, budget) {
  const entry = entries.get('xl/sharedStrings.xml');
  if (!entry) return [];
  const xml = readEntry(buf, entry, budget).toString('utf8');
  const list = [];
  for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const parts = [...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1]));
    list.push(parts.join(''));
  }
  return list;
}

const columnIndex = (letters) => {
  let value = 0;
  for (const ch of letters) value = value * 26 + (ch.charCodeAt(0) - 64);
  return value - 1;
};

function sheetMatrix(xml, strings) {
  const matrix = [];
  for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    if (matrix.length >= XLSX_LIMITS.rows) throw new Error(`Excel 行数超过上限（${XLSX_LIMITS.rows} 行），请拆分后再导入`);
    const cells = [];
    for (const cell of row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cell[1];
      const body = cell[2];
      const ref = /r="([A-Z]+)\d+"/.exec(attrs);
      const type = /t="([^"]+)"/.exec(attrs);
      let value = '';
      if (type && type[1] === 's') {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body);
        if (v) value = strings[Number(v[1])] ?? '';
      } else if (type && type[1] === 'inlineStr') {
        value = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1])).join('');
      } else {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body);
        value = v ? decodeXml(v[1]) : '';
      }
      /* 单元格超长多半是整段文本粘进了表格，逐格截断会静默丢数据，直接拒绝更安全。 */
      if (value.length > XLSX_LIMITS.cellChars) {
        throw new Error(`Excel 单元格文本超过上限（${XLSX_LIMITS.cellChars} 字），请精简后再导入`);
      }
      if (ref) cells[columnIndex(ref[1])] = value;
    }
    if (cells.length > XLSX_LIMITS.columns) throw new Error(`Excel 列数超过上限（${XLSX_LIMITS.columns} 列），请删除多余列后再导入`);
    matrix.push(Array.from(cells, (v) => v ?? ''));
  }
  return matrix;
}

export function parseXlsx(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const entries = readZipEntries(buf);
  const sheetName = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]))[0];
  if (!sheetName) throw new Error('xlsx 中没有找到工作表');
  /* 共享字符串与工作表共用一个预算，防止多张表叠加绕过单表上限。 */
  const budget = { total: 0 };
  const strings = sharedStrings(buf, entries, budget);
  return sheetMatrix(readEntry(buf, entries.get(sheetName), budget).toString('utf8'), strings);
}

/* 名单表头：姓名、学号、账号三列可任选组合。
   支持「姓名+账号」「学号+账号」「姓名+学号+账号」，也兼容旧的两列「学号+姓名」（学号即账号）。 */
export function parseRosterMatrix(matrix) {
  const headerAlias = {
    no: ['学号', '学生学号', '编号', '考生号', '学号/编号'],
    name: ['姓名', '学生姓名', '名字', '考生姓名'],
    account: ['账号', '平台账号', '登录账号', '用户名', '用户id', 'id', '账户']
  };
  const normalize = (v) => String(v == null ? '' : v).replace(/[\s\u3000]/g, '');
  const findCol = (cells, aliases) => cells.findIndex((cell) => {
    const value = normalize(cell).toLowerCase();
    return value && aliases.some((alias) => value === alias.toLowerCase() || value.includes(alias.toLowerCase()));
  });
  const first = matrix[0] || [];
  let noCol = findCol(first, headerAlias.no);
  let nameCol = findCol(first, headerAlias.name);
  let accountCol = findCol(first, headerAlias.account);
  /* 有账号列且至少带上姓名或学号之一，或旧式「学号+姓名」，才认定首行是表头 */
  const headed = (accountCol >= 0 && (noCol >= 0 || nameCol >= 0)) || (noCol >= 0 && nameCol >= 0);
  const body = headed ? matrix.slice(1) : matrix;
  if (!headed) {
    /* 无表头：按“学号、姓名、账号”的常见顺序识别，两列时学号即账号 */
    noCol = 0; nameCol = 1; accountCol = 2;
  }
  const rows = body.map((cells) => {
    const no = noCol >= 0 ? normalize(cells[noCol]) : '';
    const name = nameCol >= 0 ? normalize(cells[nameCol]) : '';
    const account = accountCol >= 0 ? normalize(cells[accountCol]) : '';
    return { '学号': no, '姓名': name, '账号': account || no };
  }).filter((row) => row['学号'] || row['姓名'] || row['账号']);
  if (!rows.length) throw new Error('表格里没有可识别的学生记录');
  return rows;
}

/* 题库表头：六列必填、五列选项可选；列名与 CSV/TXT/JSON 的字段保持一致。
   支持常见别名与空格差异，列序不限；首行必须包含六列必填表头。 */
const QUESTION_FIELDS = ['外部题号', '题型', '题干', '答案', '主考点', '解析',
  '选项A', '选项B', '选项C', '选项D', '选项E'];
const QUESTION_ALIASES = {
  '外部题号': ['题号', '外部编号', '题目编号', '原题号'],
  '题型': ['题目类型', '类型'],
  '题干': ['题目', '问题', '题目内容'],
  '答案': ['正确答案', '参考答案', '答案选项'],
  '主考点': ['考点', '考点编号', '知识点', '知识点编号'],
  '解析': ['答案解析', '解析说明', '说明'],
  '选项A': ['A', '选项 A'], '选项B': ['B', '选项 B'], '选项C': ['C', '选项 C'],
  '选项D': ['D', '选项 D'], '选项E': ['E', '选项 E']
};
export function parseQuestionMatrix(matrix) {
  const normalize = (v) => String(v == null ? '' : v).replace(/[\s\u3000]/g, '').trim();
  const header = (matrix[0] || []).map(normalize);
  const indexOf = (name) => {
    const aliases = [name, ...(QUESTION_ALIASES[name] || [])].map(normalize);
    let index = header.findIndex(cell => aliases.includes(cell));
    if (index < 0) {
      index = header.findIndex(cell => aliases.some(alias => alias.length > 1 && cell.includes(alias)));
    }
    return index;
  };
  const required = QUESTION_FIELDS.slice(0, 6);
  const missing = required.filter(name => indexOf(name) < 0);
  if (missing.length) throw new Error('Excel 表头缺少：' + missing.join('、'));
  const indexes = Object.fromEntries(QUESTION_FIELDS.map(name => [name, indexOf(name)]));
  const rows = matrix.slice(1).map((cells) => {
    const row = {};
    QUESTION_FIELDS.forEach((name) => {
      const i = indexes[name];
      row[name] = i >= 0 && cells[i] != null ? String(cells[i]).trim() : '';
    });
    return row;
  }).filter(row => QUESTION_FIELDS.some(name => row[name]));
  if (!rows.length) throw new Error('Excel 里没有可导入的题目');
  return rows;
}
