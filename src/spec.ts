import type { TableDef } from './schema';
import { typeLabel } from './drafts';
import { AGG_JA } from './badges';
import { buildSql, condText, planJoins, type Dialect, type Field, type State } from './sql';

/* ============================================================
 * 仕様書の書き出し(表示列・検索条件など)
 *   1. buildSpec: State → 表の形のデータ(DOM は読まない)
 *   2. specToMarkdown / specToCsv: 同じデータから各形式の文字列を生成
 * 「*」の扱い:
 *   - 集計なしの「*」      … そのテーブルの全列に展開して1列ずつ載せる(備考に「* から展開」)
 *   - COUNT(*)            … 1行で載せる(列名は *)
 *   - 表示列が1つも無い    … SELECT * になるので、使用テーブルの全列に展開する
 *   - 「*」への条件・並べ替え・別名 … SQL としては成立しないので、警告に出す
 * 論理名: テーブル・列は「論理名」と「物理名」を別の列で載せる(未設定は空欄)。
 *   条件・並び順の対象と結合は、物理名の表記のほかに「論理名で書いた表記」も載せる。
 * ============================================================ */

export interface SpecTable { no: number; table: string; tableLabel: string; alias: string }
export interface SpecColumn { no: number; table: string; tableLabel: string; alias: string; column: string; columnLabel: string; type: string; out: string; agg: string; notes: string[] }
export interface SpecJoin { no: number; kind: string; left: string; leftLabel: string; right: string; rightLabel: string; on: string }
export interface SpecCond { no: number; kind: 'WHERE' | 'HAVING'; target: string; targetLabel: string; op: string; value: string; notes: string[] }
export interface SpecSort { no: number; target: string; targetLabel: string; dir: string; notes: string[] }
export interface Spec {
  overview: [string, string][];
  tables: SpecTable[];
  columns: SpecColumn[];
  joins: SpecJoin[];
  conds: SpecCond[];
  sorts: SpecSort[];
  memos: string[];
  warnings: string[];
  sql: string;
}

// 「=」だけのセルは Excel が数式と誤認するので、表示は「等しい (=)」にする(Markdown と CSV で揃える)
const opLabel = (op: string) => (op === '=' ? '等しい (=)' : op);

// 演算子で始まる条件を「演算子」と「値」に分ける(condText と同じ判定。= 省略時は = を補う)
function splitCond(c: string): { op: string; value: string } {
  const t = condText(c);
  const sym = /^(<=|>=|<>|!=|=|<|>)\s*([\s\S]*)$/.exec(t);
  if (sym) return { op: sym[1], value: sym[2] };
  const word = /^((?:not\s+)?(?:like|in|between)|is(?:\s+not)?|not|!)\s*([\s\S]*)$/i.exec(t);
  if (word) return { op: word[1].replace(/\s+/g, ' ').toUpperCase(), value: word[2] };
  return { op: '', value: t };
}

