// テーブル一覧(スキーマ)の読み込み元の判定と、スキーマ JSON の書き出し。画面(DOM)には触れない。
//  - .sql / 貼り付けた CREATE TABLE 文 … DDL として読む(ddl.ts)
//  - .json / 貼り付けた JSON         … スキーマ JSON として読む(sql-builder-schema)
//  - 論理名だけの JSON(sql-builder-labels。以前の書き出し)も読める。この場合は入れ替えではなく、いまの一覧への論理名の取り込み
import { cleanSchema, parseDdl, type DdlResult } from './ddl';
import { LABELS_FORMAT, countLabels } from './labels';
import type { TableDef } from './schema';

export const SCHEMA_FORMAT = 'sql-builder-schema';
export const SCHEMA_VERSION = 1;

// 全テーブル・全列を、型・主キー・論理名つきで書き出す。label は未設定でも "" で出す(埋めて読み込み直せる)
export function schemaToJson(defs: TableDef[]) {
  return {
    format: SCHEMA_FORMAT,
    version: SCHEMA_VERSION,
    tables: defs.map((t) => ({
      name: t.name,
      ...(t.schema ? { schema: t.schema } : {}),
      label: t.label ?? '',
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, ...(c.pk ? { pk: true } : {}), label: c.label ?? '' })),
    })),
  };
}

export type SourceKind = 'auto' | 'sql' | 'json';
export interface Source {
  mode: 'ddl' | 'json' | 'labels';
  result: DdlResult;
  labelsRaw?: unknown; // mode === 'labels' のとき、取り込む JSON の中身
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const empty = (skipped: string[] = []): DdlResult => ({ tables: [], skipped, labels: { tables: 0, columns: 0 } });
const colCount = (o: unknown): number => (isObj(o) && Array.isArray(o.columns) ? o.columns.length : 0);

// kind: ファイルの拡張子から分かるときはそれ(.json → 'json' / .sql など → 'sql')、貼り付けなど不明なら 'auto'(先頭が { か [ なら JSON)
export function readSource(text: string, kind: SourceKind): Source {
  const t = text.trim();
  const asJson = kind === 'json' || (kind === 'auto' && /^[[{]/.test(t));
  if (!asJson) return { mode: 'ddl', result: parseDdl(text) };

  let raw: unknown;
  try {
    raw = JSON.parse(t);
  } catch {
    return { mode: 'json', result: empty(['JSON として読み込めません(カンマ・括弧・引用符の閉じ忘れなど)']) };
  }
  if (isObj(raw) && raw.format === LABELS_FORMAT) return { mode: 'labels', result: empty(), labelsRaw: raw };

  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.tables) ? raw.tables : null;
  if (!list) return { mode: 'json', result: empty(['テーブルの一覧(tables)が見つかりません']) };

  const tables = cleanSchema(list);
  const skipped: string[] = [];
  const dropped = list.length - tables.length;
  if (dropped > 0) skipped.push(`${dropped} テーブルを読み飛ばしました(名前が不正・重複・列が無いなど)`);
  // 読み込めたテーブルの中で、列が読み飛ばされた数(名前が不正・重複など)
  const kept = new Set(tables.map((x) => x.name.toLowerCase()));
  const seen = new Set<string>();
  let rawCols = 0;
  for (const o of list) {
    const n = isObj(o) && typeof o.name === 'string' ? o.name.toLowerCase() : '';
    if (!kept.has(n) || seen.has(n)) continue;
    seen.add(n);
    rawCols += colCount(o);
  }
  const cols = tables.reduce((n, x) => n + x.columns.length, 0);
  if (rawCols > cols) skipped.push(`${rawCols - cols} 列を読み飛ばしました(名前が不正・重複など)`);
  return { mode: 'json', result: { tables, skipped, labels: countLabels(tables) } };
}
