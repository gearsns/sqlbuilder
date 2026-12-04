// 下書きテーブル(仮想テーブル): 実DBにまだ無いテーブルをキャンバスに置くための定義。
// 列名・型が未確定でも置ける。JSON 保存と図の書き出しにも載る。
import { schema, type Column, type TableDef } from './schema';
import { cleanLabel } from './labels';

export const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_DRAFTS = 50;
export const MAX_COLUMNS = 100;
export const MAX_TYPE = 40;
export const TYPE_SUGGEST = ['INTEGER', 'TEXT', 'REAL', 'DATE', 'TIMESTAMP', 'BOOLEAN', 'VARCHAR(255)', 'NUMERIC(10,2)'];

// 型は自由入力。HTML や SQL に混ざっても無害なよう、使える文字を絞る
export const cleanType = (v: unknown): string =>
  (typeof v === 'string' ? v : '').replace(/[^A-Za-z0-9_(), ]/g, '').trim().slice(0, MAX_TYPE);

// 画面・図・仕様書で共通の型表示。空なら「型未定」
export const typeLabel = (c: Column): string => c.type || '型未定';

export const isSchemaName = (name: string) => schema.some((t) => t.name.toLowerCase() === name.toLowerCase());

// 保存済みの値を検証して下書きにする。不正な名前・重複は null / 除外
export function cleanDraft(raw: unknown, taken: Set<string>): TableDef | null {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const name = typeof r.name === 'string' ? r.name : '';
  if (!IDENT.test(name) || taken.has(name.toLowerCase())) return null;
  const seen = new Set<string>();
  const columns: Column[] = [];
  for (const c of Array.isArray(r.columns) ? r.columns.slice(0, MAX_COLUMNS) : []) {
    if (!c || typeof c !== 'object') continue;
    const o = c as Record<string, unknown>;
    const cn = typeof o.name === 'string' ? o.name : '';
    if (!IDENT.test(cn) || seen.has(cn.toLowerCase())) continue;
    seen.add(cn.toLowerCase());
    const col: Column = { name: cn, type: cleanType(o.type) };
    if (o.pk === true) col.pk = true;
    const cl = cleanLabel(o.label);
    if (cl) col.label = cl;
    columns.push(col);
  }
  taken.add(name.toLowerCase());
  const label = cleanLabel(r.label);
  return { name, columns, draft: true, ...(label ? { label } : {}) };
}

// 編集ダイアログの入力チェック。問題があれば日本語のメッセージを返す
export function validateDraft(def: TableDef, others: TableDef[]): string {
  if (!IDENT.test(def.name)) return 'テーブル名は英数字とアンダースコアで、先頭は英字か _ にしてください。';
  if (isSchemaName(def.name)) return `「${def.name}」は実在のテーブル名と重なっています。`;
  if (others.some((t) => t.name.toLowerCase() === def.name.toLowerCase())) return `「${def.name}」は別の下書きテーブルで使われています。`;
  const seen = new Set<string>();
  for (const c of def.columns) {
    if (!IDENT.test(c.name)) return `列名「${c.name || '(空)'}」は英数字とアンダースコアで、先頭は英字か _ にしてください。`;
    if (seen.has(c.name.toLowerCase())) return `列名「${c.name}」が重複しています。`;
    seen.add(c.name.toLowerCase());
  }
  return '';
}