export function buildSpec(s: State, defs: TableDef[], now = new Date(), dialect: Dialect = 'postgres'): Spec {
  const warnings: string[] = [];
  const plan = planJoins(s, dialect);
  const byAlias = new Map(s.tables.map((t) => [t.alias, t]));
  const defOf = (alias: string) => {
    const p = byAlias.get(alias);
    return p ? defs.find((d) => d.name === p.table) : undefined;
  };
  const physical = (alias: string) => byAlias.get(alias)?.table ?? alias;
  // 画面の表示に合わせ、別名が実名と違うときだけ「実名 (別名)」と書く
  const label = (alias: string) => (physical(alias) === alias ? alias : `${physical(alias)} (${alias})`);
  const hasAgg = s.fields.some((f) => f.agg);
  // 論理名(未設定は '')。別名(alias)から、その元のテーブル定義をたどる
  const tl = (alias: string) => defOf(alias)?.label ?? '';
  const cl = (alias: string, col: string) => (col === '*' ? '' : defOf(alias)?.columns.find((c) => c.name === col)?.label ?? '');
  // 論理名で書いた「テーブル.列」。論理名が無い側は物理名で補う
  const lname = (alias: string, col: string) => `${tl(alias) || physical(alias)}.${col === '*' ? '*' : cl(alias, col) || col}`;
  const lagg = (agg: string, inner: string) => (agg ? `${agg}(${inner})` : inner);

  /* ---- 使用テーブル ---- */
  const tables: SpecTable[] = s.tables.map((t, i) => ({
    no: i + 1, table: t.table, tableLabel: tl(t.alias), alias: t.alias === t.table ? '' : t.alias,
  }));

  /* ---- 表示列 ---- */
  const columns: SpecColumn[] = [];
  const push = (c: Omit<SpecColumn, 'no'>) => columns.push({ no: columns.length + 1, ...c });
  const sortNo = new Map<Field, number>();
  s.fields.filter((f) => f.sort).forEach((f, i) => sortNo.set(f, i + 1));
  const sortNote = (f: Field) => (f.sort ? [`並べ替え ${sortNo.get(f)}番目 ${f.sort === 'ASC' ? '昇順' : '降順'}`] : []);

  const shown = s.fields.filter((f) => f.show);
  if (!shown.length) {
    // 表示列なし → SELECT *。基点を先頭に、残りは配置順(結合の並びは SQL 側で決まるため目安)
    const order = [plan.base, ...s.tables.map((t) => t.alias).filter((a) => a !== plan.base)].filter(Boolean);
    for (const a of order) {
      for (const c of defOf(a)?.columns ?? []) {
        push({ table: physical(a), tableLabel: tl(a), alias: a === physical(a) ? '' : a, column: c.name, columnLabel: c.label ?? '', type: typeLabel(c), out: c.name, agg: '', notes: ['表示列の指定なし(SELECT *)', ...(c.pk ? ['主キー'] : [])] });
      }
    }
    if (columns.length) warnings.push('表示する列が選ばれていないため SELECT * になります。上の表は使用テーブルの全列を展開したもので、並びは目安です。');
  }
  for (const f of shown) {
    const a = f.table;
    const tbl = physical(a);
    const al = a === tbl ? '' : a;
    const grp = hasAgg && !f.agg ? ['GROUP BY 対象'] : [];
    if (f.col === '*') {
      if (f.agg) {
        // COUNT(*) など。* に使えるのは COUNT だけ
        if (f.agg !== 'COUNT') warnings.push(`${f.agg}(*) は SQL として成立しません(${label(a)})。* に使える集計は COUNT だけです。`);
        push({ table: tbl, tableLabel: tl(a), alias: al, column: '*', columnLabel: '', type: '', out: f.as || `${f.agg.toLowerCase()}_all`, agg: `${AGG_JA[f.agg]} ${f.agg}(*)`, notes: ['テーブルの全行を数える', ...sortNote(f)] });
      } else {
        const cols = defOf(a)?.columns ?? [];
        if (f.as) warnings.push(`${label(a)}.* に別名「${f.as}」が付いています。* は全列に展開されるため、別名は使えません。`);
        if (f.sort) warnings.push(`${label(a)}.* は並べ替えに使えません。並べ替えたい列を個別に追加してください。`);
        for (const c of cols) {
          push({ table: tbl, tableLabel: tl(a), alias: al, column: c.name, columnLabel: c.label ?? '', type: typeLabel(c), out: c.name, agg: '', notes: [`${label(a)}.* から展開`, ...(c.pk ? ['主キー'] : []), ...grp] });
        }
        if (!cols.length) push({ table: tbl, tableLabel: tl(a), alias: al, column: '*', columnLabel: '', type: '', out: '*', agg: '', notes: ['全列(列定義なし)', ...grp] });
      }
      continue;
    }
    const cd = defOf(a)?.columns.find((c) => c.name === f.col);
    push({
      table: tbl, tableLabel: tl(a), alias: al, column: f.col, columnLabel: cd?.label ?? '', type: cd ? typeLabel(cd) : '',
      out: f.as || (f.agg ? `${f.agg.toLowerCase()}_${f.col}` : f.col),
      agg: f.agg ? `${AGG_JA[f.agg]} ${f.agg}(${f.col})` : '',
      notes: [...(cd?.pk ? ['主キー'] : []), ...grp, ...sortNote(f)],
    });
  }
  // 出力名の重複(* の展開で別テーブルの同名列が並ぶ場合など)
  const seen = new Map<string, number>();
  for (const c of columns) seen.set(c.out.toLowerCase(), (seen.get(c.out.toLowerCase()) ?? 0) + 1);
  const dups = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  for (const c of columns) if (dups.includes(c.out.toLowerCase())) c.notes.push('出力名が重複');
  if (dups.length) warnings.push(`出力名が重複している列があります: ${dups.join(', ')}(別名を付けると区別できます)`);

  /* ---- 結合 ---- */
  const joins: SpecJoin[] = s.joins.map((j, i) => {
    const em = plan.emitted.get(i) ?? '';
    return {
      no: i + 1,
      kind: em === 'WHERE' ? 'WHERE(両側とも結合済み)' : em.replace(/ \S+$/, '') || j.type,
      left: `${label(j.lt)}.${j.lc}`, leftLabel: lname(j.lt, j.lc), right: `${label(j.rt)}.${j.rc}`, rightLabel: lname(j.rt, j.rc), on: `${j.lt}.${j.lc} = ${j.rt}.${j.rc}`,
    };
  });

  /* ---- 検索条件 ---- */
  const conds: SpecCond[] = [];
  for (const f of s.fields) {
    const c = f.criteria.trim();
    if (!c) continue;
    const { op, value } = splitCond(c);
    const notes: string[] = [];
    if (!f.show) notes.push('非表示の列');
    let target: string;
    let targetLabel: string;
    if (f.col === '*') {
      if (f.agg) {
        target = `${f.agg}(*)`;
        targetLabel = target;
        if (f.agg !== 'COUNT') warnings.push(`${f.agg}(*) は SQL として成立しません(${label(f.table)})。`);
      } else {
        target = `${label(f.table)}.*`;
        targetLabel = lname(f.table, '*');
        notes.push('* には条件を指定できません');
        warnings.push(`${label(f.table)}.* に抽出条件「${c}」があります。* には条件を指定できないため、条件を付けたい列を個別に追加してください。`);
      }
    } else {
      target = f.agg ? `${f.agg}(${f.table}.${f.col})` : `${f.table}.${f.col}`;
      targetLabel = lagg(f.agg, lname(f.table, f.col));
    }
    if (f.agg) notes.push('集計後の絞り込み');
    conds.push({ no: conds.length + 1, kind: f.agg ? 'HAVING' : 'WHERE', target, targetLabel, op, value, notes });
  }

  /* ---- 並べ替え ---- */
  const sorts: SpecSort[] = s.fields.filter((f) => f.sort).map((f, i) => ({
    no: i + 1,
    target: f.col === '*' ? (f.agg ? `${f.agg}(*)` : `${label(f.table)}.*`) : f.agg ? `${f.agg}(${f.table}.${f.col})` : `${f.table}.${f.col}`,
    targetLabel: f.col === '*' ? (f.agg ? `${f.agg}(*)` : lname(f.table, '*')) : lagg(f.agg, lname(f.table, f.col)),
    dir: f.sort === 'ASC' ? '昇順 (ASC)' : '降順 (DESC)',
    notes: f.show ? [] : ['非表示の列'],
  }));

  /* ---- 概要 ---- */
  const lim = parseInt(s.limit, 10);
  const overview: [string, string][] = [
    ['作成日時', `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`],
    ['基点テーブル(FROM)', plan.base ? `${label(plan.base)}${tl(plan.base) ? ` / ${tl(plan.base)}` : ''}` : '(なし)'],
    ['重複行', s.distinct ? '除く (DISTINCT)' : '除かない'],
    ['件数制限', lim > 0 ? `${lim} 件` : 'なし'],
    ['集計', hasAgg ? 'あり(集計しない表示列は GROUP BY に入ります)' : 'なし'],
  ];

  const memos = s.notes.map((n) => n.text.trim()).filter(Boolean);
  return { overview, tables, columns, joins, conds, sorts, memos, warnings, sql: buildSql(s, dialect) };
}

