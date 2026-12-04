import './style.css';
import './menus';
import { sampleSchema, schema, setSchema, type Column, type TableDef } from './schema';
import { cleanSchema, type DdlResult } from './ddl';
import { readSource, schemaToJson, type Source, type SourceKind } from './schemaio';
import { MAX_COLUMNS, MAX_DRAFTS, MAX_TYPE, TYPE_SUGGEST, cleanDraft, cleanType, typeLabel, validateDraft } from './drafts';
import { DIALECTS, buildSql, isDialect, planJoins, setPairType, syncJoinTypes, usedCols, type Dialect, type Field, type Join, type JoinType, type Placed, type State } from './sql';
import { badgeSpecs } from './badges';
import { MAX_LABEL, NAME_MODES, applyLabelsJson, cleanLabel, countLabels, inheritLabels, otherName, shownName, type NameMode } from './labels';
import { buildTree, countTables, matchTable, parseQuery, tablesIn, type Hit, type TreeNode } from './tree';
import { layoutDiagram, toDrawio, toSvg } from './export';
import { SPEC_TABS, buildSpec, specCount, specTabHtml, specTabToMarkdown, specTabToTsv, specToCsv, specToMarkdown, type SpecTab } from './spec';
import { History } from './history';
import { NOTE_COLORS, NOTE_COLOR_JA, NOTE_DEFAULT, NOTE_MAX, NOTE_MAX_TEXT, NOTE_MIN, type NoteColor } from './notes';

// テーブルの幅(既定・最小・最大)
const TBOX = { def: 190, min: 150, max: 600 };
const clampW = (w: number) => Math.min(TBOX.max, Math.max(TBOX.min, Math.round(w)));

const KEY = 'sql-builder:v1';
const emptyState = (): State => ({ tables: [], joins: [], fields: [], distinct: false, limit: '', base: '', notes: [], drafts: [] });

const TYPES: JoinType[] = ['INNER', 'LEFT', 'RIGHT'];
const AGGS = ['', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX'];
const SORTS = ['', 'ASC', 'DESC'];

// localStorage / JSONファイルのどちらから来た値も、ここで検証してから State にする。
// 別名は data-* 属性や HTML に埋め込まれるため、英数字とアンダースコア以外は受け付けない。
// スキーマに無いテーブル・列に関する要素は取り除き、その件数を dropped で返す。
function sanitize(raw: unknown): { state: State; dropped: number } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const list = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : d);
  const oneOf = <T extends string>(v: unknown, all: readonly T[], d: T): T => (all.includes(v as T) ? (v as T) : d);

  const s = emptyState();
  let dropped = 0;
  s.distinct = r.distinct === true;
  s.limit = typeof r.limit === 'number' ? String(r.limit) : str(r.limit);

  // 下書きテーブルを先に読む(実在テーブルと同名のものは取り除く)
  const taken = new Set(schema.map((d) => d.name.toLowerCase()));
  for (const d of list(r.drafts).slice(0, MAX_DRAFTS)) {
    const def = cleanDraft(d, taken);
    if (def) s.drafts.push(def); else dropped++;
  }
  const defs = [...schema, ...s.drafts];

  const seen = new Set<string>();
  for (const t of list(r.tables)) {
    const table = str(t.table);
    const alias = str(t.alias) || table;
    if (!defs.some((d) => d.name === table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias) || seen.has(alias.toLowerCase())) {
      dropped++;
      continue;
    }
    seen.add(alias.toLowerCase());
    const w = typeof t.w === 'number' && Number.isFinite(t.w) && Math.round(t.w) !== TBOX.def ? clampW(t.w) : undefined;
    s.tables.push({ table, alias, x: num(t.x, 20), y: num(t.y, 20), ...(w ? { w } : {}), compact: t.compact === true } satisfies Placed);
  }
  const hasCol = (alias: string, c: string) => {
    const p = s.tables.find((t) => t.alias === alias);
    return !!p && (c === '*' || defs.find((d) => d.name === p.table)!.columns.some((x) => x.name === c));
  };

  for (const j of list(r.joins)) {
    const [lt, lc, rt, rc] = [str(j.lt), str(j.lc), str(j.rt), str(j.rc)];
    if (!hasCol(lt, lc) || !hasCol(rt, rc) || lc === '*' || rc === '*') { dropped++; continue; }
    s.joins.push({ lt, lc, rt, rc, type: oneOf(j.type, TYPES, 'INNER') } satisfies Join);
  }
  for (const f of list(r.fields)) {
    const table = str(f.table);
    const c = str(f.col);
    if (!hasCol(table, c)) { dropped++; continue; }
    s.fields.push({
      table, col: c, as: str(f.as), criteria: str(f.criteria),
      agg: oneOf(f.agg, AGGS, ''), sort: oneOf(f.sort, SORTS, ''), show: f.show !== false,
    } as State['fields'][number]);
  }
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  for (const n of list(r.notes)) {
    s.notes.push({
      x: num(n.x, 20), y: num(n.y, 20),
      w: clamp(num(n.w, NOTE_DEFAULT.w), NOTE_MIN.w, NOTE_MAX.w),
      h: clamp(num(n.h, NOTE_DEFAULT.h), NOTE_MIN.h, NOTE_MAX.h),
      color: oneOf(n.color, NOTE_COLORS, 'y'),
      text: str(n.text).slice(0, NOTE_MAX_TEXT),
    });
  }
  const base = str(r.base);
  s.base = s.tables.some((t) => t.alias === base) ? base : '';
  syncJoinTypes(s); // 複合キーの結合種別が食い違った保存データは揃える
  return { state: s, dropped };
}

// ---------- クエリのタブ ----------
// 1つのタブ = 1つのクエリ(State)。画面が直接扱う `state` は「いま開いているタブ」の State で、
// 各操作のあとの save() で queries[active].state に同期する(state を差し替える既存の処理はそのまま動く)。
interface Query { name: string; state: State }
const TABS_KEY = 'sql-builder:tabs:v1';
const MAX_TABS = 20;
const MAX_TAB_NAME = 40;
const clampInt = (v: unknown, lo: number, hi: number) => Math.min(hi, Math.max(lo, typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : lo));
const cleanTabName = (v: unknown, i: number) => (typeof v === 'string' ? v.trim().slice(0, MAX_TAB_NAME) : '') || `クエリ${i + 1}`;

// { queries: [{ name, state }], active } を検証して読み込む(localStorage・JSONファイル共通)
function sanitizeTabs(raw: unknown): { queries: Query[]; active: number; dropped: number } | null {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (!Array.isArray(r.queries)) return null;
  let dropped = 0;
  const queries: Query[] = [];
  for (const q of r.queries.slice(0, MAX_TABS)) {
    if (!q || typeof q !== 'object') continue;
    const one = sanitize((q as Record<string, unknown>).state);
    dropped += one.dropped;
    queries.push({ name: cleanTabName((q as Record<string, unknown>).name, queries.length), state: one.state });
  }
  if (!queries.length) return null;
  return { queries, active: clampInt(r.active, 0, queries.length - 1), dropped };
}

function loadTabs(): { queries: Query[]; active: number } {
  try {
    const raw = localStorage.getItem(TABS_KEY);
    const t = raw ? sanitizeTabs(JSON.parse(raw)) : null;
    if (t) return t;
    // タブ導入前の保存データ(1クエリ分)は、最初のタブとして引き継ぐ
    const legacy = localStorage.getItem(KEY);
    if (legacy) return { queries: [{ name: 'クエリ1', state: sanitize(JSON.parse(legacy)).state }], active: 0 };
  } catch { /* ignore */ }
  return { queries: [{ name: 'クエリ1', state: emptyState() }], active: 0 };
}

// DDL から読み込んだスキーマは別キーに保存し、次回起動時に先に復元する(無ければサンプルのまま)
const SCHEMA_KEY = 'sql-builder:schema:v1';
const SCHEMA_SRC_KEY = 'sql-builder:schema-src:v1';
let customSchema = false;
// サンプルのまま論理名だけを編集した状態(customSchema だが、DDL から読み込んだものではない)。
// DDL を読み込むとき、サンプルの論理名が同名の実テーブルへ紛れ込まないよう、引き継ぎの対象から外すのに使う
let sampleEdited = false;
try {
  const raw = localStorage.getItem(SCHEMA_KEY);
  const defs = raw ? cleanSchema(JSON.parse(raw)) : [];
  if (defs.length) { setSchema(defs); customSchema = true; sampleEdited = localStorage.getItem(SCHEMA_SRC_KEY) === 'sample'; }
} catch { /* ignore */ }
const saveSchema = () => {
  try {
    if (customSchema) {
      localStorage.setItem(SCHEMA_KEY, JSON.stringify(schema));
      if (sampleEdited) localStorage.setItem(SCHEMA_SRC_KEY, 'sample'); else localStorage.removeItem(SCHEMA_SRC_KEY);
    } else {
      localStorage.removeItem(SCHEMA_KEY);
      localStorage.removeItem(SCHEMA_SRC_KEY);
    }
  } catch { /* ignore */ }
};
// 論理名を編集・取り込みしたとき: サンプルのままなら「サンプル(編集済み)」として、次回起動時にも復元する
const markSchemaEdited = () => {
  if (!customSchema) sampleEdited = true;
  customSchema = true;
  saveSchema();
};

// 表示名(物理名 / 論理名)。図のテーブルカードと図の書き出しに効く。SQL・仕様書の表は常に両方を載せる
const UI_KEY = 'sql-builder:ui:v1';
let nameMode: NameMode = 'physical';
let zoom = 1; // キャンバスの拡大率(0.25〜2)
let miniOn = true; // ミニマップを出すか
let sideW = 0; // テーブル一覧の幅(0 = 既定)
let sqlH = 0; // SQL・仕様タブの高さ(0 = 既定)
try {
  const u = JSON.parse(localStorage.getItem(UI_KEY) ?? '{}');
  if (NAME_MODES.includes(u?.nameMode)) nameMode = u.nameMode;
  if (typeof u?.zoom === 'number' && Number.isFinite(u.zoom)) zoom = Math.min(2, Math.max(0.25, u.zoom));
  if (u?.miniOn === false) miniOn = false;
  if (typeof u?.sideW === 'number' && Number.isFinite(u.sideW)) sideW = Math.max(0, u.sideW);
  if (typeof u?.sqlH === 'number' && Number.isFinite(u.sqlH)) sqlH = Math.max(0, u.sqlH);
} catch { /* ignore */ }
const saveUi = () => { try { localStorage.setItem(UI_KEY, JSON.stringify({ nameMode, zoom, miniOn, sideW, sqlH })); } catch { /* ignore */ } };

const initialTabs = loadTabs();
let queries: Query[] = initialTabs.queries;
let active = initialTabs.active;
let state = queries[active].state;
// タブごとの表示位置(拡大率・スクロール)。画面だけの情報なので保存も undo の対象もしない
interface View { zoom: number; sx: number; sy: number }
let views: (View | undefined)[] = [];

// undo / redo(差分履歴。仕組みは history.ts)。履歴はタブごとに1つ持ち、開いているタブの履歴だけを操作する。
// 履歴の対象は、そのタブの名前・図(state)と、テーブル一覧(schema。論理名の編集や DDL 読み込みを含む)・その保存状態のフラグ。
// タブの追加・切り替え・閉じるは履歴に入らない(閉じたタブを元に戻すことはできない)。
// 状態を変えたあとは必ず save() を通るので、そこで「前回との差分」を自動で記録する(各操作に個別の処理は要らない)
interface TabDoc { name: string; state: State; schema: TableDef[]; meta: { custom: boolean; sampleEdited: boolean } }
const syncActive = () => { queries[active].state = state; };
const snapshotTab = (i: number): TabDoc => JSON.parse(JSON.stringify({
  name: queries[i].name,
  state: i === active ? state : queries[i].state,
  schema,
  meta: { custom: customSchema, sampleEdited },
}));
const newHistory = (i: number) => new History<TabDoc>(snapshotTab(i), () => updateUndoUi());
let hists: History<TabDoc>[] = queries.map((_, i) => newHistory(i)); // queries と同じ並び
const schemaKey = () => JSON.stringify([schema, customSchema, sampleEdited]);
let lastSchemaKey = schemaKey();
// typing=true は文字入力。同じ項目を続けて打っている間は、1回の undo にまとめる
const save = (typing = false) => {
  syncActive();
  try { localStorage.setItem(TABS_KEY, JSON.stringify({ active, queries })); } catch { /* ignore */ }
  hists[active]?.record(snapshotTab(active), typing);
  // テーブル一覧は全タブ共通。変わったときは、他のタブの履歴の基準も合わせる(そのタブの履歴自体は残す)
  const sk = schemaKey();
  if (sk !== lastSchemaKey) {
    lastSchemaKey = sk;
    const sc = JSON.parse(JSON.stringify(schema));
    const meta = { custom: customSchema, sampleEdited };
    hists.forEach((h, i) => { if (i !== active) h.rebase((b) => { b.schema = JSON.parse(JSON.stringify(sc)); b.meta = { ...meta }; }); });
  }
  updateUndoUi();
};

const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const canvas = $<HTMLDivElement>('#canvas');
const svg = $<SVGSVGElement>('#links');
const lblSvg = $<SVGSVGElement>('#link-labels'); // 結合方法のラベル専用(テーブルより手前)
const gridWrap = $<HTMLElement>('#grid-wrap');
const compactAll = $<HTMLButtonElement>('#compact-all');
const sqlOut = $<HTMLPreElement>('#sql-out');
const qTabs = $<HTMLElement>('#query-tabs');
const tableDef = (n: string): TableDef => [...schema, ...state.drafts].find((t) => t.name === n)!;
const closest = (e: Event, sel: string) => (e.target as HTMLElement).closest<HTMLElement>(sel);

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const KW = /\b(SELECT|DISTINCT|FROM|INNER JOIN|LEFT JOIN|RIGHT JOIN|CROSS JOIN|ON|WHERE|GROUP BY|HAVING|ORDER BY|LIMIT|TOP|FETCH FIRST|ROWS ONLY|AND|ASC|DESC|AS)\b/g;

let lastSql = '';
// 出力するSQLの方言。クエリごとではなく画面全体の設定で、ブラウザに覚えさせる
const DIALECT_KEY = 'sql-builder:dialect';
let dialect: Dialect = (() => {
  try { const v = localStorage.getItem(DIALECT_KEY); return isDialect(v) ? v : 'postgres'; } catch { return 'postgres'; }
})();
// 下パネルのタブ。編集用の「グリッド」と「SQL」のほか、仕様書と同じ内容(表示列・検索条件・結合・並び順)を画面で確認できる
type PanelTab = 'grid' | 'sql' | SpecTab;
let panelTab: PanelTab = 'grid';
const sqlWrap = $<HTMLElement>('#sql-wrap');
const sqlPane = $<HTMLElement>('#sql-pane');
const sqlTabs = $<HTMLElement>('#sql-tabs');
const specOut = $<HTMLElement>('#spec-out');
const specBar = $<HTMLElement>('#spec-bar');

