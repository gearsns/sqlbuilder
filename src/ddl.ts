// DDL(CREATE TABLE 文)からテーブル一覧を読み取る。PostgreSQL / MySQL / SQLite / SQL Server の一般的な書き方に対応。
// 目的は「テーブル名・列名・型・主キー」を取り出すことで、制約・インデックス・外部キーなどは読み飛ばす。
// あわせて、DDL に書かれたコメントを論理名(日本語名)として読み取る:
//   - MySQL / MariaDB        … 列定義の COMMENT '…' と、テーブル末尾の COMMENT='…'
//   - PostgreSQL / Oracle ほか … COMMENT ON TABLE x IS '…' / COMMENT ON COLUMN x.y IS '…'
//   - SQL Server             … sp_addextendedproperty の MS_Description
// 行コメント(-- …)や /* … */ は論理名としては扱わない。
import { cleanType, IDENT } from './drafts';
import { cleanLabel } from './labels';
import type { Column, TableDef } from './schema';

export interface DdlResult { tables: TableDef[]; skipped: string[]; labels: { tables: number; columns: number } }

export const MAX_SCHEMA_TABLES = 5000;
export const MAX_SCHEMA_COLUMNS = 300;
export const MAX_SCHEMA_NAME = 60;

// 列定義の「型」はここに挙げる語の手前まで。例: "varchar(20) NOT NULL" → "varchar(20)"
const STOP = new Set([
  'NOT', 'NULL', 'DEFAULT', 'PRIMARY', 'REFERENCES', 'UNIQUE', 'CHECK', 'COLLATE', 'CONSTRAINT', 'AUTO_INCREMENT',
  'AUTOINCREMENT', 'GENERATED', 'COMMENT', 'IDENTITY', 'ON', 'CHARSET', 'AS', 'KEY', 'ENCODE', 'SERIAL_',
]);
// テーブル制約の行(列定義ではない)
const TABLE_LEVEL = new Set(['CONSTRAINT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'KEY', 'INDEX', 'CHECK', 'FULLTEXT', 'SPATIAL', 'EXCLUDE', 'LIKE', 'PERIOD']);

// 文字列・引用符つき識別子の中は触らずに、コメントだけ空白に置き換える
function stripComments(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; ) {
    const ch = src[i];
    const two = src.slice(i, i + 2);
    if (two === '--') { while (i < src.length && src[i] !== '\n') i++; out += ' '; continue; }
    if (two === '/*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; out += ' '; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === ch) { if (src[j + 1] === ch) { j += 2; continue; } break; }
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// 先頭の識別子を1つ読む("x" / `x` / [x] / bare)。引用符は外して返す
function readIdent(s: string, from = 0): { name: string; end: number } | null {
  const m = /^\s*(?:"((?:[^"]|"")+)"|`([^`]+)`|\[([^\]]+)\]|([^\s,()."`[\]]+))/.exec(s.slice(from));
  if (!m) return null;
  const name = (m[1] ?? m[2] ?? m[3] ?? m[4]).replace(/""/g, '"');
  return { name, end: from + m[0].length };
}

// schema.table / db.schema.table のような修飾名は、最後の部分をテーブル名、その1つ手前をスキーマ名にする
function readQualified(s: string, from: number): { name: string; schema?: string; end: number } | null {
  let cur = readIdent(s, from);
  if (!cur) return null;
  let schema: string | undefined;
  while (s[cur.end] === '.') {
    const next = readIdent(s, cur.end + 1);
    if (!next) break;
    schema = cur.name;
    cur = next;
  }
  return { name: cur.name, schema, end: cur.end };
}

// 対応する閉じ括弧の位置(引用符の中は数えない)。無ければ -1
function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const e = s.indexOf(ch, i + 1);
      if (e < 0) return -1;
      i = e;
    } else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

// 括弧の外にあるカンマで分割する
function splitTop(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const e = body.indexOf(ch, i + 1);
      const end = e < 0 ? body.length - 1 : e;
      cur += body.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

function scanType(rest: string): string {
  let depth = 0;
  let out = '';
  for (let i = 0; i < rest.length; ) {
    const ch = rest[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth === 0 && /[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(rest[i - 1]))) {
      const w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest.slice(i))![0];
      const up = w.toUpperCase();
      // "character varying(50)" は型。"CHARACTER SET utf8" だけが終端
      if (STOP.has(up) || (up === 'CHARACTER' && /^\s+SET\b/i.test(rest.slice(i + w.length)))) break;
      out += w;
      i += w.length;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/\s+/g, ' ').trim();
}

// "(a, b)" の中の列名を取り出す(昇順指定 ASC/DESC や長さ指定 (10) は無視)
function listCols(inner: string): string[] {
  return splitTop(inner).map((p) => readIdent(p)?.name ?? '').filter(Boolean);
}

/* ---------- コメント(論理名)の読み取り ---------- */
const STR = String.raw`N?'((?:[^']|'')*)'`;
// コメントの1行目だけを論理名にする(2行目以降は補足とみなす)。'' は ' に戻す
const commentText = (raw: string): string => cleanLabel(raw.replace(/''/g, "'").split(/\r?\n/)[0]);

