// 仅覆盖 cordis.patch.yml 配置块所需的 YAML 子集：嵌套 map、行内/块状数组、
// 标量（布尔 / 数字 / 单双引号字符串 / 裸字符串 / 空数组 / 空对象）。
// 目的不是做通用 YAML，而是把 dsh-connect-workbuddy 的 config 子树安全地
// 解析成对象、再原样风格序列化回去，最大限度减少 diff。

export function parseScalar(raw) {
  const s = String(raw).trim();
  if (s === '') return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (s === '[]') return [];
  if (s === '{}') return {};
  if (s === "''") return '';
  if (s === '""') return '';
  if (/^'[\s\S]*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^"[\s\S]*"$/.test(s)) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return Number.parseFloat(s);
  return s;
}

function stripComment(line) {
  // 去掉行尾注释，但保留引号内的 #。config 块里基本没有注释，容错处理。
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"') i++;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function splitKeyValue(text) {
  // 找到第一个不在引号里的 ": "
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"') i++;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === ':' && (i === text.length - 1 || text[i + 1] === ' ')) {
      return { key: text.slice(0, i).trim(), rest: text.slice(i + 1).trim() };
    }
  }
  return null;
}

/**
 * 解析一个缩进块为 JS 值。lines 是形如 {indent, text} 的非空行数组。
 */
function parseBlock(lines, indexRef, minIndent) {
  if (indexRef.i >= lines.length) return undefined;
  const first = lines[indexRef.i];
  if (first.indent < minIndent) return undefined;

  const isSeq = first.text === '-' || first.text.startsWith('- ');
  if (isSeq) {
    const arr = [];
    while (indexRef.i < lines.length) {
      const cur = lines[indexRef.i];
      if (cur.indent < minIndent || !(cur.text === '-' || cur.text.startsWith('- '))) break;
      if (cur.indent > minIndent) break;
      const itemText = cur.text === '-' ? '' : cur.text.slice(2).trim();
      indexRef.i++;
      if (itemText === '') {
        if (indexRef.i < lines.length && lines[indexRef.i].indent > minIndent) {
          arr.push(parseBlock(lines, indexRef, lines[indexRef.i].indent));
        } else arr.push(null);
        continue;
      }
      const kv = splitKeyValue(itemText);
      if (kv && kv.key) {
        const obj = {};
        const childIndent = minIndent + 2;
        if (kv.rest === '') {
          if (indexRef.i < lines.length && lines[indexRef.i].indent > cur.indent) {
            obj[kv.key] = parseBlock(lines, indexRef, lines[indexRef.i].indent);
          } else obj[kv.key] = null;
        } else obj[kv.key] = parseScalar(kv.rest);
        // 同一数组项里后续键，缩进为 minIndent+2
        while (indexRef.i < lines.length && lines[indexRef.i].indent === childIndent &&
               !(lines[indexRef.i].text === '-' || lines[indexRef.i].text.startsWith('- '))) {
          const line = lines[indexRef.i];
          const pair = splitKeyValue(line.text);
          if (!pair) break;
          indexRef.i++;
          if (pair.rest === '') {
            if (indexRef.i < lines.length && lines[indexRef.i].indent > childIndent) {
              obj[pair.key] = parseBlock(lines, indexRef, lines[indexRef.i].indent);
            } else obj[pair.key] = null;
          } else obj[pair.key] = parseScalar(pair.rest);
        }
        arr.push(obj);
      } else arr.push(parseScalar(itemText));
    }
    return arr;
  }

  const obj = {};
  while (indexRef.i < lines.length) {
    const cur = lines[indexRef.i];
    if (cur.indent < minIndent) break;
    if (cur.indent > minIndent) break;
    if (cur.text === '-' || cur.text.startsWith('- ')) break;
    const kv = splitKeyValue(cur.text);
    if (!kv) { indexRef.i++; continue; }
    indexRef.i++;
    if (kv.rest === '') {
      if (indexRef.i < lines.length && lines[indexRef.i].indent > minIndent) {
        obj[kv.key] = parseBlock(lines, indexRef, lines[indexRef.i].indent);
      } else obj[kv.key] = null;
    } else obj[kv.key] = parseScalar(kv.rest);
  }
  return obj;
}