function updateSql() {
  lastSql = buildSql(state, dialect);
  sqlOut.innerHTML = esc(lastSql)
    .replace(KW, '<span class="kw">$1</span>')
    .replace(/^(-- .*)$/gm, '<span class="cm">$1</span>');
  renderSpecPanel();
}

function renderSpecPanel() {
  let spec: ReturnType<typeof buildSpec> | null = null;
  try { spec = buildSpec(state, [...schema, ...state.drafts], new Date(), dialect); } catch { /* 表示だけの機能なので、失敗しても SQL 側は止めない */ }
  const tabs: { id: PanelTab; label: string; n?: number }[] = [
    { id: 'grid', label: 'グリッド', n: state.fields.length },
    { id: 'sql', label: 'SQL' },
    ...SPEC_TABS.map((t) => ({ ...t, n: spec ? specCount(spec, t.id) : 0 })),
  ];
  sqlTabs.innerHTML = tabs
    .map((t) => `<button type="button" role="tab" data-ptab="${t.id}" aria-selected="${t.id === panelTab}" class="${t.id === panelTab ? 'on' : ''}">${t.label}${t.n ? `<small>${t.n}</small>` : ''}</button>`)
    .join('');
  const cur = panelTab;
  const isSpec = cur !== 'sql' && cur !== 'grid';
  sqlWrap.classList.toggle('spec-open', cur !== 'sql'); // SQL 以外(グリッド・仕様の表)は縦に広く取る
  gridWrap.hidden = cur !== 'grid';
  sqlPane.hidden = cur !== 'sql';
  specOut.hidden = !isSpec;
  specBar.hidden = !isSpec;
  if (isSpec) specOut.innerHTML = spec ? specTabHtml(spec, cur) : '<p class="spec-none">表示できませんでした。</p>';
}
// 表示列・検索条件・結合・並び順の各タブで、いま開いている表をコピーする
specBar.addEventListener('click', async (e) => {
  const b = closest(e, '[data-spec-copy]') as HTMLButtonElement | null;
  if (!b || panelTab === 'sql' || panelTab === 'grid') return;
  const tab = panelTab;
  const orig = b.dataset.label ?? (b.dataset.label = b.textContent ?? '');
  let msg: string;
  try {
    const sp = buildSpec(state, [...schema, ...state.drafts], new Date(), dialect);
    const text = b.dataset.specCopy === 'md' ? specTabToMarkdown(sp, tab) : specTabToTsv(sp, tab);
    if (!text) { msg = 'コピーする行がありません'; }
    else { await navigator.clipboard.writeText(text); msg = 'コピーしました'; }
  } catch {
    msg = 'コピーできませんでした';
  }
  b.textContent = msg;
  setTimeout(() => (b.textContent = orig), 1500);
});
sqlTabs.addEventListener('click', (e) => {
  const b = closest(e, '[data-ptab]');
  const t = b?.dataset.ptab as PanelTab | undefined;
  if (!t || t === panelTab) return;
  panelTab = t;
  renderSpecPanel();
});

/* ---------- サイドバー ---------- */
// テーブル一覧は「スキーマ > 接頭辞グループ > テーブル > 列」のツリー(組み立ては tree.ts)。
// 絞り込み中は、ヒットしたテーブルだけを残してフォルダを開き、列名でヒットしたテーブルはその列も見せる(ヒットの理由)。
const tableFilter = $<HTMLInputElement>('#table-filter');
tableFilter.addEventListener('input', renderSidebar);

const treeOpen = new Set<string>();            // 通常時に開いているフォルダ
let filterToggled = new Map<string, boolean>(); // 絞り込み中に手で開閉したフォルダ(入力が変わったら破棄)
const colOpen = new Set<string>();             // 列をすべて開いているテーブル
let lastQuery = '';

const folderOpen = (key: string, filtering: boolean) => (filtering ? filterToggled.get(key) ?? true : treeOpen.has(key));

// 絞り込みの語をハイライトする(escしてから <mark> で囲む)
function hl(text: string, tokens: string[]): string {
  if (!tokens.length) return esc(text);
  const low = text.toLowerCase();
  const on = new Array<boolean>(text.length).fill(false);
  for (const tok of tokens) {
    for (let i = low.indexOf(tok); i >= 0; i = low.indexOf(tok, i + tok.length)) on.fill(true, i, i + tok.length);
  }
  let out = '';
  for (let i = 0; i < text.length; ) {
    let j = i;
    while (j < text.length && on[j] === on[i]) j++;
    const seg = esc(text.slice(i, j));
    out += on[i] ? `<mark>${seg}</mark>` : seg;
    i = j;
  }
  return out;
}

function renderSidebar() {
  const list = $('#table-list');
  const keepScroll = list.scrollTop;
  const q = tableFilter.value.trim();
  if (q !== lastQuery) { filterToggled = new Map(); lastQuery = q; }
  const tokens = parseQuery(q);
  const filtering = tokens.length > 0;

  const usedN = new Map<string, number>();
  for (const p of state.tables) usedN.set(p.table, (usedN.get(p.table) ?? 0) + 1);
  const hits = new Map<string, Hit>();
  if (filtering) for (const t of schema) { const h = matchTable(t, tokens); if (h) hits.set(t.name, h); }

  const tree = buildTree(schema, filtering ? (t) => hits.has(t.name) : undefined);
  const lc = countLabels(schema);
  const base = customSchema && !sampleEdited ? `DDL: ${schema.length}件` : 'サンプル';
  const lcText = lc.tables || lc.columns ? ` / 論理名 ${lc.tables}表・${lc.columns}列` : '';
  $('#schema-src').textContent = filtering ? `(${base} / ヒット ${hits.size}件)` : `(${base}${lcText})`;

  const tableRow = (t: TableDef, depth: number): string => {
    const n = usedN.get(t.name) ?? 0;
    const h = hits.get(t.name);
    const expanded = colOpen.has(t.name);
    // 全部開いているときは全列(ヒットした列は強調)、閉じていてヒット理由があるときはその列だけ
    const cols = expanded ? t.columns : h ? t.columns.filter((c) => h.cols.has(c.name)) : [];
    const colRows = cols.length
      ? `<ul class="cols" style="--d:${depth}">${cols
          .map((c) => {
            const isHit = !!h && h.cols.has(c.name);
            const sec = otherName(c, nameMode);
            const ht = isHit ? tokens : [];
            return `<li class="crow${isHit ? ' hit' : ''}${nameMode === 'logical' && !c.label ? ' unl' : ''}"><span><i class="c1">${hl(shownName(c, nameMode), ht)}</i>${sec ? `<i class="c2">${hl(sec, ht)}</i>` : ''}</span><small>${esc(c.type)}${c.pk ? ' PK' : ''}</small></li>`;
          })
          .join('')}</ul>`
      : '';
    // 主表示は表示名の設定に合わせ、もう一方(論理名 or 物理名)を2行目に薄く出す。どちらでも絞り込める
    const sec = otherName(t, nameMode);
    const tip = [t.label, t.schema ? `${t.schema}.${t.name}` : t.name].filter(Boolean).join(' / ');
    return `<li class="trow"><div class="trw" style="--d:${depth}"><button type="button" class="tex" data-cols="${attr(t.name)}" aria-expanded="${expanded}" aria-label="${attr(t.name)}の列を${expanded ? '閉じる' : 'すべて表示'}" title="列を${expanded ? '閉じる' : 'すべて表示'}">${expanded ? '▾' : '▸'}</button><button type="button" class="tbtn${n ? ' used' : ''}${nameMode === 'logical' && !t.label ? ' unl' : ''}" data-add="${attr(t.name)}" title="${attr(tip)}(クリックで追加。同じテーブルを複数回追加できます)"><span class="nm"><span class="n1">${hl(shownName(t, nameMode), tokens)}</span>${sec ? `<span class="n2">${hl(sec, tokens)}</span>` : ''}</span><small>${n ? `${n}個使用中` : `${t.columns.length}列`}</small></button><button type="button" class="dedit lbl-edit" data-label-edit="${attr(t.name)}" title="論理名を編集" aria-label="${attr(t.name)}の論理名を編集">✎</button></div>${colRows}</li>`;
  };
  const nodes = (xs: TreeNode[], depth: number): string =>
    xs
      .map((x) => {
        if (x.kind === 'table') return tableRow(x.table, depth);
        const open = folderOpen(x.key, filtering);
        const inside = tablesIn(x.children);
        const used = inside.filter((t) => usedN.has(t.name)).length;
        return `<li class="tfold"><button type="button" class="tnode" style="--d:${depth}" data-fold="${attr(x.key)}" aria-expanded="${open}"><i class="car">${open ? '▾' : '▸'}</i><span>${esc(x.label)}</span><small>${used ? `${used}使用中 / ` : ''}${countTables(x.children)}</small></button>${open ? `<ul>${nodes(x.children, depth + 1)}</ul>` : ''}</li>`;
      })
      .join('');
  list.innerHTML = tree.length ? nodes(tree, 0) : `<li class="dempty">${filtering ? '該当するテーブルがありません' : 'テーブルがありません'}</li>`;
  list.scrollTop = keepScroll;

  $('#draft-list').innerHTML = state.drafts.length
    ? state.drafts
        .map((d) => {
          const n = state.tables.filter((p) => p.table === d.name).length;
          const sec = otherName(d, nameMode);
          return `<li class="dli"><button type="button" class="tbtn draft${n ? ' used' : ''}" data-add="${d.name}" title="${attr(d.label ? `${d.label} / ${d.name}` : d.name)}(クリックでキャンバスに追加)"><span class="nm"><span class="n1">${esc(shownName(d, nameMode))}</span>${sec ? `<span class="n2">${esc(sec)}</span>` : ''}</span><small>${n ? `${n}個使用中` : `${d.columns.length}列`}</small></button><button type="button" class="dedit" data-edit-draft="${d.name}" title="列・型を編集" aria-label="${d.name}を編集">✎</button><button type="button" class="dedit" data-del-draft="${d.name}" title="この下書きを削除" aria-label="${d.name}を削除">×</button></li>`;
        })
        .join('')
    : '<li class="dempty">実DBにまだ無いテーブルを、仮に置けます</li>';
}

// 開閉などで一覧を描き直したあとも、キーボード操作が続けられるよう同じボタンにフォーカスを戻す
function refocus(dataKey: 'fold' | 'cols', value: string) {
  for (const el of $('#table-list').querySelectorAll<HTMLElement>(`[data-${dataKey}]`)) {
    if (el.dataset[dataKey] === value) { el.focus(); return; }
  }
}

function uniqueAlias(name: string) {
  let a = name;
  let n = 1;
  while (state.tables.some((t) => t.alias.toLowerCase() === a.toLowerCase())) a = `${name}_${++n}`;
  return a;
}

function addTable(name: string) {
  const n = state.tables.length;
  state.tables.push({
    table: name,
    alias: uniqueAlias(name),
    x: 20 + (n % 4) * 230,
    y: 20 + (n % 2) * 36 + Math.floor(n / 4) * 220,
    compact: false,
  });
  renderAll();
}

function removeTable(alias: string) {
  state.tables = state.tables.filter((t) => t.alias !== alias);
  state.joins = state.joins.filter((j) => j.lt !== alias && j.rt !== alias);
  state.fields = state.fields.filter((f) => f.table !== alias);
  if (state.base === alias) state.base = '';
  renderAll();
}

function renameAlias(old: string) {
  const p = state.tables.find((t) => t.alias === old);
  if (!p) return;
  const input = prompt('エイリアス名', old);
  if (input === null) return;
  const a = input.trim();
  if (a === old) return;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(a)) {
    alert('エイリアス名は英数字とアンダースコアで、先頭は英字か _ にしてください。');
    return;
  }
  if (state.tables.some((t) => t.alias.toLowerCase() === a.toLowerCase() && t !== p)) {
    alert(`「${a}」は既に使われています。`);
    return;
  }
  retarget(p, a);
  renderAll();
}

// エイリアス名を変え、それを参照している結合・グリッド・基点も合わせて書き換える
function retarget(p: Placed, a: string) {
  const old = p.alias;
  p.alias = a;
  for (const j of state.joins) {
    if (j.lt === old) j.lt = a;
    if (j.rt === old) j.rt = a;
  }
  for (const f of state.fields) if (f.table === old) f.table = a;
  if (state.base === old) state.base = a;
}

$('#table-list').addEventListener('click', (e) => {
  const le = closest(e, '[data-label-edit]');
  if (le) { openLabels(le.dataset.labelEdit!); return; }
  const f = closest(e, '[data-fold]');
  if (f) {
    const key = f.dataset.fold!;
    if (tableFilter.value.trim()) filterToggled.set(key, !folderOpen(key, true));
    else if (!treeOpen.delete(key)) treeOpen.add(key);
    renderSidebar();
    refocus('fold', key);
    return;
  }
  const c = closest(e, '[data-cols]');
  if (c) {
    const name = c.dataset.cols!;
    if (!colOpen.delete(name)) colOpen.add(name);
    renderSidebar();
    refocus('cols', name);
    return;
  }
  const b = closest(e, '[data-add]');
  if (b) addTable(b.dataset.add!);
});
$('#draft-list').addEventListener('click', (e) => {
  const add = closest(e, '[data-add]');
  if (add) { addTable(add.dataset.add!); return; }
  const ed = closest(e, '[data-edit-draft]');
  if (ed) { openDraft(ed.dataset.editDraft!); return; }
  const rm = closest(e, '[data-del-draft]');
  if (rm) removeDraft(rm.dataset.delDraft!);
});
$('#add-draft').addEventListener('click', () => openDraft(null));