/* ---------- 表の見出しと行(Markdown と CSV で共通) ---------- */
// 論理名を先に、物理名をその次に並べる(日本語の設計書の一般的な並び)
const TABLE_HEAD = ['No', 'テーブル名(論理)', 'テーブル名(物理)', '別名'];
const COL_HEAD = ['No', 'テーブル名(論理)', 'テーブル名(物理)', '別名', '列名(論理)', '列名(物理)', '型', '出力名', '集計', '備考'];
const JOIN_HEAD = ['No', '結合種別', '左(論理名)', '右(論理名)', '左', '右', 'ON'];
const COND_HEAD = ['No', '区分', '対象(論理名)', '対象', '演算子', '値', '備考'];
const SORT_HEAD = ['No', '対象(論理名)', '対象', '方向', '備考'];
const colRow = (c: SpecColumn) => [c.no, c.tableLabel, c.table, c.alias, c.columnLabel, c.column, c.type, c.out, c.agg, c.notes.join(' / ')];
const joinRow = (j: SpecJoin) => [j.no, j.kind, j.leftLabel, j.rightLabel, j.left, j.right, j.on];
const condRow = (c: SpecCond) => [c.no, c.kind, c.targetLabel, c.target, opLabel(c.op), c.value, c.notes.join(' / ')];
const sortRow = (r: SpecSort) => [r.no, r.targetLabel, r.target, r.dir, r.notes.join(' / ')];