// "... COMMENT 'x'" / "COMMENT='x'" を探す。文字列リテラルの中の COMMENT という語は拾わない
function findComment(s: string): string {
  const re = new RegExp(`'(?:[^']|'')*'|\\bCOMMENT\\b\\s*=?\\s*N?'((?:[^']|'')*)'`, 'gi');
  let found = '';
  for (const m of s.matchAll(re)) if (m[1] !== undefined) found = commentText(m[1]);
  return found;
}

// from から、文の終わり(; または次の CREATE)までを切り出す。引用符の中は見ない
function statementTail(src: string, from: number): string {
  for (let i = from; i < src.length; i++) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const e = src.indexOf(ch, i + 1);
      if (e < 0) break;
      i = e;
      continue;
    }
    if (ch === ';') return src.slice(from, i);
    if ((ch === 'C' || ch === 'c') && !/[A-Za-z0-9_]/.test(src[i - 1] ?? ' ') && /^CREATE\b/i.test(src.slice(i, i + 7))) return src.slice(from, i);
  }
  return src.slice(from);
}

interface Comments { tables: Map<string, string>; columns: Map<string, string> }
const ckey = (t: string, c: string) => `${t.toLowerCase()}.${c.toLowerCase()}`;

// COMMENT ON TABLE/COLUMN ... IS '...'
function readCommentOn(src: string, out: Comments) {
  const re = /\bCOMMENT\s+ON\s+(?:(TABLE|VIEW|MATERIALIZED\s+VIEW|FOREIGN\s+TABLE)|(COLUMN))\s+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const parts: string[] = [];
    let cur = readIdent(src, re.lastIndex);
    if (!cur) continue;
    parts.push(cur.name);
    while (src[cur.end] === '.') {
      const next = readIdent(src, cur.end + 1);
      if (!next) break;
      parts.push(next.name);
      cur = next;
    }
    const is = new RegExp(`^\\s*IS\\s+(?:${STR}|NULL)`, 'i').exec(src.slice(cur.end));
    if (!is) continue;
    const text = is[1] !== undefined ? commentText(is[1]) : '';
    if (!text) continue;
    if (m[2]) { if (parts.length >= 2) out.columns.set(ckey(parts[parts.length - 2], parts[parts.length - 1]), text); }
    else out.tables.set(parts[parts.length - 1].toLowerCase(), text);
  }
}