/* ---------- キャンバス ---------- */
const attr = (s: string) => esc(s).replace(/"/g, '&quot;');
// 列の下に並べる小さなタグ。グリッドの設定をそのまま絵にする(判定は badges.ts)
function badgesFor(fs: Field[], hasAgg: boolean, nm?: (col: string) => string) {
  return badgeSpecs(fs, hasAgg, nm)
    .map((b) => `<span class="b ${b.cls}" title="${attr(b.tip)}">${esc(b.text)}</span>`)
    .join('');
}

/* ---------- ズーム・パン・ミニマップ ---------- */
// #canvas を transform: scale で拡大縮小する。テーブルや付箋の座標(state の x,y,w,h)は常に「拡大率1のときのpx」で、拡大率には依存しない。
// 画面上のポインタ座標を座標系に戻すときは zoom で割る。
const viewport = $<HTMLDivElement>('#viewport');
const sizer = $<HTMLDivElement>('#sizer');
const minimap = $<HTMLDivElement>('#minimap');
const miniSvg = $<SVGSVGElement>('#mini-svg');
const zoomReset = $<HTMLButtonElement>('#zoom-reset');
const miniToggle = $<HTMLButtonElement>('#mini-toggle');
const ZOOM = { min: 0.25, max: 2, step: 1.2 };
const WORLD_MIN = { w: 3000, h: 2000 };
const MINI = { w: 180, h: 120 };
const clampZ = (z: number) => Math.min(ZOOM.max, Math.max(ZOOM.min, z));

type Box = { x: number; y: number; w: number; h: number; note: boolean };
function boxes(): Box[] {
  return [...canvas.querySelectorAll<HTMLElement>('.tbox, .note')].map((el) => ({
    x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight, note: el.classList.contains('note'),
  }));
}

// 紙の大きさ = 内容(+余白)と既定サイズの大きいほう。スクロール範囲は拡大後の大きさ
function updateExtent() {
  let w = WORLD_MIN.w;
  let h = WORLD_MIN.h;
  for (const b of boxes()) { w = Math.max(w, b.x + b.w + 400); h = Math.max(h, b.y + b.h + 400); }
  const set = (el: HTMLElement | SVGElement, k: 'width' | 'height', v: number) => {
    const s = `${Math.round(v)}px`;
    if (el.style[k] !== s) el.style[k] = s;
  };
  set(canvas, 'width', w); set(canvas, 'height', h);
  set(svg, 'width', w); set(svg, 'height', h);
  set(lblSvg, 'width', w); set(lblSvg, 'height', h);
  set(sizer, 'width', w * zoom); set(sizer, 'height', h * zoom);
  const tf = `scale(${zoom})`;
  if (canvas.style.transform !== tf) canvas.style.transform = tf;
  zoomReset.textContent = `${Math.round(zoom * 100)}%`;
}

let miniDrag = false;
let miniMap = { x0: 0, y0: 0, s: 1, ox: 0, oy: 0 };
// ミニマップの対応: 「内容 + いま見えている範囲」がちょうど収まるように縮める。ドラッグ中は対応を固定する(動かすたびに地図がずれないように)
function computeMiniMap() {
  const vx = viewport.scrollLeft / zoom;
  const vy = viewport.scrollTop / zoom;
  let [x0, y0, x1, y1] = [vx, vy, vx + viewport.clientWidth / zoom, vy + viewport.clientHeight / zoom];
  for (const b of boxes()) {
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  const pad = 20;
  x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
  const s = Math.min(MINI.w / (x1 - x0), MINI.h / (y1 - y0));
  return { x0, y0, s, ox: (MINI.w - (x1 - x0) * s) / 2, oy: (MINI.h - (y1 - y0) * s) / 2 };
}

function drawMinimap() {
  minimap.hidden = !miniOn;
  miniToggle.classList.toggle('on', miniOn);
  miniToggle.setAttribute('aria-pressed', String(miniOn));
  if (!miniOn) return;
  if (!miniDrag) miniMap = computeMiniMap();
  const { x0, y0, s, ox, oy } = miniMap;
  const X = (x: number) => ((x - x0) * s + ox).toFixed(1);
  const Y = (y: number) => ((y - y0) * s + oy).toFixed(1);
  const R = (v: number) => Math.max(1, v * s).toFixed(1);
  const rects = boxes()
    .map((b) => `<rect class="${b.note ? 'mm-n' : 'mm-t'}" x="${X(b.x)}" y="${Y(b.y)}" width="${R(b.w)}" height="${R(b.h)}" rx="1"/>`)
    .join('');
  // 結合線は、テーブルどうしを結ぶ細い線だけ(列の位置までは追わない)
  const center = (alias: string) => {
    const el = canvas.querySelector<HTMLElement>(`.tbox[data-t="${alias}"]`);
    return el ? { x: el.offsetLeft + el.offsetWidth / 2, y: el.offsetTop + el.offsetHeight / 2 } : null;
  };
  const lines = state.joins
    .map((j) => {
      const a = center(j.lt);
      const b = center(j.rt);
      return a && b ? `<line class="mm-l" x1="${X(a.x)}" y1="${Y(a.y)}" x2="${X(b.x)}" y2="${Y(b.y)}"/>` : '';
    })
    .join('');
  const vw = viewport.clientWidth / zoom;
  const vh = viewport.clientHeight / zoom;
  const view = `<rect class="mm-v" x="${X(viewport.scrollLeft / zoom)}" y="${Y(viewport.scrollTop / zoom)}" width="${R(vw)}" height="${R(vh)}"/>`;
  miniSvg.innerHTML = lines + rects + view;
}

let viewRaf = 0;
function refreshView() {
  if (viewRaf) return;
  viewRaf = requestAnimationFrame(() => { viewRaf = 0; updateExtent(); drawMinimap(); });
}

// px, py: 拡大の中心(スクロール枠の左上からの位置)。省略時は枠の中央。その点の下にある内容が動かないようにする
function setZoom(next: number, px = viewport.clientWidth / 2, py = viewport.clientHeight / 2) {
  const z = clampZ(next);
  if (Math.abs(z - zoom) < 1e-6) return;
  const wx = (viewport.scrollLeft + px) / zoom;
  const wy = (viewport.scrollTop + py) / zoom;
  zoom = z;
  updateExtent();
  viewport.scrollLeft = wx * zoom - px;
  viewport.scrollTop = wy * zoom - py;
  saveUi(); drawMinimap();
}

// すべてのテーブル・付箋が収まる拡大率にして中央に置く(拡大はしない: 上限100%)
function fitView() {
  const bs = boxes();
  if (!bs.length) { zoom = 1; updateExtent(); viewport.scrollTo(0, 0); saveUi(); drawMinimap(); return; }
  const x0 = Math.min(...bs.map((b) => b.x));
  const y0 = Math.min(...bs.map((b) => b.y));
  const x1 = Math.max(...bs.map((b) => b.x + b.w));
  const y1 = Math.max(...bs.map((b) => b.y + b.h));
  const pad = 32;
  zoom = clampZ(Math.min(1, (viewport.clientWidth - pad * 2) / (x1 - x0), (viewport.clientHeight - pad * 2) / (y1 - y0)));
  updateExtent();
  viewport.scrollLeft = ((x0 + x1) / 2) * zoom - viewport.clientWidth / 2;
  viewport.scrollTop = ((y0 + y1) / 2) * zoom - viewport.clientHeight / 2;
  saveUi(); drawMinimap();
}

$('#zoom-in').addEventListener('click', () => setZoom(zoom * ZOOM.step));
$('#zoom-out').addEventListener('click', () => setZoom(zoom / ZOOM.step));
zoomReset.addEventListener('click', () => setZoom(1));
$('#zoom-fit').addEventListener('click', fitView);
miniToggle.addEventListener('click', () => { miniOn = !miniOn; saveUi(); drawMinimap(); });

// Ctrl(⌘)+ホイール、トラックパッドのピンチで、ポインタの位置を中心に拡大縮小。ふつうのホイールはスクロール
viewport.addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  const r = viewport.getBoundingClientRect();
  const d = Math.max(-40, Math.min(40, e.deltaY));
  setZoom(zoom * Math.exp(-d * 0.01), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });

// 何もない所をドラッグ(または中ボタンドラッグ)でパン
viewport.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.button !== 1) return;
  const t = e.target;
  if (t !== viewport && t !== sizer && t !== canvas && t !== svg && t !== lblSvg) return;
  const r = viewport.getBoundingClientRect();
  if (e.clientX - r.left >= viewport.clientWidth || e.clientY - r.top >= viewport.clientHeight) return; // スクロールバー
  e.preventDefault();
  const [sx, sy, l0, t0] = [e.clientX, e.clientY, viewport.scrollLeft, viewport.scrollTop];
  viewport.setPointerCapture(e.pointerId);
  viewport.classList.add('panning');
  const move = (ev: PointerEvent) => {
    viewport.scrollLeft = l0 - (ev.clientX - sx);
    viewport.scrollTop = t0 - (ev.clientY - sy);
  };
  const up = () => {
    viewport.classList.remove('panning');
    viewport.removeEventListener('pointermove', move);
    viewport.removeEventListener('pointerup', up);
    viewport.removeEventListener('pointercancel', up);
  };
  viewport.addEventListener('pointermove', move);
  viewport.addEventListener('pointerup', up);
  viewport.addEventListener('pointercancel', up);
});

// ミニマップをクリック/ドラッグ: その位置が画面の中央に来るようスクロール
minimap.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  miniMap = computeMiniMap();
  miniDrag = true;
  minimap.setPointerCapture(e.pointerId);
  const go = (ev: PointerEvent) => {
    const r = minimap.getBoundingClientRect();
    const wx = (ev.clientX - r.left - miniMap.ox) / miniMap.s + miniMap.x0;
    const wy = (ev.clientY - r.top - miniMap.oy) / miniMap.s + miniMap.y0;
    viewport.scrollLeft = wx * zoom - viewport.clientWidth / 2;
    viewport.scrollTop = wy * zoom - viewport.clientHeight / 2;
  };
  const up = () => {
    miniDrag = false;
    minimap.removeEventListener('pointermove', go);
    minimap.removeEventListener('pointerup', up);
    minimap.removeEventListener('pointercancel', up);
    drawMinimap();
  };
  go(e);
  minimap.addEventListener('pointermove', go);
  minimap.addEventListener('pointerup', up);
  minimap.addEventListener('pointercancel', up);
});

viewport.addEventListener('scroll', drawMinimap, { passive: true });
new ResizeObserver(refreshView).observe(viewport);

function renderCanvas() {
  canvas.querySelectorAll('.tbox, .hint').forEach((el) => el.remove());
  if (!state.tables.length) {
    canvas.insertAdjacentHTML('beforeend', '<p class="hint">左の一覧からテーブルを追加してください。</p>');
  }
  const baseAlias = planJoins(state).base;
  for (const p of state.tables) {
    const t = tableDef(p.table);
    const isDraft = !!t.draft;
    const a = p.alias;
    const isBase = a === baseAlias;
    const pinned = state.base === a;
    const baseTitle = pinned
      ? '基点テーブル(固定)。クリックで自動選択に戻す'
      : isBase
        ? '基点テーブル(自動選択)。クリックで固定'
        : 'このテーブルをFROMの基点にする';
    const baseBtn = `<button type="button" class="bs${isBase ? ' on' : ''}${pinned ? ' pin' : ''}" data-base="${a}" title="${baseTitle}">FROM</button>`;
    const cpBtn = `<button type="button" class="bs${p.compact ? ' on' : ''}" data-compact="${a}" title="${p.compact ? '使う列だけ表示中。クリックで全列を表示' : '使っていない列を隠す'}">列</button>`;
    const hasAgg = state.fields.some((f) => f.agg);
    const mine = state.fields.filter((f) => f.table === a);
    const filters = mine.filter((f) => f.criteria.trim()).length;
    const editBtn = isDraft
      ? `<button type="button" class="bs" data-edit="${t.name}" title="下書きテーブルの列・型・論理名を編集">✎</button>`
      : `<button type="button" class="bs" data-label-edit="${attr(t.name)}" title="論理名を編集">✎</button>`;
    // 論理名モードでは、条件タグの列名も論理名にそろえる(未設定は物理名のまま)
    const nm = (col: string) => shownName(t.columns.find((c) => c.name === col) ?? { name: col }, nameMode);
    const row = (c: string, cls: string, inner: string, tip: string) => {
      const fs = mine.filter((f) => f.col === c);
      const sel = fs.some((f) => f.show) ? ' sel' : '';
      const b = badgesFor(fs, hasAgg, nm);
      return `<li class="fld${cls}${sel}" draggable="true" data-t="${a}" data-c="${c}" title="${attr(tip)}">${inner}</li>${b ? `<li class="bdg">${b}</li>` : ''}`;
    };
    // 「使う列だけ表示」: グリッド・結合で使っている列だけ残し、隠した列数を1行で示す
    const used = usedCols(state, a);
    const keep = (name: string) => !p.compact || used.has(name);
    const hidden = p.compact ? t.columns.filter((c) => !used.has(c.name)).length : 0;
    const rows = [
      keep('*') ? row('*', ' all', '<span>*</span>', 'ダブルクリックでグリッドに追加') : '',
      ...t.columns
        .filter((c) => keep(c.name))
        .map((c) =>
          row(
            c.name,
            `${c.pk ? ' pk' : ''}${nameMode === 'logical' && !c.label ? ' unl' : ''}`,
            `<span>${esc(shownName(c, nameMode))}</span><small${c.type ? '' : ' class="unk"'}>${esc(typeLabel(c))}</small>`,
            `${c.label ? `${c.label} / ${c.name}` : c.name}\nダブルクリックでグリッドに追加`,
          ),
        ),
      hidden ? `<li class="more" data-compact="${a}" title="クリックで全列を表示">… 他${hidden}列</li>` : '',
    ].join('');
    // 物理名: 「別名 (テーブル名)」/ 論理名: 「論理名 (別名)」。図の書き出し(export.ts)と同じ並び
    const tn = shownName(t, nameMode);
    const title = nameMode === 'logical'
      ? (a === t.name ? `<span>${esc(tn)}</span>` : `<span>${esc(tn)} <small>(${a})</small></span>`)
      : (a === t.name ? `<span>${t.name}</span>` : `<span>${a} <small>(${t.name})</small></span>`);
    const headTip = `${t.label ? `${t.label} / ` : ''}${t.name}\nダブルクリックでエイリアス名を変更`;
    canvas.insertAdjacentHTML(
      'beforeend',
      `<div class="tbox${filters ? ' filtered' : ''}" style="left:${p.x}px;top:${p.y}px${p.w ? `;width:${p.w}px` : ''}" data-t="${a}">
        <div class="thead" title="${attr(headTip)}">${title}<span class="ctl">${baseBtn}${cpBtn}${editBtn}<button type="button" class="x" data-rm="${a}" aria-label="${a}を削除">×</button></span></div>
        <ul>${rows}</ul><span class="tbz" title="ドラッグで幅を変更 / ダブルクリックで元の幅に戻す"></span></div>`,
    );
  }
  drawLinks();
  compactAll.classList.toggle('on', !!state.tables.length && state.tables.every((t) => t.compact));
}

