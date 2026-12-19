/* 解析 Excel 另存的 CSV、制表符文本或 JSON，不拆开引号内的逗号与换行。 */
(function () {
  function delimited(text) {
    const first = text.split(/\r?\n/, 1)[0].replace(/"(?:[^"]|"")*"/g, '');
    const delimiter = first.includes('\t') ? '\t' : first.includes(',') ? ',' : '，';
    let fields = [], value = '', quoted = false, endedQuote = false;
    const records = [];
    const endField = () => { fields.push(value.trim()); value = ''; endedQuote = false; };
    const endRow = () => {
      endField();
      if (fields.some(Boolean)) records.push(fields);
      fields = [];
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { value += '"'; i++; }
        else if (ch === '"') { quoted = false; endedQuote = true; }
        else value += ch;
      } else if (ch === delimiter) endField();
      else if (ch === '\n' || ch === '\r') {
        endRow();
        if (ch === '\r' && text[i + 1] === '\n') i++;
      } else if (ch === '"' && !value.trim() && !endedQuote) {
        value = '';
        quoted = true;
      } else if (endedQuote && ch.trim()) throw new Error('引号后的字段格式不正确。');
      else if (!endedQuote) value += ch;
    }
    if (quoted) throw new Error('文件中有未闭合的引号。');
    if (fields.length || value || endedQuote) endRow();
    return records;
  }

  const normalizeHeader = (text) => String(text == null ? '' : text).replace(/[\s\u3000]/g, '').trim();

  /* required 为平台标准字段名；aliases 罗列常见写法，列序不限，表头只要命中别名即可识别。
     requiredAny 表示“其中任意一列存在即可”，用于名单这类列组合不固定的表格。 */
  function parse(text, { required = [], optional = [], unheaded = false, aliases = {}, requiredAny = [] }) {
    const value = text.replace(/^\uFEFF/, '').trim();
    if (!value) throw new Error('文件是空的。');
    const aliasOf = (name) => [name, ...(aliases[name] || [])].map(normalizeHeader);
    const matchCell = (name, cell) => {
      const target = normalizeHeader(cell);
      if (!target) return false;
      return aliasOf(name).some((alias) => target === alias || target.includes(alias));
    };
    const fields = [...required, ...optional];
    let rows;
    if (/^[\[{]/.test(value)) {
      let data;
      try { data = JSON.parse(value); } catch { throw new Error('JSON 格式不正确。'); }
      rows = Array.isArray(data) ? data : data?.rows;
      if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error('JSON 应包含由记录对象组成的数组。');
      }
      rows = rows.map((row) => Object.fromEntries(fields.map((name) => {
        if (Object.hasOwn(row, name)) return [name, row[name]];
        const key = Object.keys(row).find((k) => matchCell(name, k));
        return [name, key ? row[key] : ''];
      })));
    } else {
      const [first, ...rest] = delimited(value);
      if (!first) throw new Error('没有读取到记录。');
      const index = fields.map(name => {
        const exact = first.findIndex(cell => normalizeHeader(cell) === name);
        return exact >= 0 ? exact : first.findIndex(cell => matchCell(name, cell));
      });
      const headed = index.slice(0, required.length).every((i) => i >= 0)
        && (requiredAny.length === 0 || requiredAny.some(name => index[fields.indexOf(name)] >= 0));
      if (!headed && !unheaded) throw new Error('表头需要包含：' + (required.length ? required.join('、') : requiredAny.join(' 或 ')));
      if (!headed && first.some((cell) => required.includes(normalizeHeader(cell)))) {
        throw new Error('表头需要包含：' + required.join('、'));
      }
      const records = headed ? rest : [first, ...rest];
      rows = records.map((row) => Object.fromEntries(fields.map((name, i) => [
        name, headed ? (row[index[i]] ?? '') : (row[i] ?? '')
      ])));
    }
    if (!rows.length) throw new Error('没有可导入的数据。');
    return rows;
  }
  /* xlsx 是二进制容器，按分块转 base64 交给服务端解析，避免大文件撑爆调用栈 */
  async function readXlsx(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  window.PlatformImport = { parse, readXlsx };
})();