/* ---------- Markdown ---------- */
// 表のセルに入れても崩れないよう、| と改行をエスケープする
const mdCell = (v: string | number) => String(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

function mdTable(head: string[], rows: (string | number)[][]): string {
  if (!rows.length) return '(なし)\n';
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(mdCell).join(' | ')} |`)].join('\n') + '\n';
}

export function specToMarkdown(sp: Spec, title = 'クエリ仕様書'): string {
  const out: string[] = [`# ${title}`, ''];
  out.push(mdTable(['項目', '内容'], sp.overview), '');
  out.push('## 使用テーブル', '', mdTable(TABLE_HEAD, sp.tables.map((t) => [t.no, t.tableLabel, t.table, t.alias])), '');
  out.push('## 表示列', '', mdTable(COL_HEAD, sp.columns.map(colRow)), '');
  out.push('## 結合条件', '', mdTable(JOIN_HEAD, sp.joins.map(joinRow)), '');
  out.push('## 検索条件', '', mdTable(COND_HEAD, sp.conds.map(condRow)), '');
  out.push('## 並び順', '', mdTable(SORT_HEAD, sp.sorts.map(sortRow)), '');
  if (sp.memos.length) out.push('## 補足(付箋)', '', ...sp.memos.map((m) => `- ${m.replace(/\r?\n/g, ' ')}`), '');
  if (sp.warnings.length) out.push('## 注意', '', ...sp.warnings.map((w) => `- ${w}`), '');
  out.push('## 参考SQL', '', '```sql', sp.sql, '```', '');
  return out.join('\n');
}