function anchor(t: string, c: string) {
  const el = canvas.querySelector<HTMLElement>(`.fld[data-t="${t}"][data-c="${c}"]`);
  const box = el?.closest<HTMLElement>('.tbox');
  if (!el || !box) return null;
  // offsetLeft/offsetTop は transform: scale の影響を受けないレイアウト座標(拡大率1)。
  // getBoundingClientRect + zoom で割る方式は、リロード直後(scale がまだ canvas に反映される前)に
  // 位置がずれて結合線が切れたため、こちらに統一する。.tbox は position:absolute、ul/li は非 positioned なので、
  // li の offsetTop は .tbox の内側(枠線の内側)基準になる。
  const x = box.offsetLeft + box.clientLeft;
  const y = box.offsetTop + box.clientTop + el.offsetTop + el.offsetHeight / 2;
  return { l: x + el.offsetLeft, r: x + el.offsetLeft + el.offsetWidth, y };
}

function drawLinks() {
  svg.innerHTML =
    '<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path class="arrow" d="M0,0 L10,5 L0,10 z"/></marker></defs>';
  lblSvg.innerHTML = '';
  const { emitted } = planJoins(state);
  state.joins.forEach((j, i) => {
    const a = anchor(j.lt, j.lc);
    const b = anchor(j.rt, j.rc);
    if (!a || !b) return;
    let x1: number, x2: number, d1: number, d2: number;
    if (a.r < b.l) { x1 = a.r; x2 = b.l; d1 = 1; d2 = -1; }
    else if (b.r < a.l) { x1 = a.l; x2 = b.r; d1 = -1; d2 = 1; }
    else { x1 = a.r; x2 = b.r; d1 = 1; d2 = 1; }
    // 矢印マーカーは終点の接線方向を向くので、曲線が終点ぎりぎりまで斜めだと矢尻だけ水平になって崩れる。
    // そこで両端に矢尻(16px)より長い水平の直線区間(stub)を取り、曲線はその内側で描く。
    // 端点間が狭いときは stub を縮めて S 字の折り返しやループを防ぐ。
    const gap = d1 === d2 ? Infinity : Math.abs(x2 - x1);
    const stub = Math.max(0, Math.min(22, gap / 2 - 2));
    const p1 = x1 + d1 * stub;
    const p2 = x2 + d2 * stub;
    const dy = Math.abs(b.y - a.y);
    const k = d1 === d2 ? 30 + dy * 0.1 : Math.max(16, Math.min(60, Math.abs(p2 - p1) / 2));
    const path = `M${x1},${a.y} L${p1},${a.y} C${p1 + d1 * k},${a.y} ${p2 + d2 * k},${b.y} ${p2},${b.y} L${x2},${b.y}`;
    const mx = (x1 + x2) / 2 + (d1 === d2 ? 30 : 0);
    const my = (a.y + b.y) / 2;
    // 矢印は「全件残す側 → マッチした行だけの側」を向く(Access と同じ)。
    // LEFT: lt を全件残すので矢印は rt 側 / RIGHT: rt を全件残すので矢印は lt 側
    const mark = j.type === 'LEFT' ? ' marker-end="url(#arr)"' : j.type === 'RIGHT' ? ' marker-start="url(#arr)"' : '';
    const keep = j.type === 'LEFT' ? `${j.lt} の全行を残す` : j.type === 'RIGHT' ? `${j.rt} の全行を残す` : '両方にマッチした行のみ';
    const out = emitted.get(i);
    const tip = `${keep}${out && out !== 'WHERE' ? `(SQL では ${out})` : ''}\nクリックで INNER → LEFT → RIGHT を切替 / 右クリックで削除`;
    svg.insertAdjacentHTML('beforeend', `<g class="link" data-j="${i}"><path d="${path}"${mark}/></g>`);
    lblSvg.insertAdjacentHTML(
      'beforeend',
      `<g class="lbl" data-j="${i}"><title>${tip}</title><rect x="${mx - 26}" y="${my - 9}" width="52" height="18" rx="9"/><text x="${mx}" y="${my + 4}" text-anchor="middle">${j.type}</text></g>`,
    );
  });
  refreshView();
}

lblSvg.addEventListener('click', (e) => {
  const g = (e.target as SVGElement).closest<SVGElement>('.lbl');
  if (!g) return;
  const j = state.joins[Number(g.getAttribute('data-j'))];
  // 複合キー(同じテーブル対を複数列で結合)のときは、全部の線の種別を一緒に切り替える
  setPairType(state, Number(g.getAttribute('data-j')), TYPES[(TYPES.indexOf(j.type) + 1) % TYPES.length]);
  renderCanvas(); save(); updateSql();
});
lblSvg.addEventListener('contextmenu', (e) => {
  const g = (e.target as SVGElement).closest<SVGElement>('.lbl');
  if (!g) return;
  e.preventDefault();
  state.joins.splice(Number(g.getAttribute('data-j')), 1);
  renderCanvas(); save(); updateSql();
});
// ラベルは別レイヤーなので、ホバー中は対応する線も強調する
const hotLink = (e: Event, on: boolean) => {
  const g = (e.target as SVGElement).closest<SVGElement>('.lbl');
  if (g) svg.querySelector(`.link[data-j="${g.getAttribute('data-j')}"]`)?.classList.toggle('hot', on);
};
lblSvg.addEventListener('mouseover', (e) => hotLink(e, true));
lblSvg.addEventListener('mouseout', (e) => hotLink(e, false));

canvas.addEventListener('click', (e) => {
  const b = closest(e, '[data-rm]');
  if (b) { removeTable(b.dataset.rm!); return; }
  const bs = closest(e, '[data-base]');
  if (bs) {
    const a = bs.dataset.base!;
    state.base = state.base === a ? '' : a;
    renderCanvas(); save(); updateSql();
  }
});

canvas.addEventListener('click', (e) => {
  const ed = closest(e, '[data-edit]');
  if (ed) openDraft(ed.dataset.edit!);
  const le = closest(e, '[data-label-edit]');
  if (le) openLabels(le.dataset.labelEdit!);
});

// 使う列だけ表示(テーブルごと / 全体)
canvas.addEventListener('click', (e) => {
  const c = closest(e, '[data-compact]');
  const p = c && state.tables.find((t) => t.alias === c.dataset.compact);
  if (p) { p.compact = !p.compact; renderCanvas(); save(); }
});
compactAll.addEventListener('click', () => {
  const on = !state.tables.every((t) => t.compact);
  for (const t of state.tables) t.compact = on;
  renderCanvas(); save();
});

canvas.addEventListener('dblclick', (e) => {
  const h = closest(e, '.thead');
  if (h && !closest(e, 'button')) {
    renameAlias((h.parentElement as HTMLElement).dataset.t!);
    return;
  }
  const li = closest(e, '.fld');
  if (li) addField(li.dataset.t!, li.dataset.c!);
});

// テーブルの幅変更(右端をドラッグ。ダブルクリックで既定幅に戻す)
canvas.addEventListener('pointerdown', (e) => {
  const grip = closest(e, '.tbz');
  if (!grip) return;
  e.preventDefault();
  const box = grip.parentElement as HTMLElement;
  const p = state.tables.find((t) => t.alias === box.dataset.t);
  if (!p) return;
  const sx = e.clientX;
  const w0 = p.w ?? TBOX.def;
  const setW = (w: number) => {
    p.w = w === TBOX.def ? undefined : w;
    box.style.width = `${w}px`;
    drawLinks();
  };
  grip.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => setW(clampW(w0 + (ev.clientX - sx) / zoom));
  const up = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', up);
    grip.removeEventListener('pointercancel', up);
    save();
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', up);
  grip.addEventListener('pointercancel', up);
});
canvas.addEventListener('dblclick', (e) => {
  const grip = closest(e, '.tbz');
  if (!grip) return;
  const p = state.tables.find((t) => t.alias === (grip.parentElement as HTMLElement).dataset.t);
  if (!p || !p.w) return;
  delete p.w;
  renderCanvas(); save();
});

// テーブルの移動
canvas.addEventListener('pointerdown', (e) => {
  const h = closest(e, '.thead');
  if (!h || closest(e, 'button')) return;
  const box = h.parentElement as HTMLElement;
  const p = state.tables.find((t) => t.alias === box.dataset.t)!;
  const sx = e.clientX / zoom - p.x;
  const sy = e.clientY / zoom - p.y;
  h.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    p.x = Math.max(0, Math.round(ev.clientX / zoom - sx));
    p.y = Math.max(0, Math.round(ev.clientY / zoom - sy));
    box.style.left = `${p.x}px`;
    box.style.top = `${p.y}px`;
    drawLinks();
  };
  const up = () => {
    h.removeEventListener('pointermove', move);
    h.removeEventListener('pointerup', up);
    save();
  };
  h.addEventListener('pointermove', move);
  h.addEventListener('pointerup', up);
});

// フィールドをドラッグして結合を作成
canvas.addEventListener('dragstart', (e) => {
  const li = closest(e, '.fld');
  if (li) e.dataTransfer?.setData('text/plain', `${li.dataset.t}\t${li.dataset.c}`);
});
canvas.addEventListener('dragover', (e) => {
  if (closest(e, '.fld')) e.preventDefault();
});
canvas.addEventListener('drop', (e) => {
  const li = closest(e, '.fld');
  const raw = e.dataTransfer?.getData('text/plain');
  if (!li || !raw) return;
  e.preventDefault();
  const [lt, lc] = raw.split('\t');
  const rt = li.dataset.t!;
  const rc = li.dataset.c!;
  if (lt === rt || lc === '*' || rc === '*') return;
  const dup = state.joins.some(
    (j) =>
      (j.lt === lt && j.lc === lc && j.rt === rt && j.rc === rc) ||
      (j.lt === rt && j.lc === rc && j.rt === lt && j.rc === lc),
  );
  if (dup) return;
  state.joins.push({ lt, lc, rt, rc, type: 'INNER' });
  syncJoinTypes(state); // 既に結合済みの組なら、その結合種別を引き継ぐ
  renderCanvas(); save(); updateSql();
});

window.addEventListener('resize', () => { drawLinks(); refreshView(); });

/* ---------- DDL / スキーマ JSON からテーブル一覧を読み込む ---------- */
// .sql(CREATE TABLE 文)は DDL として、.json はスキーマ JSON(型・主キー・論理名つき)として読み、サイドバーのテーブル一覧を入れ替える。
// 貼り付けた場合は中身(先頭が { か [ なら JSON)で判定する。論理名だけの JSON は、入れ替えではなく論理名の取り込みになる。
// 既に描いた図は、新しい一覧に無いテーブル・列だけが取り除かれる(取り除く前に件数を確認する)。
const ddlDlg = $<HTMLDialogElement>('#ddl-dlg');
const DDL_MAX_BYTES = 20 * 1024 * 1024;
const NO_SOURCE: Source = { mode: 'ddl', result: { tables: [], skipped: [], labels: { tables: 0, columns: 0 } } };
let ddlSource: Source = NO_SOURCE;
let ddlKind: SourceKind = 'auto'; // ファイルを選んだときは拡張子から。貼り付け・編集したら auto に戻す
const MODE_NAME = { ddl: 'DDL', json: 'スキーマ JSON', labels: '論理名の JSON' } as const;

function openDdl() {
  ddlSource = NO_SOURCE;
  ddlKind = 'auto';
  ddlDlg.innerHTML = `<div class="dd">
    <h3>テーブル一覧を読み込む(DDL / スキーマ JSON)</h3>
    <p class="dd-note"><b>.sql</b> は DDL として(CREATE TABLE 文。PostgreSQL / MySQL / SQLite / SQL Server)、<b>.json</b> は「スキーマ書き出し」で作ったファイルとして読み込みます。貼り付けた場合は中身で自動判定します。<br>DDL は、テーブル名・列名・型・主キーを読み取り、外部キーやインデックスは読み飛ばします。COMMENT(MySQL の COMMENT '…'、COMMENT ON TABLE/COLUMN、SQL Server の MS_Description)があれば論理名として一緒に取り込みます。</p>
    <div class="dd-row"><button type="button" data-ddl-act="pick">ファイルを選ぶ…</button><input type="file" id="ddl-file" accept=".sql,.ddl,.txt,.json,text/plain,application/json" hidden /><span class="dd-kind" id="ddl-kind" aria-live="polite"></span></div>
    <textarea class="dd-ddl" id="ddl-text" spellcheck="false" placeholder="CREATE TABLE customers (\n  id INTEGER PRIMARY KEY,\n  name TEXT\n);\n\n(スキーマ JSON をそのまま貼り付けてもOK)" aria-label="DDL またはスキーマ JSON"></textarea>
    <div class="dd-prev" id="ddl-prev" aria-live="polite"></div>
    <div class="dd-actions">
      <button type="button" data-ddl-act="sample" title="読み込んだ一覧を破棄して、最初のサンプルに戻す">サンプルに戻す</button>
      <span class="dd-spacer"></span>
      <button type="button" data-ddl-act="cancel">キャンセル</button>
      <button type="button" class="primary" data-ddl-act="apply" id="ddl-apply" disabled>取り込む</button>
    </div></div>`;
  renderDdlPreview('');
  ddlDlg.showModal();
}

// 論理名だけの JSON を取り込んだ場合の件数を、いまの一覧を壊さずに数える(複製に適用して数える)
const previewLabels = (raw: unknown) => applyLabelsJson(JSON.parse(JSON.stringify(schema)), raw);