export function parseYamlBlock(text) {
  const rawLines = [];
  for (const raw of text.split(/\r?\n/)) {
    const noComment = stripComment(raw);
    if (noComment.trim() === '') continue;
    const indent = noComment.match(/^ */)[0].length;
    rawLines.push({ indent, text: noComment.slice(indent).replace(/\s+$/, '') });
  }
  // YAML 折叠标量：若某行是 "key: <非空标量>"，紧随其后缩更深且没有键冒号的行，
  // 视为该标量的续行（上游 cordis.patch.yml 的 descriptionEn 就有这种换行）。
  const lines = [];
  for (const line of rawLines) {
    const prev = lines[lines.length - 1];
    if (prev && line.indent > prev.indent) {
      const pv = splitKeyValue(prev.text);
      const cv = splitKeyValue(line.text);
      const plainRest = pv && pv.rest && !/^['"\[\{]/.test(pv.rest) &&
        !['true', 'false', 'null', '~'].includes(pv.rest) && !/^-?\d+(\.\d+)?$/.test(pv.rest);
      if (plainRest && !cv && !(line.text === '-' || line.text.startsWith('- '))) {
        prev.text += ' ' + line.text;
        continue;
      }
    }
    lines.push(line);
  }
  if (lines.length === 0) return {};
  const ref = { i: 0 };
  return parseBlock(lines, ref, lines[0].indent) ?? {};
}

function scalarToYaml(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const s = String(value);
  if (s === '') return "''";
  // 需要引号的情形：含冒号+空格、以特殊字符开头、纯数字样字符串、含 # 等
  if (/:\s/.test(s) || /^[-?:,\[\]{}#&*!|>'"%@`]/.test(s) || /^-?\d+(\.\d+)?$/.test(s) ||
      /[\r\n]/.test(s) || /\s#/.test(s) || s === 'true' || s === 'false' || s === 'null') {
    return JSON.stringify(s);
  }
  return s;
}

function emitBlock(value, indent, out) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) { out.push(`${pad}[]`); return; }
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        const entries = Array.isArray(item)
          ? null
          : Object.entries(item);
        if (entries && entries.length) {
          const [k0, v0] = entries[0];
          if (v0 !== null && typeof v0 === 'object' && (Array.isArray(v0) ? v0.length : Object.keys(v0).length)) {
            out.push(`${pad}- ${k0}:`);
            emitBlock(v0, indent + 4, out);
          } else if (Array.isArray(v0) && v0.length === 0) {
            out.push(`${pad}- ${k0}: []`);
          } else if (v0 && typeof v0 === 'object') {
            out.push(`${pad}- ${k0}: {}`);
          } else {
            out.push(`${pad}- ${k0}: ${scalarToYaml(v0)}`);
          }
          for (const [k, v] of entries.slice(1)) {
            if (v !== null && typeof v === 'object' && (Array.isArray(v) ? v.length : Object.keys(v).length)) {
              out.push(`${pad}  ${k}:`);
              emitBlock(v, indent + 4, out);
            } else if (Array.isArray(v) && v.length === 0) {
              out.push(`${pad}  ${k}: []`);
            } else if (v && typeof v === 'object') {
              out.push(`${pad}  ${k}: {}`);
            } else {
              out.push(`${pad}  ${k}: ${scalarToYaml(v)}`);
            }
          }
        } else out.push(`${pad}- {}`);
      } else out.push(`${pad}- ${scalarToYaml(item)}`);
    }
    return;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) { out.push(`${pad}{}`); return; }
    for (const [k, v] of entries) {
      if (v !== null && typeof v === 'object' && (Array.isArray(v) ? v.length : Object.keys(v).length)) {
        out.push(`${pad}${k}:`);
        emitBlock(v, indent + 2, out);
      } else if (Array.isArray(v) && v.length === 0) {
        out.push(`${pad}${k}: []`);
      } else if (v && typeof v === 'object') {
        out.push(`${pad}${k}: {}`);
      } else {
        out.push(`${pad}${k}: ${scalarToYaml(v)}`);
      }
    }
    return;
  }
  out.push(`${pad}${scalarToYaml(value)}`);
}

export function stringifyYamlBlock(value, baseIndent = 4) {
  const out = [];
  emitBlock(value, baseIndent, out);
  return out.join('\n');
}
