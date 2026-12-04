import type { Note } from './notes';
import type { TableDef } from './schema';

export type JoinType = 'INNER' | 'LEFT' | 'RIGHT';
export type Agg = '' | 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';
export type Sort = '' | 'ASC' | 'DESC';

// compact=true のとき、使っていない列(グリッド・結合・条件に出てこない列)を画面と書き出しで隠す
// w=テーブルの幅(未指定なら既定の190px)。ドラッグで変更できる
export interface Placed { table: string; alias: string; x: number; y: number; w?: number; compact: boolean }
export interface Join { lt: string; lc: string; rt: string; rc: string; type: JoinType }
// Field.table / Join.lt / Join.rt はテーブルの実名ではなくエイリアス名
export interface Field { table: string; as: string; col: string; agg: Agg; sort: Sort; show: boolean; criteria: string }
export interface State {
  tables: Placed[];
  joins: Join[];
  fields: Field[];
  distinct: boolean;
  limit: string;
  // FROM の基点テーブル(エイリアス名)。'' なら自動選択(chooseBase 参照)
  base: string;
  // 仕様書向けの付箋(SQL には影響しない)
  notes: Note[];
  // 実DBにまだ無い下書きテーブルの定義(Placed.table はこの name も指せる)
  drafts: TableDef[];
}

// 出力先のDB(方言)。違いは「識別子の引用符」「テーブル別名の AS」「件数制限の書き方」の3点
export type Dialect = 'postgres' | 'mysql' | 'sqlserver' | 'oracle';
export const DIALECTS: { id: Dialect; label: string }[] = [
  { id: 'postgres', label: 'PostgreSQL / SQLite' },
  { id: 'mysql', label: 'MySQL / MariaDB' },
  { id: 'sqlserver', label: 'SQL Server' },
  { id: 'oracle', label: 'Oracle (12c以降)' },
];
export const isDialect = (v: unknown): v is Dialect => DIALECTS.some((d) => d.id === v);

const id = (s: string, d: Dialect) => {
  if (/^[a-z_][a-z0-9_]*$/i.test(s)) return s;
  if (d === 'mysql') return `\`${s.replace(/`/g, '``')}\``;
  if (d === 'sqlserver') return `[${s.replace(/]/g, ']]')}]`;
  return `"${s.replace(/"/g, '""')}"`;
};
const col = (t: string, c: string, d: Dialect) => (c === '*' ? `${id(t, d)}.*` : `${id(t, d)}.${id(c, d)}`);
export const flip = (t: JoinType): JoinType => (t === 'LEFT' ? 'RIGHT' : t === 'RIGHT' ? 'LEFT' : t);

const expr = (f: Field, d: Dialect) =>
  f.agg ? (f.col === '*' ? `${f.agg}(*)` : `${f.agg}(${col(f.table, f.col, d)})`) : col(f.table, f.col, d);

const alias = (f: Field) => `${f.agg.toLowerCase()}_${f.col === '*' ? 'all' : f.col}`;

// 演算子で始まっていればそのまま、そうでなければ "= 値" とみなす
export const condText = (c: string) => {
  const t = c.trim();
  return /^(=|<|>|!|like\b|not\b|in\b|between\b|is\b)/i.test(t) ? t : `= ${t}`;
};
const cond = (e: string, c: string) => `${e} ${condText(c)}`;

// 外側結合で「マッチしなくても全件残る側」を基点にすると、SQL が自然な LEFT JOIN で読める。
// 明示指定(state.base)があればそれを優先し、なければ次の順で自動選択する:
//   1. 結合に参加していて、かつ外側結合で「残らない側」になっていないテーブル(追加順で最初)
//   2. 結合に参加している最初のテーブル
//   3. 最初に追加したテーブル
export function chooseBase(s: State): string {
  if (!s.tables.length) return '';
  if (s.base && s.tables.some((t) => t.alias === s.base)) return s.base;
  const dropped = new Set<string>();
  for (const j of s.joins) {
    if (j.type === 'LEFT') dropped.add(j.rt);
    else if (j.type === 'RIGHT') dropped.add(j.lt);
  }
  const joined = new Set(s.joins.flatMap((j) => [j.lt, j.rt]));
  const pick = (ok: (a: string) => boolean) => s.tables.find((t) => ok(t.alias))?.alias;
  return pick((a) => joined.has(a) && !dropped.has(a)) ?? pick((a) => joined.has(a)) ?? s.tables[0].alias;
}

// 同じテーブル(エイリアス)の組を結ぶ結合か。複合キー(複数列で結合)はこの組が複数並んだ形になる
export const samePair = (a: Join, b: Join) => (a.lt === b.lt && a.rt === b.rt) || (a.lt === b.rt && a.rt === b.lt);

// joins[idx] の結合種別を type にし、同じ組を結ぶ他の結合も向きを考慮して揃える
// (向きが逆の結合は LEFT/RIGHT を反転して「同じ側を残す」意味に合わせる)
export function setPairType(s: State, idx: number, type: JoinType) {
  const j = s.joins[idx];
  j.type = type;
  for (const o of s.joins) {
    if (o !== j && samePair(o, j)) o.type = o.lt === j.lt ? type : flip(type);
  }
}

// 全体を整える: 同じ組の結合は、先に作られた結合の種別に揃える(読み込み・追加時に使う)
export function syncJoinTypes(s: State) {
  s.joins.forEach((j, i) => {
    const first = s.joins.findIndex((o) => samePair(o, j));
    if (first < i) j.type = s.joins[first].lt === j.lt ? s.joins[first].type : flip(s.joins[first].type);
  });
}

export interface JoinPlan {
  base: string;
  from: string;
  extra: string[];
  // s.joins の添字 → 実際に SQL へ出力される形(例: "RIGHT JOIN orders")。WHERE に回った場合は "WHERE"
  emitted: Map<number, string>;
}