function renderDdlPreview(text: string) {
  const has = !!text.trim();
  ddlSource = has ? readSource(text, ddlKind) : NO_SOURCE;
  const { mode, result } = ddlSource;
  const { tables, skipped, labels } = result;
  const cols = tables.reduce((n, t) => n + t.columns.length, 0);
  let head = '';
  let canApply = false;
  if (has && mode === 'labels') {
    const r = previewLabels(ddlSource.labelsRaw);
    const miss = r ? r.unknownTables.length + r.unknownColumns.length : 0;
    canApply = !!r && r.tables + r.columns > 0;
    head = canApply
      ? `<div class="ok">論理名の JSON です。いまの一覧に、テーブル ${r!.tables}件 / 列 ${r!.columns}件 の論理名を取り込みます(テーブルの入れ替えはしません)</div>${miss ? `<div class="warn">一覧に無いため読み飛ばすもの ${miss} 件</div>` : ''}`
      : '<div class="warn">いまの一覧に当てはまるテーブル・列がありません。先に DDL またはスキーマ JSON を読み込んでください。</div>';
  } else if (has) {
    canApply = tables.length > 0;
    const sourceNote = `<div class="dd-hint">${MODE_NAME[mode]}として読み込みます</div>`;
    const lbl = labels.tables || labels.columns
      ? `<div class="ok">論理名を テーブル ${labels.tables}件 / 列 ${labels.columns}件 読み取りました</div>`
      : `<div class="dd-hint">論理名は付きません(あとから ✎ で入力できます${mode === 'ddl' ? '。DDL に COMMENT があれば自動で取り込みます' : ''})</div>`;
    const list = `<ul>${tables.slice(0, 40).map((t) => `<li>${esc(t.schema ? `${t.schema}.${t.name}` : t.name)}${t.label ? `(${esc(t.label)})` : ''} — ${t.columns.length}列</li>`).join('')}${tables.length > 40 ? `<li>… 他 ${tables.length - 40} テーブル</li>` : ''}</ul>`;
    head = tables.length
      ? `${sourceNote}<div class="ok">${tables.length} テーブル / ${cols} 列を読み取りました</div>${lbl}${list}`
      : mode === 'ddl' ? '<div class="warn">CREATE TABLE 文が見つかりませんでした。</div>' : '';
  }
  const warn = skipped.length
    ? `<div class="warn">${mode === 'json' && !tables.length ? '読み込めませんでした' : `読み飛ばした項目 ${skipped.length} 件`}</div><ul class="warn">${skipped.slice(0, 10).map((m) => `<li>${esc(m)}</li>`).join('')}${skipped.length > 10 ? '<li>…</li>' : ''}</ul>`
    : '';
  ddlDlg.querySelector('#ddl-prev')!.innerHTML = head + warn;
  ddlDlg.querySelector<HTMLButtonElement>('#ddl-apply')!.disabled = !canApply;
}

// 取り込む。DDL / スキーマ JSON は一覧の入れ替え、論理名の JSON は論理名だけを書き込む
function applySource(): boolean {
  const { mode, result, labelsRaw } = ddlSource;
  if (mode === 'labels') {
    const r = applyLabelsJson(schema, labelsRaw);
    if (!r || r.tables + r.columns === 0) return false;
    markSchemaEdited();
    renderAll();
    return true;
  }
  return result.tables.length > 0 && applySchema(result.tables, true);
}

// 新しい一覧に入れ替え、図を検証し直す。除外が出るときは確認し、やめたら元に戻す
function applySchema(defs: TableDef[], custom: boolean): boolean {
  const prev = [...schema];
  // 読み込み直しでは、新しい DDL に論理名(COMMENT)が無い表・列だけ、いまの論理名を引き継ぐ。
  // サンプル(編集済みを含む)から読み込むとき・サンプルに戻すときは引き継がない(サンプルの論理名が実テーブルに紛れ込むため)
  if (custom && customSchema && !sampleEdited) inheritLabels(prev, defs);
  setSchema(defs);
  syncActive();
  let dropped = 0;
  const nextQueries = queries.map((q): Query => {
    const one = sanitize(JSON.parse(JSON.stringify(q.state)));
    dropped += one.dropped;
    return { name: q.name, state: one.state };
  });
  if (dropped && !confirm(`新しいテーブル一覧に無い要素が、いまの図${queries.length > 1 ? '(全タブ)' : ''}に ${dropped} 件あります。それらを取り除いて続けますか？`)) {
    setSchema(prev);
    return false;
  }
  customSchema = custom;
  sampleEdited = false;
  queries = nextQueries;
  state = queries[active].state;
  // 他のタブの図も検証し直して書き換えたので、それらのタブの履歴は作り直す(開いているタブの履歴には、この入れ替えが1件として残る)
  hists = queries.map((_, i) => (i === active ? hists[i] : newHistory(i)));
  lastSchemaKey = schemaKey();
  saveSchema();
  treeOpen.clear();
  colOpen.clear();
  tableFilter.value = '';
  renderAll();
  return true;
}

$('#open-ddl').addEventListener('click', openDdl);
ddlDlg.addEventListener('input', (e) => {
  if ((e.target as HTMLElement).id !== 'ddl-text') return;
  ddlKind = 'auto'; // 貼り付け・編集したら、中身で判定し直す
  ddlDlg.querySelector('#ddl-kind')!.textContent = '';
  renderDdlPreview((e.target as HTMLTextAreaElement).value);
});
ddlDlg.addEventListener('change', async (e) => {
  const input = e.target as HTMLInputElement;
  if (input.id !== 'ddl-file') return;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (file.size > DDL_MAX_BYTES) { alert('ファイルが大きすぎます(2MBまで)。'); return; }
  const ta = ddlDlg.querySelector<HTMLTextAreaElement>('#ddl-text')!;
  ta.value = await file.text();
  // 拡張子で読み方を決める(.json は JSON、.sql / .ddl / .txt は DDL)。それ以外は中身で判定
  ddlKind = /\.json$/i.test(file.name) ? 'json' : /\.(sql|ddl|txt)$/i.test(file.name) ? 'sql' : 'auto';
  ddlDlg.querySelector('#ddl-kind')!.textContent = file.name;
  renderDdlPreview(ta.value);
});
ddlDlg.addEventListener('click', (e) => {
  const b = closest(e, '[data-ddl-act]');
  if (!b) return;
  const act = b.dataset.ddlAct;
  if (act === 'cancel') ddlDlg.close();
  else if (act === 'pick') ddlDlg.querySelector<HTMLInputElement>('#ddl-file')!.click();
  else if (act === 'apply') { if (applySource()) ddlDlg.close(); }
  else if (act === 'sample') {
    if (!customSchema) { ddlDlg.close(); return; }
    if (confirm('読み込んだテーブル一覧を破棄して、サンプルに戻しますか？') && applySchema(sampleSchema(), false)) ddlDlg.close();
  }
});

/* ---------- 下書きテーブル(仮想テーブル) ---------- */
// 実DBにまだ無いテーブルを state.drafts に持つ。列名・型が未確定(型が空でも可)でも置ける。
// 編集は作業用コピー(work)に対して行い、「保存」で初めて state に反映する。
interface WorkCol extends Column { orig: string | null } // orig: 編集前の列名(新規なら null)
interface Work { orig: string | null; name: string; label: string; cols: WorkCol[] } // orig: 編集前のテーブル名(新規なら null)
const dlg = $<HTMLDialogElement>('#draft-dlg');
let work: Work | null = null;

function newDraftName() {
  const used = new Set([...schema, ...state.drafts].map((t) => t.name.toLowerCase()));
  let n = 1;
  let name = 'new_table';
  while (used.has(name)) name = `new_table_${++n}`;
  return name;
}

function openDraft(name: string | null) {
  if (name) {
    const d = state.drafts.find((x) => x.name === name);
    if (!d) return;
    work = { orig: name, name, label: d.label ?? '', cols: d.columns.map((c) => ({ ...c, orig: c.name })) };
  } else {
    if (state.drafts.length >= MAX_DRAFTS) { alert(`下書きテーブルは ${MAX_DRAFTS} 個までです。`); return; }
    work = { orig: null, name: newDraftName(), label: '', cols: [{ name: 'id', type: 'INTEGER', pk: true, orig: null }] };
  }
  renderDraftDlg('');
  if (!dlg.open) dlg.showModal();
}

function renderDraftDlg(err: string) {
  const w = work;
  if (!w) return;
  const rows = w.cols
    .map(
      (c, i) => `<tr>
        <td><input type="text" data-dd="cname" data-i="${i}" value="${attr(c.name)}" placeholder="列名" maxlength="60" spellcheck="false" aria-label="列名" /></td>
        <td><input type="text" data-dd="clabel" data-i="${i}" value="${attr(c.label ?? '')}" placeholder="論理名" maxlength="${MAX_LABEL}" spellcheck="false" aria-label="列の論理名" /></td>
        <td><input type="text" data-dd="ctype" data-i="${i}" value="${attr(c.type)}" list="dd-types" placeholder="型未定" maxlength="${MAX_TYPE}" spellcheck="false" aria-label="型" /></td>
        <td><input type="checkbox" data-dd="cpk" data-i="${i}" ${c.pk ? 'checked' : ''} aria-label="主キー" /></td>
        <td><button type="button" class="dd-x" data-dd-act="delcol" data-i="${i}" aria-label="列を削除">×</button></td>
      </tr>`,
    )
    .join('');
  dlg.innerHTML = `<div class="dd">
    <h3>${w.orig ? '下書きテーブルを編集' : '下書きテーブルを作る'}</h3>
    <p class="dd-note">実DBにまだ無いテーブルです。型は空のままなら「型未定」になります。</p>
    <label class="dd-name">テーブル名 <input type="text" data-dd="name" value="${attr(w.name)}" maxlength="60" spellcheck="false" /></label>
    <label class="dd-name">論理名 <input type="text" data-dd="label" value="${attr(w.label)}" maxlength="${MAX_LABEL}" spellcheck="false" placeholder="例: 顧客(任意)" /></label>
    <div class="dd-scroll"><table class="dd-cols"><thead><tr><th>列名</th><th>論理名</th><th>型</th><th title="主キー">PK</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    <div><button type="button" data-dd-act="addcol"${w.cols.length >= MAX_COLUMNS ? ' disabled' : ''}>＋ 列を追加</button></div>
    <p class="dd-err" role="alert">${esc(err)}</p>
    <div class="dd-actions"><button type="button" data-dd-act="cancel">キャンセル</button><button type="button" class="primary" data-dd-act="save">保存</button></div>
    <datalist id="dd-types">${TYPE_SUGGEST.map((t) => `<option value="${t}"></option>`).join('')}</datalist>
  </div>`;
}

dlg.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement;
  if (!work || !el.dataset.dd) return;
  if (el.dataset.dd === 'name') { work.name = el.value; return; }
  if (el.dataset.dd === 'label') { work.label = el.value; return; }
  const c = work.cols[Number(el.dataset.i)];
  if (!c) return;
  if (el.dataset.dd === 'cname') c.name = el.value;
  else if (el.dataset.dd === 'clabel') c.label = el.value;
  else if (el.dataset.dd === 'ctype') c.type = el.value;
  else if (el.dataset.dd === 'cpk') c.pk = el.checked;
});

dlg.addEventListener('click', (e) => {
  const b = closest(e, '[data-dd-act]');
  if (!b || !work) return;
  const act = b.dataset.ddAct;
  if (act === 'cancel') dlg.close();
  else if (act === 'addcol') {
    if (work.cols.length >= MAX_COLUMNS) return;
    work.cols.push({ name: '', type: '', orig: null });
    renderDraftDlg('');
    dlg.querySelector<HTMLInputElement>(`[data-dd="cname"][data-i="${work.cols.length - 1}"]`)?.focus();
  } else if (act === 'delcol') {
    work.cols.splice(Number(b.dataset.i), 1);
    renderDraftDlg('');
  } else if (act === 'save') saveDraft();
});
dlg.addEventListener('close', () => { work = null; });

function saveDraft() {
  const w = work;
  if (!w) return;
  const tl = cleanLabel(w.label);
  const def: TableDef = {
    name: w.name.trim(),
    draft: true,
    ...(tl ? { label: tl } : {}),
    columns: w.cols.map((c) => {
      const col: Column = { name: c.name.trim(), type: cleanType(c.type) };
      if (c.pk) col.pk = true;
      const cl = cleanLabel(c.label);
      if (cl) col.label = cl;
      return col;
    }),
  };
  const err = validateDraft(def, state.drafts.filter((d) => d.name !== w.orig));
  if (err) { renderDraftDlg(err); return; }

  if (!w.orig) {
    state.drafts.push(def);
    dlg.close();
    addTable(def.name); // 作ったらそのままキャンバスに置く
    return;
  }
  applyDraftEdit(w, def);
  dlg.close();
  renderAll();
}

// 編集結果を、置いてある表・結合・グリッドへ反映する(列の改名は追従、削除した列を使う結合・条件は取り除く)
function applyDraftEdit(w: Work, def: TableDef) {
  const oldName = w.orig!;
  const d = state.drafts.find((x) => x.name === oldName)!;
  const placed = state.tables.filter((p) => p.table === oldName);
  const aliases = new Set(placed.map((p) => p.alias));

  const rename = new Map<string, string>(); // 旧列名 → 新列名(残る列だけ)
  w.cols.forEach((c, i) => { if (c.orig) rename.set(c.orig, def.columns[i].name); });
  const gone = (a: string, c: string) => aliases.has(a) && c !== '*' && !rename.has(c);
  state.joins = state.joins.filter((j) => !gone(j.lt, j.lc) && !gone(j.rt, j.rc));
  state.fields = state.fields.filter((f) => !gone(f.table, f.col));
  for (const j of state.joins) {
    if (aliases.has(j.lt)) j.lc = rename.get(j.lc) ?? j.lc;
    if (aliases.has(j.rt)) j.rc = rename.get(j.rc) ?? j.rc;
  }
  for (const f of state.fields) if (aliases.has(f.table) && f.col !== '*') f.col = rename.get(f.col) ?? f.col;

  if (def.name !== oldName) {
    for (const p of placed) {
      p.table = def.name;
      if (p.alias !== oldName) continue; // 別名を付けていた表は別名のまま
      let a = def.name;
      let n = 1;
      while (state.tables.some((t) => t !== p && t.alias.toLowerCase() === a.toLowerCase())) a = `${def.name}_${++n}`;
      retarget(p, a);
    }
  }
  d.name = def.name;
  if (def.label) d.label = def.label; else delete d.label;
  d.columns = def.columns;
}

function removeDraft(name: string) {
  const used = state.tables.filter((p) => p.table === name);
  const msg = used.length
    ? `下書きテーブル「${name}」を削除しますか？\nキャンバス上の ${used.length} 個と、それを使う結合・条件も削除されます。`
    : `下書きテーブル「${name}」を削除しますか？`;
  if (!confirm(msg)) return;
  const aliases = new Set(used.map((p) => p.alias));
  state.tables = state.tables.filter((p) => !aliases.has(p.alias));
  state.joins = state.joins.filter((j) => !aliases.has(j.lt) && !aliases.has(j.rt));
  state.fields = state.fields.filter((f) => !aliases.has(f.table));
  if (aliases.has(state.base)) state.base = '';
  state.drafts = state.drafts.filter((d) => d.name !== name);
  renderAll();
}