/* ---------- CSV(Excel で開く用。先頭に BOM を付ける) ---------- */
// =, +, -, @ などで始まるセルは Excel が数式として実行してしまうため、先頭に ' を付けて文字列にする
const csvCell = (v: string | number) => {
  let t = String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const csvRow = (r: (string | number)[]) => r.map(csvCell).join(',');

export function specToCsv(sp: Spec, title = 'クエリ仕様書'): string {
  const lines: string[] = [csvRow([title]), ''];
  const sec = (name: string, head: string[], rows: (string | number)[][]) => {
    lines.push(csvRow([`■ ${name}`]), csvRow(head));
    if (rows.length) lines.push(...rows.map(csvRow));
    else lines.push(csvRow(['(なし)']));
    lines.push('');
  };
  sec('概要', ['項目', '内容'], sp.overview);
  sec('使用テーブル', TABLE_HEAD, sp.tables.map((t) => [t.no, t.tableLabel, t.table, t.alias]));
  sec('表示列', COL_HEAD, sp.columns.map(colRow));
  sec('結合条件', JOIN_HEAD, sp.joins.map(joinRow));
  sec('検索条件', COND_HEAD, sp.conds.map(condRow));
  sec('並び順', SORT_HEAD, sp.sorts.map(sortRow));
  if (sp.memos.length) sec('補足(付箋)', ['内容'], sp.memos.map((m) => [m]));
  if (sp.warnings.length) sec('注意', ['内容'], sp.warnings.map((w) => [w]));
  sec('参考SQL', ['SQL'], [[sp.sql]]);
  return '\uFEFF' + lines.join('\r\n');
}

/* ---------- 画面表示(SQL パネルのタブ) ---------- */
export type SpecTab = 'columns' | 'conds' | 'joins' | 'sorts';
export const SPEC_TABS: { id: SpecTab; label: string }[] = [
  { id: 'columns', label: '表示列' },
  { id: 'conds', label: '検索条件' },
  { id: 'joins', label: '結合' },
  { id: 'sorts', label: '並び順' },
];

const hEsc = (v: string | number) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function htmlTable(head: string[], rows: (string | number)[][]): string {
  if (!rows.length) return '<p class="spec-none">(なし)</p>';
  const th = head.map((h) => `<th>${hEsc(h)}</th>`).join('');
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${hEsc(c)}</td>`).join('')}</tr>`).join('');
  return `<table class="spec-tbl"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`;
}

export function specCount(sp: Spec, tab: SpecTab): number {
  return { columns: sp.columns, conds: sp.conds, joins: sp.joins, sorts: sp.sorts }[tab].length;
}

export function specTabHtml(sp: Spec, tab: SpecTab): string {
  const warn = sp.warnings.length ? `<ul class="spec-warn">${sp.warnings.map((w) => `<li>${hEsc(w)}</li>`).join('')}</ul>` : '';
  switch (tab) {
    case 'columns': return warn + htmlTable(COL_HEAD, sp.columns.map(colRow));
    case 'conds': return warn + htmlTable(COND_HEAD, sp.conds.map(condRow));
    case 'joins': return htmlTable(JOIN_HEAD, sp.joins.map(joinRow));
    case 'sorts': return htmlTable(SORT_HEAD, sp.sorts.map(sortRow));
  }
}

/* ---------- タブ単位のコピー(表示列・検索条件・結合・並び順) ---------- */
function tabTable(sp: Spec, tab: SpecTab): { head: string[]; rows: (string | number)[][] } {
  switch (tab) {
    case 'columns': return { head: COL_HEAD, rows: sp.columns.map(colRow) };
    case 'conds': return { head: COND_HEAD, rows: sp.conds.map(condRow) };
    case 'joins': return { head: JOIN_HEAD, rows: sp.joins.map(joinRow) };
    case 'sorts': return { head: SORT_HEAD, rows: sp.sorts.map(sortRow) };
  }
}

// Excel・スプレッドシートにそのまま貼れるタブ区切り(見出し行つき)。セル内のタブ・改行は空白に直す
const tsvCell = (v: string | number) => String(v).replace(/[\t\r\n]+/g, ' ');

export function specTabToTsv(sp: Spec, tab: SpecTab): string {
  const { head, rows } = tabTable(sp, tab);
  if (!rows.length) return '';
  return [head, ...rows].map((r) => r.map(tsvCell).join('\t')).join('\n');
}

export function specTabToMarkdown(sp: Spec, tab: SpecTab): string {
  const { head, rows } = tabTable(sp, tab);
  return rows.length ? mdTable(head, rows).trimEnd() : '';
}