// SQL Server: EXEC sp_addextendedproperty @name=N'MS_Description', @value=N'顧客', @level0type=N'SCHEMA', ... @level1type=N'TABLE', @level1name=N'customers' [, @level2type=N'COLUMN', @level2name=N'id']
// 位置引数(name, value, level0type, level0name, level1type, level1name, level2type, level2name)の書き方にも対応
const EXT_ARGS = ['name', 'value', 'level0type', 'level0name', 'level1type', 'level1name', 'level2type', 'level2name'];
function readExtendedProps(src: string, out: Comments) {
  const re = /\bsp_addextendedproperty\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let stmt = statementTail(src, re.lastIndex);
    const cut = /\n\s*(?:GO\b|EXEC(?:UTE)?\b)/i.exec(stmt);
    if (cut) stmt = stmt.slice(0, cut.index);
    const args = new Map<string, string>();
    let pos = 0;
    for (const a of stmt.matchAll(new RegExp(`(?:@(\\w+)\\s*=\\s*)?${STR}`, 'g'))) {
      const key = (a[1] ?? EXT_ARGS[pos] ?? '').toLowerCase();
      pos++;
      if (key) args.set(key, a[2].replace(/''/g, "'"));
    }
    if ((args.get('name') ?? '').toLowerCase() !== 'ms_description') continue;
    const text = commentText(args.get('value') ?? '');
    const t1 = (args.get('level1type') ?? '').toUpperCase();
    const tn = args.get('level1name');
    if (!text || t1 !== 'TABLE' || !tn) continue;
    const t2 = (args.get('level2type') ?? '').toUpperCase();
    const cn = args.get('level2name');
    if (t2 === 'COLUMN' && cn) out.columns.set(ckey(tn, cn), text);
    else if (!t2) out.tables.set(tn.toLowerCase(), text);
  }
}

export function parseDdl(raw: string): DdlResult {
  const src = stripComments(raw);
  const skipped: string[] = [];
  const tables: TableDef[] = [];
  const pkExtra = new Map<string, string[]>(); // ALTER TABLE ... ADD PRIMARY KEY 用(小文字のテーブル名)
  const comments: Comments = { tables: new Map(), columns: new Map() }; // 論理名(コメント)。後から出てきたものが優先

  const head =
    /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL\s+|LOCAL\s+)?(?:TEMP|TEMPORARY)\s+|UNLOGGED\s+|VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/gi;
  let m: RegExpExecArray | null;
  while ((m = head.exec(src))) {
    const q = readQualified(src, head.lastIndex);
    if (!q) continue;
    head.lastIndex = q.end;
    const tname = q.name;
    const sch = q.schema && IDENT.test(q.schema) && q.schema.length <= MAX_SCHEMA_NAME ? q.schema : undefined;
    let p = q.end;
    while (/\s/.test(src[p] ?? '')) p++;
    if (src[p] !== '(') { skipped.push(`${tname}: 列の定義が無い文(LIKE / AS SELECT など)のため読み飛ばしました`); continue; }
    const close = matchParen(src, p);
    if (close < 0) { skipped.push(`${tname}: 括弧が閉じていないため読み飛ばしました`); continue; }
    head.lastIndex = close + 1;
    const tableComment = findComment(statementTail(src, close + 1)); // ) ENGINE=InnoDB COMMENT='顧客' の部分

    if (!IDENT.test(tname)) { skipped.push(`${tname}: テーブル名に英数字と _ 以外を含むため対応外です`); continue; }
    if (tables.some((t) => t.name.toLowerCase() === tname.toLowerCase())) { skipped.push(`${sch ? `${sch}.` : ''}${tname}: 同名のテーブル(別スキーマを含む)が既にあるため読み飛ばしました`); continue; }

    const columns: Column[] = [];
    const pks = new Set<string>();
    for (const item of splitTop(src.slice(p + 1, close))) {
      const first = /^[A-Za-z_]+/.exec(item)?.[0].toUpperCase() ?? '';
      if (TABLE_LEVEL.has(first) && !/^["`[]/.test(item)) {
        const pk = /\bPRIMARY\s+KEY\s*(?:\w+\s*)?\(([^)]*)\)/i.exec(item);
        if (pk) listCols(pk[1]).forEach((c) => pks.add(c.toLowerCase()));
        continue;
      }
      const id = readIdent(item);
      if (!id) continue;
      if (!IDENT.test(id.name)) { skipped.push(`${tname}.${id.name}: 列名に英数字と _ 以外を含むため対応外です`); continue; }
      if (columns.some((c) => c.name.toLowerCase() === id.name.toLowerCase())) continue;
      const rest = item.slice(id.end);
      const col: Column = { name: id.name, type: cleanType(scanType(rest)) };
      if (/\bPRIMARY\s+KEY\b/i.test(rest)) col.pk = true;
      const cc = findComment(rest);
      if (cc) comments.columns.set(ckey(tname, id.name), cc);
      columns.push(col);
    }
    for (const c of columns) if (pks.has(c.name.toLowerCase())) c.pk = true;
    if (!columns.length) { skipped.push(`${tname}: 読み取れる列がありませんでした`); continue; }
    if (tableComment) comments.tables.set(tname.toLowerCase(), tableComment);
    tables.push({ name: tname, ...(sch ? { schema: sch } : {}), columns: columns.slice(0, MAX_SCHEMA_COLUMNS) });
  }

  const alter = /\bALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?/gi;
  while ((m = alter.exec(src))) {
    const q = readQualified(src, alter.lastIndex);
    if (!q) continue;
    const pk = /^\s*ADD\s+(?:CONSTRAINT\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\S+)\s+)?PRIMARY\s+KEY\s*\(([^)]*)\)/i.exec(src.slice(q.end));
    if (pk) pkExtra.set(q.name.toLowerCase(), [...(pkExtra.get(q.name.toLowerCase()) ?? []), ...listCols(pk[1])]);
  }
  for (const t of tables) {
    const extra = new Set((pkExtra.get(t.name.toLowerCase()) ?? []).map((c) => c.toLowerCase()));
    for (const c of t.columns) if (extra.has(c.name.toLowerCase())) c.pk = true;
  }

  // 別文のコメント(COMMENT ON / 拡張プロパティ)は、CREATE 内のコメントより後に書かれたものとして優先する
  readCommentOn(src, comments);
  readExtendedProps(src, comments);
  const labels = { tables: 0, columns: 0 };
  for (const t of tables) {
    const tl = comments.tables.get(t.name.toLowerCase());
    if (tl) { t.label = tl; labels.tables++; }
    for (const c of t.columns) {
      const cl = comments.columns.get(ckey(t.name, c.name));
      if (cl) { c.label = cl; labels.columns++; }
    }
  }
  return { tables: tables.slice(0, MAX_SCHEMA_TABLES), skipped, labels };
}