/* ---------- 付箋 ---------- */
// 付箋は state.notes に持ち、位置・大きさ・色・本文を JSON 保存と図の書き出しに含める。
// 本文の入力中は再描画しない(フォーカスが外れるため)。追加・削除・色変更のときだけ描き直す。
function renderNotes() {
  canvas.querySelectorAll('.note').forEach((el) => el.remove());
  state.notes.forEach((n, i) => {
    const colors = NOTE_COLORS.map(
      (c) => `<button type="button" class="nc c-${c}${c === n.color ? ' on' : ''}" data-nc="${c}" data-n="${i}" title="${NOTE_COLOR_JA[c]}" aria-label="色: ${NOTE_COLOR_JA[c]}"></button>`,
    ).join('');
    // textarea は先頭の改行を無視するため、本文の前に改行を1つ足している
    canvas.insertAdjacentHTML(
      'beforeend',
      `<div class="note c-${n.color}" style="left:${n.x}px;top:${n.y}px;width:${n.w}px;height:${n.h}px" data-n="${i}">
        <div class="nhead" title="ドラッグで移動"><span class="ncolors">${colors}</span><button type="button" class="x" data-nrm="${i}" aria-label="付箋を削除">×</button></div>
        <textarea data-nt="${i}" placeholder="補足を入力(図の書き出しにも載ります)" spellcheck="false" maxlength="${NOTE_MAX_TEXT}">\n${esc(n.text)}</textarea>
        <span class="nz" title="ドラッグでサイズ変更"></span></div>`,
    );
  });
  refreshView();
}

$('#add-note').addEventListener('click', () => {
  const k = state.notes.length % 5;
  // いま見えている範囲の右上に出す(テーブルは左から並ぶので重なりにくい)
  state.notes.push({
    x: Math.max(0, Math.round((viewport.scrollLeft + viewport.clientWidth) / zoom - NOTE_DEFAULT.w - 24 - k * 20)),
    y: Math.max(0, Math.round(viewport.scrollTop / zoom + 20 + k * 24)),
    w: NOTE_DEFAULT.w, h: NOTE_DEFAULT.h, color: 'y', text: '',
  });
  renderNotes(); save();
  canvas.querySelector<HTMLTextAreaElement>(`.note[data-n="${state.notes.length - 1}"] textarea`)?.focus();
});

canvas.addEventListener('click', (e) => {
  const rm = closest(e, '[data-nrm]');
  if (rm) {
    const i = Number(rm.dataset.nrm);
    const n = state.notes[i];
    if (!n || (n.text.trim() && !confirm('この付箋を削除しますか？'))) return;
    state.notes.splice(i, 1);
    renderNotes(); save();
    return;
  }
  const c = closest(e, '[data-nc]');
  const n = c && state.notes[Number(c.dataset.n)];
  if (c && n) {
    n.color = c.dataset.nc as NoteColor;
    renderNotes(); save();
  }
});

canvas.addEventListener('input', (e) => {
  const t = e.target;
  if (!(t instanceof HTMLTextAreaElement) || t.dataset.nt === undefined) return;
  const n = state.notes[Number(t.dataset.nt)];
  if (n) { n.text = t.value; save(true); }
});

