// 論理名(日本語名)まわりの共通処理。画面(DOM)には触れない。
//  - 論理名は TableDef.label / Column.label に持つ。SQL には使わず、図・一覧・仕様書の表示だけに使う
//  - 表示名の切り替え(NameMode)は、テーブルカードと図の書き出しに効く(SQL は常に物理名)
//  - 論理名だけを入れ替える専用 JSON(sql-builder-labels)の読み書き
import type { Column, TableDef } from './schema';

export const MAX_LABEL = 60;

export type NameMode = 'physical' | 'logical';
export const NAME_MODES: NameMode[] = ['physical', 'logical'];

// 論理名は自由入力(日本語など)。改行・制御文字は空白にして、前後の空白を除き、長さを抑える。
// HTML / SVG / CSV に出すときは、それぞれの側でエスケープする
export const cleanLabel = (v: unknown): string =>
  (typeof v === 'string' ? v : '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL);

type Named = { name: string; label?: string };

// 表示名。論理名モードでも、論理名が未設定なら物理名で補う
export const shownName = (x: Named, mode: NameMode): string => (mode === 'logical' && x.label ? x.label : x.name);
// 主表示の「もう一方」(併記用)。主表示と同じ・空のときは ''
export const otherName = (x: Named, mode: NameMode): string => {
  if (!x.label) return '';
  return mode === 'logical' ? x.name : x.label;
};

export const columnOf = (t: TableDef, name: string): Column | undefined => t.columns.find((c) => c.name === name);

/* ---------- 件数 ---------- */
export function countLabels(defs: TableDef[]): { tables: number; columns: number } {
  let tables = 0;
  let columns = 0;
  for (const t of defs) {
    if (t.label) tables++;
    for (const c of t.columns) if (c.label) columns++;
  }
  return { tables, columns };
}

/* ---------- DDL を読み込み直したとき、無い論理名だけ前のスキーマから引き継ぐ ---------- */
export function inheritLabels(prev: TableDef[], next: TableDef[]): void {
  const pm = new Map(prev.map((t) => [t.name.toLowerCase(), t]));
  for (const t of next) {
    const p = pm.get(t.name.toLowerCase());
    if (!p) continue;
    if (!t.label && p.label) t.label = p.label;
    const cm = new Map(p.columns.map((c) => [c.name.toLowerCase(), c]));
    for (const c of t.columns) {
      if (c.label) continue;
      const pl = cm.get(c.name.toLowerCase())?.label;
      if (pl) c.label = pl;
    }
  }
}

/* ============================================================
 * 論理名 JSON(専用形式)
 *   {
 *     "format": "sql-builder-labels", "version": 1,
 *     "tables": {
 *       "customers": { "label": "顧客", "columns": { "id": "顧客ID", "name": "顧客名" } }
 *     }
 *   }
 * 書き出しは全テーブル・全列を出し、未設定は "" にする(埋めて読み込み直せる)。
 * 読み込みでは "" は「何もしない」(既存の論理名を消さない)。
 * ============================================================ */
export const LABELS_FORMAT = 'sql-builder-labels';
export const LABELS_VERSION = 1;

export function labelsToJson(defs: TableDef[]) {
  return {
    format: LABELS_FORMAT,
    version: LABELS_VERSION,
    tables: Object.fromEntries(
      defs.map((t) => [
        t.name,
        { label: t.label ?? '', columns: Object.fromEntries(t.columns.map((c) => [c.name, c.label ?? ''])) },
      ]),
    ),
  };
}

export interface LabelImport { tables: number; columns: number; unknownTables: string[]; unknownColumns: string[] }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// オブジェクト { 名前: 値 } と、配列 [{ name, ... }] のどちらでも [名前, 値] の並びにする
function entriesOf(v: unknown): [string, unknown][] {
  if (Array.isArray(v)) {
    return v.flatMap((x): [string, unknown][] => (isObj(x) && typeof x.name === 'string' ? [[x.name, x]] : []));
  }
  return isObj(v) ? Object.entries(v) : [];
}
// "顧客" / { label: "顧客" } のどちらでも論理名として読む
const labelIn = (v: unknown): string => (typeof v === 'string' ? cleanLabel(v) : isObj(v) ? cleanLabel(v.label) : '');

// defs の論理名を書き換える(スキーマに無いテーブル・列は読み飛ばして名前を返す)。形式が違えば null
export function applyLabelsJson(defs: TableDef[], raw: unknown): LabelImport | null {
  if (!isObj(raw) || raw.format !== LABELS_FORMAT || !('tables' in raw)) return null;
  const byName = new Map(defs.map((t) => [t.name.toLowerCase(), t]));
  const out: LabelImport = { tables: 0, columns: 0, unknownTables: [], unknownColumns: [] };
  for (const [tn, tv] of entriesOf(raw.tables)) {
    const t = byName.get(tn.toLowerCase());
    if (!t) { out.unknownTables.push(tn); continue; }
    const tl = labelIn(tv);
    if (tl) { t.label = tl; out.tables++; }
    const cols = new Map(t.columns.map((c) => [c.name.toLowerCase(), c]));
    for (const [cn, cv] of entriesOf(isObj(tv) ? tv.columns : undefined)) {
      const c = cols.get(cn.toLowerCase());
      if (!c) { out.unknownColumns.push(`${tn}.${cn}`); continue; }
      const cl = labelIn(cv);
      if (cl) { c.label = cl; out.columns++; }
    }
  }
  return out;
}