// localStorage / JSON から来たスキーマを検証する(不正な名前・重複は取り除く)
export function cleanSchema(raw: unknown): TableDef[] {
  const out: TableDef[] = [];
  const seen = new Set<string>();
  for (const t of Array.isArray(raw) ? raw.slice(0, MAX_SCHEMA_TABLES) : []) {
    const o = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name : '';
    if (!IDENT.test(name) || seen.has(name.toLowerCase())) continue;
    const cs = new Set<string>();
    const columns: Column[] = [];
    for (const c of Array.isArray(o.columns) ? o.columns.slice(0, MAX_SCHEMA_COLUMNS) : []) {
      const co = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
      const cn = typeof co.name === 'string' ? co.name : '';
      if (!IDENT.test(cn) || cs.has(cn.toLowerCase())) continue;
      cs.add(cn.toLowerCase());
      const col: Column = { name: cn, type: cleanType(co.type) };
      if (co.pk === true) col.pk = true;
      const cl = cleanLabel(co.label);
      if (cl) col.label = cl;
      columns.push(col);
    }
    if (!columns.length) continue;
    seen.add(name.toLowerCase());
    const sch = typeof o.schema === 'string' && IDENT.test(o.schema) && o.schema.length <= MAX_SCHEMA_NAME ? o.schema : undefined;
    const tl = cleanLabel(o.label);
    out.push({ name, ...(sch ? { schema: sch } : {}), ...(tl ? { label: tl } : {}), columns });
  }
  return out;
}