// ドラッグ中の共通処理(ポインタを掴んだ要素に move/up を付け、離したら保存)
function trackPointer(el: HTMLElement, e: PointerEvent, onMove: (ev: PointerEvent) => void) {
  el.setPointerCapture(e.pointerId);
  const up = () => {
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    save();
  };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

canvas.addEventListener('pointerdown', (e) => {
  const head = closest(e, '.nhead');
  const grip = closest(e, '.nz');
  const handle = head && !closest(e, 'button') ? head : grip;
  if (!handle) return;
  const box = handle.parentElement as HTMLElement;
  const n = state.notes[Number(box.dataset.n)];
  if (!n) return;
  if (handle === head) {
    const sx = e.clientX / zoom - n.x;
    const sy = e.clientY / zoom - n.y;
    trackPointer(handle, e, (ev) => {
      n.x = Math.max(0, Math.round(ev.clientX / zoom - sx));
      n.y = Math.max(0, Math.round(ev.clientY / zoom - sy));
      box.style.left = `${n.x}px`;
      box.style.top = `${n.y}px`;
      refreshView();
    });
  } else {
    const [sx, sy, w0, h0] = [e.clientX, e.clientY, n.w, n.h];
    trackPointer(handle, e, (ev) => {
      n.w = Math.min(NOTE_MAX.w, Math.max(NOTE_MIN.w, Math.round(w0 + (ev.clientX - sx) / zoom)));
      n.h = Math.min(NOTE_MAX.h, Math.max(NOTE_MIN.h, Math.round(h0 + (ev.clientY - sy) / zoom)));
      box.style.width = `${n.w}px`;
      box.style.height = `${n.h}px`;
      refreshView();
    });
  }
});

/* ---------- デザイングリッド ---------- */
function addField(table: string, c: string) {
  state.fields.push({ table, as: '', col: c, agg: '', sort: '', show: true, criteria: '' });
  renderGrid(); renderCanvas(); save(); updateSql();
}

const opts = (list: [string, string][], cur: string) =>
  list.map(([v, l]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${l}</option>`).join('');
const AGG: [string, string][] = [['', '(なし)'], ['COUNT', 'カウント'], ['SUM', '合計'], ['AVG', '平均'], ['MIN', '最小'], ['MAX', '最大']];
const SORT: [string, string][] = [['', '(なし)'], ['ASC', '昇順'], ['DESC', '降順']];

// グリッドは物理名のまま(クエリ側)。論理名はフィールド名のツールチップにだけ出す
function fieldLabel(f: Field): string {
  const p = state.tables.find((t) => t.alias === f.table);
  return p && f.col !== '*' ? tableDef(p.table).columns.find((c) => c.name === f.col)?.label ?? '' : '';
}

function renderGrid() {
  if (!state.fields.length) {
    gridWrap.innerHTML = '<p class="empty">テーブルのフィールドをダブルクリックすると、ここに列が追加されます。何も選ばなければ SELECT * になります。</p>';
    return;
  }
  const row = (label: string, cell: (f: Field, i: number) => string) =>
    `<tr><th scope="row">${label}</th>${state.fields.map((f, i) => `<td>${cell(f, i)}</td>`).join('')}</tr>`;
  gridWrap.innerHTML = `<table class="grid"><tbody>
    ${row('フィールド', (f, i) => `<div class="fh"><button type="button" data-act="left" data-i="${i}" aria-label="左へ">‹</button><b${fieldLabel(f) ? ` title="${attr(fieldLabel(f))}"` : ''}>${f.col}</b><button type="button" data-act="right" data-i="${i}" aria-label="右へ">›</button><button type="button" class="x" data-act="del" data-i="${i}" aria-label="列を削除">×</button></div>`)}
    ${row('テーブル', (f) => f.table)}
    ${row('別名', (f, i) => `<input type="text" data-i="${i}" data-k="as" value="${esc(f.as).replace(/"/g, '&quot;')}" placeholder="列の別名" spellcheck="false" />`)}
    ${row('集計', (f, i) => `<select data-i="${i}" data-k="agg">${opts(AGG, f.agg)}</select>`)}
    ${row('並べ替え', (f, i) => `<select data-i="${i}" data-k="sort">${opts(SORT, f.sort)}</select>`)}
    ${row('表示', (f, i) => `<input type="checkbox" data-i="${i}" data-k="show" ${f.show ? 'checked' : ''} aria-label="表示" />`)}
    ${row('抽出条件', (f, i) => `<input type="text" data-i="${i}" data-k="criteria" value="${esc(f.criteria).replace(/"/g, '&quot;')}" placeholder="例: >= 100" spellcheck="false" />`)}
  </tbody></table>`;
}

gridWrap.addEventListener('click', (e) => {
  const b = closest(e, '[data-act]');
  if (!b) return;
  const i = Number(b.dataset.i);
  const act = b.dataset.act;
  if (act === 'del') state.fields.splice(i, 1);
  else {
    const j = act === 'left' ? i - 1 : i + 1;
    if (j < 0 || j >= state.fields.length) return;
    [state.fields[i], state.fields[j]] = [state.fields[j], state.fields[i]];
  }
  renderGrid(); renderCanvas(); save(); updateSql();
});

gridWrap.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement | HTMLSelectElement;
  const i = Number(el.dataset.i);
  const k = el.dataset.k;
  if (Number.isNaN(i) || !k) return;
  const f = state.fields[i] as unknown as Record<string, unknown>;
  f[k] = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value;
  renderCanvas(); save(true); updateSql();
});

/* ---------- SQL パネル ---------- */
const distinct = $<HTMLInputElement>('#distinct');
const limit = $<HTMLInputElement>('#limit');
const dialectSel = $<HTMLSelectElement>('#dialect');
dialectSel.innerHTML = DIALECTS.map((d) => `<option value="${d.id}">${d.label}</option>`).join('');
dialectSel.value = dialect;
dialectSel.addEventListener('change', () => {
  if (!isDialect(dialectSel.value)) return;
  dialect = dialectSel.value;
  try { localStorage.setItem(DIALECT_KEY, dialect); } catch { /* 保存できなくても動作には影響しない */ }
  updateSql();
});
distinct.checked = state.distinct;
limit.value = state.limit;
distinct.addEventListener('input', () => { state.distinct = distinct.checked; save(); updateSql(); });
limit.addEventListener('input', () => { state.limit = limit.value; save(true); updateSql(); });

const copy = $<HTMLButtonElement>('#copy');
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(lastSql);
    copy.textContent = 'コピーしました';
  } catch {
    copy.textContent = 'コピーできませんでした';
  }
  setTimeout(() => (copy.textContent = 'SQLをコピー'), 1500);
});

$('#clear').addEventListener('click', () => {
  if (!confirm(`${queries.length > 1 ? 'このタブの' : ''}テーブル・下書きテーブル・結合・条件・付箋をすべてクリアしますか？`)) return;
  state = emptyState();
  distinct.checked = false;
  limit.value = '';
  renderAll();
});

/* ---------- 保存・読み込み(JSON) ---------- */
// 位置(x, y)・別名・結合・グリッド設定をすべて state に持っているので、そのまま保存できる。
// sql は仕様書に貼る/見比べる用の参考で、読み込み時には使わない。
const FORMAT = 'sql-builder';
const FORMAT_VERSION = 2; // 2: 複数クエリ(queries / active)。state は開いているタブの内容で、1.x 系の読み込みとの互換用

const pad = (v: number) => String(v).padStart(2, '0');
const stamp = () => {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
};

function download(name: string, data: Blob | string, type = 'text/plain') {
  const blob = typeof data === 'string' ? new Blob([data], { type: `${type};charset=utf-8` }) : data;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// usedOnly: 図に置いたテーブルだけをスキーマとして同梱する(DDL 由来の大きな一覧でも、保存ファイルが小さく保てる)。
// 同梱しない分は、読み込み側の「いまの一覧」に委ねる。schemaScope: 'used' が目印で、読み込み時は一覧の入れ替えではなく追加になる
function saveJson(usedOnly: boolean) {
  let schemaPart: { schema?: TableDef[]; schemaScope?: 'used' } = {};
  if (customSchema) {
    if (usedOnly) {
      syncActive();
      const used = new Set(queries.flatMap((q) => q.state.tables.map((t) => t.table)));
      const subset = schema.filter((d) => used.has(d.name));
      if (subset.length) schemaPart = { schemaScope: 'used', schema: subset };
    } else {
      schemaPart = { schema };
    }
  }
  syncActive();
  const doc = {
    format: FORMAT, version: FORMAT_VERSION, savedAt: new Date().toISOString(), ...schemaPart,
    dialect, active, queries: queries.map((q) => ({ name: q.name, state: q.state, sql: buildSql(q.state, dialect) })),
    state, sql: lastSql,
  };
  download(`query-design-${stamp()}.json`, JSON.stringify(doc, null, 2) + '\n', 'application/json');
}
$('#save-json').addEventListener('click', () => saveJson(false));
$('#save-json-used').addEventListener('click', () => saveJson(true));

const fileInput = $<HTMLInputElement>('#file');
$('#open').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const isObj = data && typeof data === 'object';
    // 複数クエリの形式({ queries, active })・{ format, state } 形式・state だけの形式(旧 localStorage の中身)のどれも受け付ける
    const multi = isObj && Array.isArray(data.queries);
    const raw = isObj && 'state' in data ? data.state : data;
    if (!multi && (!raw || typeof raw !== 'object' || !Array.isArray((raw as { tables?: unknown }).tables))) throw new Error('not a query design');
    // 保存時のスキーマ(DDL 由来)が入っていれば、それで図を検証する。取りやめるときは元に戻す
    const prevSchema = [...schema];
    const fileSchema = isObj && 'schema' in data ? cleanSchema(data.schema) : [];
    // 「使用テーブルのみ」で保存したファイルは、いまの一覧を残したまま、足りないテーブルだけを追加する
    const partial = isObj && data.schemaScope === 'used';
    const added = partial ? fileSchema.filter((d) => !schema.some((x) => x.name === d.name)) : [];
    if (partial) { if (added.length) setSchema([...schema, ...added]); }
    else if (fileSchema.length) setSchema(fileSchema);
    const loaded = multi
      ? sanitizeTabs(data)
      : (() => { const one = sanitize(raw); return { queries: [{ name: 'クエリ1', state: one.state }], active: 0, dropped: one.dropped }; })();
    if (!loaded) throw new Error('not a query design');
    syncActive();
    if (queries.some((q) => q.state.tables.length || q.state.drafts.length) && !confirm(`現在の内容${queries.length > 1 ? '(全タブ)' : ''}を、読み込んだ内容で置き換えますか？`)) { setSchema(prevSchema); return; }
    if (partial) {
      if (added.length) { if (!customSchema) sampleEdited = true; customSchema = true; saveSchema(); }
    } else if (fileSchema.length) { customSchema = true; sampleEdited = false; saveSchema(); }
    queries = loaded.queries;
    active = loaded.active;
    views = [];
    state = queries[active].state;
    hists = queries.map((_, i) => newHistory(i)); // 読み込みで全体が入れ替わるので、履歴は新しく始める
    lastSchemaKey = schemaKey();
    closedTabs = []; // 閉じたタブの一覧も、読み込み前のものなので空にする
    closedPop.hidden = true;
    if (isObj && isDialect(data.dialect)) {
      dialect = data.dialect;
      dialectSel.value = dialect;
      try { localStorage.setItem(DIALECT_KEY, dialect); } catch { /* 同上 */ }
    }
    distinct.checked = state.distinct;
    limit.value = state.limit;
    renderAll();
    if (loaded.dropped) alert(`現在のスキーマに存在しない要素が ${loaded.dropped} 件あったため、その部分は読み込みませんでした。`);
  } catch {
    alert('読み込めませんでした。このツールで保存した JSON ファイルを選んでください。');
  }
});

/* ---------- 図の書き出し(SVG / PNG / draw.io) ---------- */
const legendChk = $<HTMLInputElement>('#legend');

async function svgToPng(svgText: string, w: number, h: number): Promise<Blob> {
  const scale = Math.min(2, 8000 / Math.max(w, h)); // 高解像度(2倍)。巨大な図は上限で抑える
  const url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = Math.round(w * scale);
    c.height = Math.round(h * scale);
    const g = c.getContext('2d')!;
    g.scale(scale, scale);
    g.drawImage(img, 0, 0, w, h);
    return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob'))), 'image/png'));
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function exportDiagram(kind: 'svg' | 'png' | 'drawio') {
  if (!state.tables.length) {
    alert('テーブルを追加してから書き出してください。');
    return;
  }
  const layout = layoutDiagram(state, [...schema, ...state.drafts], { legend: legendChk.checked, names: nameMode });
  const base = `query-design-${stamp()}`;
  try {
    if (kind === 'drawio') {
      download(`${base}.drawio`, toDrawio(layout), 'application/vnd.jgraph.mxfile');
      return;
    }
    const svgText = toSvg(layout);
    if (kind === 'svg') download(`${base}.svg`, svgText, 'image/svg+xml');
    else download(`${base}.png`, await svgToPng(svgText, layout.width, layout.height));
  } catch {
    alert('書き出しに失敗しました。');
  }
}
$('#exp-svg').addEventListener('click', () => exportDiagram('svg'));
$('#exp-png').addEventListener('click', () => exportDiagram('png'));
$('#exp-drawio').addEventListener('click', () => exportDiagram('drawio'));

/* ---------- 仕様書の書き出し(Markdown / CSV) ---------- */
function exportSpec(kind: 'md' | 'csv') {
  if (!state.tables.length) {
    alert('テーブルを追加してから書き出してください。');
    return;
  }
  const spec = buildSpec(state, [...schema, ...state.drafts], new Date(), dialect);
  const base = `query-spec-${stamp()}`;
  if (kind === 'md') download(`${base}.md`, specToMarkdown(spec), 'text/markdown');
  else download(`${base}.csv`, specToCsv(spec), 'text/csv');
}
$('#spec-md').addEventListener('click', () => exportSpec('md'));
$('#spec-csv').addEventListener('click', () => exportSpec('csv'));


/* ---------- 表示名の切り替え(物理名 / 論理名) ---------- */
// テーブルカード・一覧・図の書き出しに効く。SQL は常に物理名
const modeBtns = document.querySelectorAll<HTMLButtonElement>('[data-name-mode]');
function syncModeUi() {
  for (const b of modeBtns) {
    const on = b.dataset.nameMode === nameMode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
}
$('#name-mode').addEventListener('click', (e) => {
  const b = closest(e, '[data-name-mode]');
  const m = b?.dataset.nameMode as NameMode | undefined;
  if (!m || !NAME_MODES.includes(m) || m === nameMode) return;
  nameMode = m;
  saveUi(); syncModeUi(); renderSidebar(); renderCanvas();
});

/* ---------- テーマ(明るい / 暗い) ---------- */
// 色は CSS 変数で切り替える(<html data-theme>)。初期値は index.html の先頭スクリプトが決める。
// 図の書き出し(SVG / PNG / draw.io)は資料に貼る前提なので、テーマに関係なく明るい配色のまま。
const THEME_KEY = 'sql-builder:theme';
type Theme = 'light' | 'dark';
const themeBtns = document.querySelectorAll<HTMLButtonElement>('[data-theme-mode]');
function syncThemeUi() {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  for (const b of themeBtns) {
    const on = b.dataset.themeMode === cur;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
}
$('#theme-mode').addEventListener('click', (e) => {
  const t = closest(e, '[data-theme-mode]')?.dataset.themeMode;
  if (t !== 'light' && t !== 'dark') return;
  document.documentElement.dataset.theme = t as Theme;
  try { localStorage.setItem(THEME_KEY, t); } catch { /* 保存できなくても動作には影響しない */ }
  syncThemeUi();
});
syncThemeUi();

/* ---------- 論理名の編集(実在テーブル) ---------- */
// 物理名・型は DDL のまま触らず、論理名だけを書き換える。保存すると、読み込み済みスキーマとして記憶される。
const lblDlg = $<HTMLDialogElement>('#label-dlg');
interface LblWork { name: string; label: string; cols: { name: string; type: string; pk: boolean; label: string }[] }
let lblWork: LblWork | null = null;

function openLabels(name: string) {
  const t = schema.find((x) => x.name === name);
  if (!t) return;
  lblWork = { name, label: t.label ?? '', cols: t.columns.map((c) => ({ name: c.name, type: c.type, pk: !!c.pk, label: c.label ?? '' })) };
  renderLabelDlg();
  lblDlg.showModal();
  lblDlg.querySelector<HTMLInputElement>('input[data-ld="label"]')?.focus();
}

function renderLabelDlg() {
  const w = lblWork;
  if (!w) return;
  const rows = w.cols
    .map(
      (c, i) => `<tr>
        <td class="mono">${esc(c.name)}${c.pk ? ' <small>PK</small>' : ''}</td>
        <td class="mute">${esc(c.type)}</td>
        <td><input type="text" data-ld="clabel" data-i="${i}" value="${attr(c.label)}" placeholder="論理名" maxlength="${MAX_LABEL}" spellcheck="false" aria-label="${attr(c.name)}の論理名" /></td>
      </tr>`,
    )
    .join('');
  lblDlg.innerHTML = `<div class="dd">
    <h3>論理名を編集</h3>
    <p class="dd-note">仕様書・図・一覧に出す日本語名です。SQL には影響しません。物理名と型はここでは変えられません。Enter で次の欄へ移ります。</p>
    <div class="dd-name"><span>テーブル(物理名)</span><code>${esc(w.name)}</code></div>
    <label class="dd-name">論理名 <input type="text" data-ld="label" value="${attr(w.label)}" maxlength="${MAX_LABEL}" spellcheck="false" placeholder="例: 顧客" /></label>
    <div class="dd-scroll"><table class="dd-cols lbl-cols"><thead><tr><th>列名(物理)</th><th>型</th><th>論理名</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div class="dd-actions"><button type="button" data-ld-act="cancel">キャンセル</button><button type="button" class="primary" data-ld-act="save">保存</button></div>
  </div>`;
}

lblDlg.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement;
  if (!lblWork || !el.dataset.ld) return;
  if (el.dataset.ld === 'label') lblWork.label = el.value;
  else if (el.dataset.ld === 'clabel') { const c = lblWork.cols[Number(el.dataset.i)]; if (c) c.label = el.value; }
});
// 日本語入力の変換確定の Enter(isComposing)では移動しない
lblDlg.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || !(e.target instanceof HTMLInputElement)) return;
  e.preventDefault();
  const ins = [...lblDlg.querySelectorAll<HTMLInputElement>('input[data-ld]')];
  ins[ins.indexOf(e.target) + 1]?.focus();
});
lblDlg.addEventListener('click', (e) => {
  const b = closest(e, '[data-ld-act]');
  if (!b || !lblWork) return;
  if (b.dataset.ldAct === 'cancel') lblDlg.close();
  else if (b.dataset.ldAct === 'save') saveLabels();
});
lblDlg.addEventListener('close', () => { lblWork = null; });

function saveLabels() {
  const w = lblWork;
  const t = w && schema.find((x) => x.name === w.name);
  if (!w || !t) return;
  const tl = cleanLabel(w.label);
  if (tl) t.label = tl; else delete t.label;
  t.columns.forEach((c, i) => {
    const cl = cleanLabel(w.cols[i]?.label);
    if (cl) c.label = cl; else delete c.label;
  });
  markSchemaEdited(); // サンプルのままでも、編集した論理名を次回起動時に復元できるようにする
  lblDlg.close();
  renderAll();
}

/* ---------- スキーマの書き出し(JSON) ---------- */
// 型・主キー・論理名つきで全テーブルを書き出す。論理名を Excel などで作って貼り、「DDL / JSON 読み込み」で一括設定することもできる(label が "" のものは無視)
$('#schema-save').addEventListener('click', () => {
  download(`schema-${stamp()}.json`, JSON.stringify(schemaToJson(schema), null, 2) + '\n', 'application/json');
});

function renderAll() {
  renderQueryTabs(); renderSidebar(); renderCanvas(); renderNotes(); renderGrid(); updateSql(); save();
}

/* ---------- クエリのタブ ---------- */
let renamingTab = -1; // 名前を編集中のタブ(なければ -1)

// 最近閉じたタブ(新しい順)。このセッション(ページを開いている間)だけ覚えておき、保存はしない。
// 中身のあるタブだけを残す。復元は元の位置へ。履歴(undo)は新しく始まる
interface ClosedTab { name: string; state: State; at: number }
const MAX_CLOSED = 5;
let closedTabs: ClosedTab[] = [];
const closedPop = document.createElement('div');
closedPop.id = 'closed-pop';
closedPop.hidden = true;
document.body.append(closedPop);

function renderQueryTabs() {
  const many = queries.length > 1;
  qTabs.innerHTML = queries.map((q, i) => {
    const on = i === active;
    if (renamingTab === i) {
      return `<div class="qt on"><input type="text" class="qt-rename" data-i="${i}" value="${attr(q.name)}" maxlength="${MAX_TAB_NAME}" spellcheck="false" aria-label="タブの名前" /></div>`;
    }
    return `<div class="qt${on ? ' on' : ''}" role="presentation"><button type="button" role="tab" class="qt-main" data-i="${i}" aria-selected="${on}" tabindex="${on ? 0 : -1}"><span class="qt-name" title="ダブルクリックで名前を変更(F2) ・ ドラッグ / Alt+←→ で並べ替え">${esc(q.name)}</span></button>`
      + (many ? `<button type="button" class="qt-x" data-i="${i}" aria-label="「${attr(q.name)}」を閉じる" title="このタブを閉じる">×</button>` : '')
      + '</div>';
  }).join('')
    + `<button type="button" class="qt-add" data-act="add" aria-label="新しいクエリ" title="新しいクエリを追加"${queries.length >= MAX_TABS ? ' disabled' : ''}>＋</button>`
    + `<button type="button" class="qt-dup" data-act="dup" aria-label="このクエリを複製" title="いま開いているクエリを複製"${queries.length >= MAX_TABS ? ' disabled' : ''}>複製</button>`
    + `<button type="button" class="qt-closed" data-act="closed" aria-haspopup="true" aria-expanded="${!closedPop.hidden}" title="最近閉じたタブから復元(このセッションのみ)"${closedTabs.length ? '' : ' disabled'}>閉じたタブ${closedTabs.length ? `<small>${closedTabs.length}</small>` : ''}</button>`;
  if (renamingTab >= 0) {
    const inp = qTabs.querySelector<HTMLInputElement>('.qt-rename');
    inp?.focus();
    inp?.select();
  }
  revealActiveTab();
}

// 開いているタブがタブバーの外に出ていたら、見える位置までスクロールする
function revealActiveTab() {
  const el = qTabs.querySelector<HTMLElement>('.qt.on');
  if (!el) return;
  const bar = qTabs.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.left < bar.left + 8) qTabs.scrollLeft -= bar.left + 8 - r.left;
  else if (r.right > bar.right - 8) qTabs.scrollLeft += r.right - (bar.right - 8);
}

// マウスホイールでタブバーを左右にスクロール(縦回転でも横へ。トラックパッドの横スワイプはそのまま)
qTabs.addEventListener('wheel', (e) => {
  if (qTabs.scrollWidth <= qTabs.clientWidth) return;
  if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
  e.preventDefault();
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? qTabs.clientWidth : 1;
  qTabs.scrollLeft += e.deltaY * unit;
}, { passive: false });

// 画面の拡大率・スクロールをタブごとに覚えておく
function rememberView() {
  views[active] = { zoom, sx: viewport.scrollLeft, sy: viewport.scrollTop };
}
function showView() {
  const v = views[active];
  if (!v) { fitView(); return; }
  zoom = v.zoom;
  updateExtent();
  viewport.scrollLeft = v.sx;
  viewport.scrollTop = v.sy;
  saveUi(); drawMinimap();
}

// 開くタブを変える(表示を描き直す)。タブの切り替え・追加・削除は履歴に入らない(undo / redo はタブごと)
function goTab(i: number, after?: () => void) {
  rememberView();
  syncActive();
  after?.();
  active = i;
  state = queries[active].state;
  renamingTab = -1;
  distinct.checked = state.distinct;
  limit.value = state.limit;
  (document.activeElement as HTMLElement | null)?.blur?.();
  renderAll();
  showView();
}

function switchTab(i: number) {
  if (i === active || !queries[i]) return;
  goTab(i);
}

const tabNameTaken = (n: string) => queries.some((q) => q.name === n);
function addTab(copy: boolean) {
  if (queries.length >= MAX_TABS) { alert(`タブは ${MAX_TABS} 個までです。`); return; }
  let name: string;
  let st: State;
  if (copy) {
    const base = `${queries[active].name} のコピー`.slice(0, MAX_TAB_NAME - 4);
    name = base;
    for (let k = 2; tabNameTaken(name); k++) name = `${base} ${k}`;
    st = sanitize(JSON.parse(JSON.stringify(state))).state;
  } else {
    let k = queries.length + 1;
    while (tabNameTaken(`クエリ${k}`)) k++;
    name = `クエリ${k}`;
    st = emptyState();
  }
  const at = copy ? active + 1 : queries.length;
  rememberView();
  goTab(at, () => {
    queries.splice(at, 0, { name, state: st });
    views.splice(at, 0, undefined);
    hists.splice(at, 0, newHistory(at)); // 新しいタブの履歴は、その内容から始まる(空にまで戻すことはできない)
  });
}

function closeTab(i: number) {
  if (queries.length <= 1 || !queries[i]) return;
  syncActive();
  const q = queries[i];
  const filled = q.state.tables.length || q.state.drafts.length || q.state.notes.length;
  if (filled && !confirm(`「${q.name}」を閉じますか？\n(「閉じたタブ」から復元できます)`)) return;
  rememberView();
  const next = i === active ? Math.min(i, queries.length - 2) : i < active ? active - 1 : active;
  if (filled) closedTabs = [{ name: q.name, state: q.state, at: i }, ...closedTabs].slice(0, MAX_CLOSED);
  goTab(next, () => {
    queries.splice(i, 1);
    views.splice(i, 1);
    hists.splice(i, 1);
  });
  renderClosedPop();
}

function commitRename(i: number, value: string | null) {
  renamingTab = -1;
  if (value !== null && queries[i]) {
    const name = cleanTabName(value, i);
    if (name !== queries[i].name) {
      queries[i].name = name;
      if (i === active) save(); else { hists[i].record(snapshotTab(i)); save(); } // 開いていないタブの名前でも、そのタブの履歴に積む
    }
  }
  renderQueryTabs();
}

// ---- 最近閉じたタブの一覧(タブバーは横スクロールなので、body 直下に固定配置で出す) ----
function renderClosedPop() {
  if (!closedTabs.length) closedPop.hidden = true;
  closedPop.innerHTML = closedTabs.length
    ? '<div class="cp-h">最近閉じたタブ(このセッションのみ・新しい順)</div>'
      + closedTabs.map((c, k) => {
        const n = c.state.tables.length;
        return `<button type="button" class="cp-item" data-ci="${k}"><span class="cp-name">${esc(c.name)}</span><small>テーブル ${n}${c.state.notes.length ? ` ・ 付箋 ${c.state.notes.length}` : ''}</small></button>`;
      }).join('')
    : '';
  qTabs.querySelector('.qt-closed')?.setAttribute('aria-expanded', String(!closedPop.hidden));
  renderQueryTabs();
}
function toggleClosedPop() {
  if (!closedTabs.length) return;
  closedPop.hidden = !closedPop.hidden;
  if (!closedPop.hidden) {
    const r = qTabs.querySelector('.qt-closed')!.getBoundingClientRect();
    closedPop.style.top = `${Math.round(r.bottom + 4)}px`;
    closedPop.style.left = `${Math.round(Math.min(r.left, window.innerWidth - 280))}px`;
  }
  qTabs.querySelector('.qt-closed')?.setAttribute('aria-expanded', String(!closedPop.hidden));
}
function restoreClosed(k: number) {
  const c = closedTabs[k];
  if (!c) return;
  if (queries.length >= MAX_TABS) { alert(`タブは ${MAX_TABS} 個までです。`); return; }
  // 閉じたあとにテーブル一覧が変わっていることがあるので、いまのスキーマで検証し直す
  const one = sanitize(JSON.parse(JSON.stringify(c.state)));
  closedTabs.splice(k, 1);
  closedPop.hidden = true;
  const at = Math.min(c.at, queries.length);
  rememberView();
  goTab(at, () => {
    queries.splice(at, 0, { name: c.name, state: one.state });
    views.splice(at, 0, undefined);
    hists.splice(at, 0, newHistory(at));
  });
  renderClosedPop();
  if (one.dropped) alert(`現在のスキーマに存在しない要素が ${one.dropped} 件あったため、その部分は復元しませんでした。`);
}
closedPop.addEventListener('click', (e) => {
  const b = closest(e, '.cp-item');
  if (b) restoreClosed(Number(b.dataset.ci));
});
document.addEventListener('click', (e) => {
  if (closedPop.hidden) return;
  const t = e.target as HTMLElement;
  if (t.closest('#closed-pop') || t.closest('.qt-closed')) return;
  closedPop.hidden = true;
  renderQueryTabs();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !closedPop.hidden) { closedPop.hidden = true; renderQueryTabs(); }
});

qTabs.addEventListener('click', (e) => {
  const x = closest(e, '.qt-x');
  if (x) { closeTab(Number(x.dataset.i)); return; }
  const act = closest(e, '[data-act]');
  if (act) {
    if (act.dataset.act === 'closed') { toggleClosedPop(); renderQueryTabs(); return; }
    addTab(act.dataset.act === 'dup');
    return;
  }
  const t = closest(e, '.qt-main');
  if (t && renamingTab < 0) switchTab(Number(t.dataset.i));
});
qTabs.addEventListener('dblclick', (e) => {
  const t = closest(e, '.qt-main');
  if (!t || renamingTab >= 0) return;
  const i = Number(t.dataset.i);
  if (i !== active) return; // ダブルクリックの1回目で切り替わっているので、ここは開いているタブ
  renamingTab = i;
  renderQueryTabs();
});
qTabs.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  if (t.classList.contains('qt-rename')) {
    if (e.key === 'Enter') { e.preventDefault(); commitRename(Number(t.dataset.i), (t as HTMLInputElement).value); }
    else if (e.key === 'Escape') { e.preventDefault(); commitRename(Number(t.dataset.i), null); }
    e.stopPropagation();
    return;
  }
  if (!t.classList.contains('qt-main')) return;
  const i = Number(t.dataset.i);
  if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { // Alt+←→ でタブの並べ替え
    e.preventDefault();
    const at = moveTab(i, i + (e.key === 'ArrowLeft' ? -1 : 1));
    qTabs.querySelector<HTMLElement>(`.qt-main[data-i="${at}"]`)?.focus();
    return;
  }
  const to = e.key === 'ArrowLeft' ? i - 1 : e.key === 'ArrowRight' ? i + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? queries.length - 1 : null;
  if (to === null || !queries[to]) return;
  e.preventDefault();
  switchTab(to);
  qTabs.querySelector<HTMLElement>(`.qt-main[data-i="${to}"]`)?.focus();
});
qTabs.addEventListener('keydown', (e) => {
  if (e.key !== 'F2') return;
  const t = closest(e, '.qt-main');
  if (!t || renamingTab >= 0) return;
  e.preventDefault();
  renamingTab = Number(t.dataset.i);
  renderQueryTabs();
});
// タブの並べ替え。queries / views / hists は同じ並びなので、まとめて動かす(履歴は位置に依らないのでそのまま付いていく)。
// 開いているタブは、動いてもそのまま開いたまま。戻り値は動かしたタブの新しい位置
function moveTab(from: number, to: number): number {
  if (from === to || !queries[from] || to < 0 || to >= queries.length) return from;
  syncActive();
  rememberView();
  while (views.length < queries.length) views.push(undefined);
  const cur = queries[active];
  const mv = <T,>(a: T[]) => { a.splice(to, 0, a.splice(from, 1)[0]); };
  mv(queries); mv(views); mv(hists);
  active = queries.indexOf(cur);
  save();
  renderQueryTabs();
  return to;
}

// マウスのドラッグで並べ替え(タッチは、タブバーの横スクロールを優先してドラッグしない)
let tabDrag: { from: number; to: number; el: HTMLElement; startX: number; startScroll: number; x: number; moving: boolean } | null = null;
let swallowClick = false;
const dragTabs = () => [...qTabs.querySelectorAll<HTMLElement>('.qt')];

function clearTabDrag() {
  if (tabDrag) { tabDrag.el.style.transform = ''; tabDrag.el.classList.remove('drag'); }
  dragTabs().forEach((el) => el.classList.remove('drop-l', 'drop-r'));
  qTabs.classList.remove('dragging');
  tabDrag = null;
}

function updateTabDrag() {
  const d = tabDrag;
  if (!d) return;
  d.el.style.transform = `translateX(${d.x - d.startX + (qTabs.scrollLeft - d.startScroll)}px)`;
  const others = dragTabs().filter((el) => el !== d.el);
  d.to = others.filter((el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2 < d.x; }).length;
  others.forEach((el) => el.classList.remove('drop-l', 'drop-r'));
  if (d.to === d.from) return;
  if (d.to < others.length) others[d.to].classList.add('drop-l');
  else others[others.length - 1].classList.add('drop-r');
}

qTabs.addEventListener('pointerdown', (e) => {
  swallowClick = false;
  if (e.button !== 0 || e.pointerType === 'touch' || renamingTab >= 0) return;
  const t = closest(e, '.qt-main');
  if (!t) return;
  const i = Number(t.dataset.i);
  tabDrag = { from: i, to: i, el: t.parentElement as HTMLElement, startX: e.clientX, startScroll: qTabs.scrollLeft, x: e.clientX, moving: false };
});
document.addEventListener('pointermove', (e) => {
  const d = tabDrag;
  if (!d) return;
  d.x = e.clientX;
  if (!d.moving) {
    if (Math.abs(e.clientX - d.startX) < 5) return;
    d.moving = true;
    qTabs.classList.add('dragging');
    d.el.classList.add('drag');
  }
  const b = qTabs.getBoundingClientRect(); // 端に寄せたら、その方向へスクロール
  if (e.clientX < b.left + 30) qTabs.scrollLeft -= 12;
  else if (e.clientX > b.right - 30) qTabs.scrollLeft += 12;
  updateTabDrag();
});
const endTabDrag = (commit: boolean) => {
  const d = tabDrag;
  if (!d) return;
  const moved = d.moving;
  const [from, to] = [d.from, d.to];
  clearTabDrag();
  if (!moved) return;
  swallowClick = true; // ドラッグの終わりに出る click で、タブを切り替えない
  setTimeout(() => { swallowClick = false; }, 100);
  if (commit) moveTab(from, to);
};
document.addEventListener('pointerup', () => endTabDrag(true));
document.addEventListener('pointercancel', () => endTabDrag(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && tabDrag?.moving) endTabDrag(false); });
qTabs.addEventListener('click', (e) => { if (swallowClick) { e.stopPropagation(); e.preventDefault(); } }, true);

qTabs.addEventListener('focusout', (e) => {
  const t = e.target as HTMLElement;
  if (t.classList.contains('qt-rename') && renamingTab >= 0) commitRename(Number(t.dataset.i), (t as HTMLInputElement).value);
});

/* ---------- 元に戻す / やり直す ---------- */
const undoBtn = $<HTMLButtonElement>('#undo');
const redoBtn = $<HTMLButtonElement>('#redo');

// 件数は、いま開いているタブの履歴のもの
function updateUndoUi() {
  const h = hists[active];
  const [u, r] = [h?.undoCount ?? 0, h?.redoCount ?? 0];
  undoBtn.disabled = !u;
  redoBtn.disabled = !r;
  undoBtn.title = `元に戻す (Ctrl+Z)${u ? ` ・ このタブの戻せる操作 ${u} 件` : ''}`;
  redoBtn.title = `やり直す (Ctrl+Y / Ctrl+Shift+Z)${r ? ` ・ このタブのやり直せる操作 ${r} 件` : ''}`;
}

// 履歴の内容で、開いているタブの名前・図と、テーブル一覧・保存状態を置き換えて描き直す
function restoreTab(doc: TabDoc) {
  setSchema(doc.schema);
  queries[active] = { name: doc.name, state: doc.state };
  state = doc.state;
  renamingTab = -1;
  customSchema = doc.meta.custom;
  sampleEdited = doc.meta.sampleEdited;
  saveSchema();
  distinct.checked = state.distinct;
  limit.value = state.limit;
  (document.activeElement as HTMLElement | null)?.blur?.(); // 描き直しで消える入力欄にフォーカスを残さない
  renderAll(); // 内容は履歴と同じなので、ここでの save() は新しい履歴を作らない(localStorage への保存だけ)
}
function undo() { const d = hists[active].undo(); if (d) restoreTab(d); }
function redo() { const d = hists[active].redo(); if (d) restoreTab(d); }
undoBtn.addEventListener('click', undo);
redoBtn.addEventListener('click', redo);

document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const k = e.key.toLowerCase();
  const isUndo = k === 'z' && !e.shiftKey;
  const isRedo = k === 'y' || (k === 'z' && e.shiftKey);
  if (!isUndo && !isRedo) return;
  if (document.querySelector('dialog[open]')) return; // 各ダイアログの入力欄は、ブラウザ標準の取り消しに任せる
  const t = e.target as HTMLElement;
  const typing = t.matches?.('input:not([type=checkbox]):not([type=button]), textarea, select, [contenteditable]');
  // 図に紐づく入力欄(グリッド・付箋・SQL パネルの設定)は図の履歴で戻す。絞り込み欄などはブラウザ標準のまま
  if (typing && !t.closest('#grid-wrap, #canvas, #sql-pane')) return;
  e.preventDefault();
  if (isUndo) undo(); else redo();
});
updateUndoUi();
syncModeUi();
renderAll();


// ---------- スプリットバー ----------
// 左の「テーブル一覧」の幅と、下の「SQL・仕様タブ」の高さをドラッグ(または矢印キー)で変える。
// 値は UI 設定として保存し、ダブルクリックで既定に戻す。
const SIDE = { def: 240, min: 160, max: 520 };
const SQLH = { min: 90 };
const appEl = $<HTMLElement>('#app');
const mainEl = $<HTMLElement>('main');
const splitSide = $<HTMLElement>('#split-side');
const splitSql = $<HTMLElement>('#split-sql');
const isNarrow = () => window.matchMedia('(max-width: 760px)').matches;
const clampSide = (w: number) => Math.round(Math.min(Math.min(SIDE.max, window.innerWidth - 320), Math.max(SIDE.min, w)));
const clampSql = (h: number) => Math.round(Math.min(Math.max(SQLH.min, mainEl.clientHeight - 260), Math.max(SQLH.min, h)));

function applySplits() {
  if (sideW) appEl.style.setProperty('--side-w', `${clampSide(sideW)}px`); else appEl.style.removeProperty('--side-w');
  if (sqlH && !isNarrow()) sqlWrap.style.setProperty('--sql-h', `${clampSql(sqlH)}px`); else sqlWrap.style.removeProperty('--sql-h');
  splitSide.setAttribute('aria-valuenow', String(sideW ? clampSide(sideW) : SIDE.def));
  splitSql.setAttribute('aria-valuenow', String(sqlH ? clampSql(sqlH) : sqlWrap.offsetHeight));
}

function bindSplit(el: HTMLElement, axis: 'v' | 'h', get: () => number, set: (n: number) => void, reset: () => void) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = axis === 'v' ? e.clientX : e.clientY;
    const base = get();
    el.setPointerCapture(e.pointerId);
    el.classList.add('drag');
    document.body.classList.add('splitting', axis === 'v' ? 'sv' : 'sh');
    const move = (ev: PointerEvent) => {
      // 縦バーは右へ、横バー(下のパネルの上端)は上へ動かすと大きくなる
      set(axis === 'v' ? base + (ev.clientX - start) : base - (ev.clientY - start));
      applySplits();
    };
    const up = () => {
      el.classList.remove('drag');
      document.body.classList.remove('splitting', 'sv', 'sh');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      saveUi();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
  el.addEventListener('dblclick', () => { reset(); applySplits(); saveUi(); });
  el.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 48 : 16;
    const dir = axis === 'v' ? { ArrowLeft: -1, ArrowRight: 1 }[e.key] : { ArrowUp: 1, ArrowDown: -1 }[e.key];
    if (dir === undefined) return;
    e.preventDefault();
    set(get() + dir * step);
    applySplits();
    saveUi();
  });
}

bindSplit(splitSide, 'v', () => (sideW ? clampSide(sideW) : SIDE.def), (n) => { sideW = clampSide(n); }, () => { sideW = 0; });
bindSplit(splitSql, 'h', () => (sqlH ? clampSql(sqlH) : sqlWrap.offsetHeight), (n) => { sqlH = clampSql(n); }, () => { sqlH = 0; });
window.addEventListener('resize', applySplits);
applySplits();