// 基点から結合を順にたどって FROM 句を組み立てる。
// 結合は「作った順」に走査し、片側が配置済みなら反対側を新しく JOIN する。
// 新しく JOIN される側が Join.lt(ドラッグ元)の場合、LEFT/RIGHT は反転して出力される。
// そのテーブル(エイリアス)で「使っている列」: グリッドに載っている列 + 結合に使っている列。'*' はグリッドにあるときだけ
export function usedCols(s: State, alias: string): Set<string> {
  const u = new Set<string>();
  for (const f of s.fields) if (f.table === alias) u.add(f.col);
  for (const j of s.joins) {
    if (j.lt === alias) u.add(j.lc);
    if (j.rt === alias) u.add(j.rc);
  }
  return u;
}

export function planJoins(s: State, d: Dialect = 'postgres'): JoinPlan {
  const base = chooseBase(s);
  if (!base) return { base, from: '', extra: [], emitted: new Map() };
  const byAlias = new Map(s.tables.map((t) => [t.alias, t]));
  const ref = (a: string) => {
    const t = byAlias.get(a)!;
    // Oracle は表の別名に AS を付けるとエラーになる
    return t.alias === t.table ? id(t.table, d) : `${id(t.table, d)}${d === 'oracle' ? ' ' : ' AS '}${id(t.alias, d)}`;
  };
  const names = [base, ...s.tables.map((t) => t.alias).filter((a) => a !== base)];
  const placed = new Set([base]);
  const extra: string[] = [];
  const emitted = new Map<number, string>();
  let from = ref(base);
  let rest = s.joins.map((j, idx) => ({ j, idx }));

  const walk = () => {
    let progress = true;
    while (rest.length && progress) {
      progress = false;
      for (let i = 0; i < rest.length; i++) {
        const { j, idx } = rest[i];
        const lp = placed.has(j.lt);
        const rp = placed.has(j.rt);
        const on = `${col(j.lt, j.lc, d)} = ${col(j.rt, j.rc, d)}`;
        if (lp && rp) {
          extra.push(on);
          emitted.set(idx, 'WHERE');
        } else if (lp || rp) {
          const next = lp ? j.rt : j.lt;
          const kind = lp ? j.type : flip(j.type);
          // 同じテーブル対を結ぶ他の結合(複合キー)は、WHERE ではなく同じ ON に AND でまとめる。
          // WHERE に回すと外側結合が内部結合と同じ結果になってしまうため。
          const mates = rest.filter((r) => r.idx !== idx && samePair(r.j, j));
          const ons = [on, ...mates.map((m) => `${col(m.j.lt, m.j.lc, d)} = ${col(m.j.rt, m.j.rc, d)}`)];
          if (mates.length) {
            rest = rest.filter((r) => r.idx === idx || !mates.includes(r));
            i = rest.findIndex((r) => r.idx === idx);
          }
          from += `\n${kind} JOIN ${ref(next)} ON ${ons.join('\n  AND ')}`;
          emitted.set(idx, `${kind} JOIN ${next}`);
          for (const m of mates) emitted.set(m.idx, `${kind} JOIN ${next}`);
          placed.add(next);
        } else continue;
        rest.splice(i--, 1);
        progress = true;
      }
    }
  };

  walk();
  for (const n of names) {
    if (!placed.has(n)) {
      from += `\nCROSS JOIN ${ref(n)}`;
      placed.add(n);
    }
  }
  walk();
  for (const { j, idx } of rest) {
    extra.push(`${col(j.lt, j.lc, d)} = ${col(j.rt, j.rc, d)}`);
    emitted.set(idx, 'WHERE');
  }
  return { base, from, extra, emitted };
}

export function buildSql(s: State, d: Dialect = 'postgres'): string {
  if (!s.tables.length) return '-- テーブルを追加してください';
  const { from, extra } = planJoins(s, d);

  const shown = s.fields.filter((f) => f.show);
  const hasAgg = s.fields.some((f) => f.agg);
  const selectList = shown.length
    ? shown.map((f) => (f.as ? `${expr(f, d)} AS ${id(f.as, d)}` : f.agg ? `${expr(f, d)} AS ${alias(f)}` : expr(f, d))).join(',\n  ')
    : '*';

  const where = [...extra];
  const having: string[] = [];
  for (const f of s.fields) {
    const c = f.criteria.trim();
    if (c) (f.agg ? having : where).push(cond(expr(f, d), c));
  }
  const groupBy = hasAgg ? shown.filter((f) => !f.agg).map((f) => expr(f, d)) : [];
  const orderBy = s.fields.filter((f) => f.sort).map((f) => `${expr(f, d)} ${f.sort}`);

  const n = parseInt(s.limit, 10);
  // 件数制限: SQL Server は SELECT TOP n、Oracle は FETCH FIRST、それ以外は LIMIT
  const top = n > 0 && d === 'sqlserver' ? ` TOP ${n}` : '';
  const lines = [`SELECT${s.distinct ? ' DISTINCT' : ''}${top}\n  ${selectList}`, `FROM ${from}`];
  if (where.length) lines.push(`WHERE ${where.join('\n  AND ')}`);
  if (groupBy.length) lines.push(`GROUP BY ${groupBy.join(', ')}`);
  if (having.length) lines.push(`HAVING ${having.join('\n  AND ')}`);
  if (orderBy.length) lines.push(`ORDER BY ${orderBy.join(', ')}`);
  if (n > 0 && d === 'oracle') lines.push(`FETCH FIRST ${n} ROWS ONLY`);
  else if (n > 0 && d !== 'sqlserver') lines.push(`LIMIT ${n}`);
  return lines.join('\n') + ';';
}
