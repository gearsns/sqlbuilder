// サイドバーのテーブル一覧を「スキーマ > 接頭辞グループ > テーブル」のツリーにする。画面(DOM)には触れない純粋な処理。
//  - 接頭辞: テーブル名の先頭から最初の "_" まで(mst_users → "mst_")。同じ接頭辞が MIN_GROUP 個以上あるときだけフォルダにする
//  - スキーマ: DDL に schema.table の形で書かれていれば、その分もう一段深くする
//  - どちらも無ければ、従来どおりの平らな一覧のまま(並びは DDL の順)
import type { TableDef } from './schema';

export const MIN_GROUP = 3;
// すべてのテーブルが同じスキーマ(例: 全部 public)のときは、フォルダが1つ増えるだけで意味が無いので出さない
export const HIDE_SINGLE_SCHEMA = true;
export const NO_SCHEMA_LABEL = '(スキーマなし)';

export interface FolderNode { kind: 'folder'; key: string; label: string; children: TreeNode[] }
export interface TableNode { kind: 'table'; table: TableDef }
export type TreeNode = FolderNode | TableNode;

const byLabel = (a: FolderNode, b: FolderNode) => a.label.localeCompare(b.label, 'ja', { sensitivity: 'base' });

// "mst_users" → "mst"。"_" が無い / 先頭が "_" なら ''
const prefixOf = (name: string): string => {
  const i = name.indexOf('_');
  return i > 0 ? name.slice(0, i) : '';
};

// 1つのスキーマ内のテーブルを、接頭辞ごとのフォルダ + 残りのテーブルに分ける。
// フォルダにするかどうかは「絞り込む前の全テーブル」で決める(入力の途中でグループの形が変わらないように)
function groupByPrefix(all: TableDef[], keep: (t: TableDef) => boolean, scope: string): TreeNode[] {
  const count = new Map<string, number>();
  const label = new Map<string, string>();
  for (const t of all) {
    const p = prefixOf(t.name);
    if (!p) continue;
    const k = p.toLowerCase();
    count.set(k, (count.get(k) ?? 0) + 1);
    if (!label.has(k)) label.set(k, p);
  }
  const folders = new Map<string, FolderNode>();
  const loose: TreeNode[] = [];
  for (const t of all) {
    if (!keep(t)) continue;
    const p = prefixOf(t.name).toLowerCase();
    if (p && (count.get(p) ?? 0) >= MIN_GROUP) {
      let f = folders.get(p);
      if (!f) folders.set(p, (f = { kind: 'folder', key: `p:${scope}:${p}`, label: `${label.get(p)}_`, children: [] }));
      f.children.push({ kind: 'table', table: t });
    } else loose.push({ kind: 'table', table: t });
  }
  return [...[...folders.values()].sort(byLabel), ...loose];
}

// all: 全テーブル(DDL の順)。keep: 絞り込みで残すテーブル(省略で全部)
export function buildTree(all: TableDef[], keep: (t: TableDef) => boolean = () => true): TreeNode[] {
  const schemas = [...new Set(all.map((t) => t.schema ?? ''))];
  const hasSchemaLevel = schemas.some(Boolean) && !(HIDE_SINGLE_SCHEMA && schemas.length === 1);
  if (!hasSchemaLevel) return groupByPrefix(all, keep, '');
  const out: FolderNode[] = [];
  for (const s of schemas) {
    const children = groupByPrefix(all.filter((t) => (t.schema ?? '') === s), keep, s);
    if (children.length) out.push({ kind: 'folder', key: `s:${s}`, label: s || NO_SCHEMA_LABEL, children });
  }
  return out.sort(byLabel);
}

export const countTables = (nodes: TreeNode[]): number =>
  nodes.reduce((n, x) => n + (x.kind === 'table' ? 1 : countTables(x.children)), 0);

export function tablesIn(nodes: TreeNode[]): TableDef[] {
  return nodes.flatMap((x) => (x.kind === 'table' ? [x.table] : tablesIn(x.children)));
}

/* ---------- 絞り込み ---------- */

// 空白で区切った語は、すべてを満たすテーブルだけ残す(AND)
export const parseQuery = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean);

export interface Hit { cols: Set<string> }

// 語ごとに「テーブル名(スキーマ名・論理名を含む)に含まれるか」→ だめなら「列名・列の論理名に含まれるか」を見る。
// 名前で説明できず列でヒットした列だけを cols に入れる(=「なぜこのテーブルが出たか」の理由として画面に出す)。
export function matchTable(t: TableDef, tokens: string[]): Hit | null {
  const hay = `${t.schema ?? ''}.${t.name} ${t.label ?? ''}`.toLowerCase();
  const cols = new Set<string>();
  for (const tok of tokens) {
    if (hay.includes(tok)) continue;
    let found = false;
    for (const c of t.columns) {
      if (c.name.toLowerCase().includes(tok) || (c.label ?? '').toLowerCase().includes(tok)) { cols.add(c.name); found = true; }
    }
    if (!found) return null;
  }
  return { cols };
}
