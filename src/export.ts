import type { TableDef } from './schema';
import { typeLabel } from './drafts';
import { planJoins, usedCols, type JoinType, type State } from './sql';
import { badgeSpecs, type BadgeKind } from './badges';
import { shownName, type NameMode } from './labels';
import { NOTE_PALETTE, type NoteColor } from './notes';

/* ============================================================
 * 図の書き出し(SVG / draw.io)
 *   1. layoutDiagram: State → 座標つきのレイアウト(DOM は一切読まない)
 *   2. toSvg / toDrawio: 同じレイアウトから各形式の文字列を生成
 * 色は style.css と揃えてある。
 * ============================================================ */

const C = {
  draft: '#5b6675', accent: '#8c2f39', accentSoft: '#f3e3e5', line: '#c9d0d8', ink: '#1c2430', mute: '#6a7686', link: '#1f6f8b',
  warn: '#e0a800', warnBg: '#ffd666', warnInk: '#5c3d00',
};
const PILL: Record<BadgeKind, { bg: string; fg: string; bd: string }> = {
  w: { bg: '#fff4d6', fg: '#7a4e00', bd: '#e9c46a' },
  h: { bg: '#ffe5e1', fg: '#9b2a1e', bd: '#ee9f96' },
  a: { bg: '#efe7ff', fg: '#532c9e', bd: '#c4aef0' },
  s: { bg: '#e6eef6', fg: '#2f4a66', bd: '#aac0d6' },
  g: { bg: '#def3ea', fg: '#17614a', bd: '#93d0b9' },
};
const FONT = "'Yu Gothic UI','Hiragino Sans',Meiryo,'Noto Sans JP',sans-serif";

// 寸法(style.css の見た目に近い値)
export const W = 190; // 既定のテーブル幅(Placed.w が無いとき)
const HEAD = 26;
const ROW = 23;
const PILL_H = 17;
const PILL_GAP = 3;
const PAD_L = 14;
const PAD_R = 10;
const MARGIN = 24;
// 付箋(style.css の .note と同じ寸法)
const NHEAD = 18;
const NOTE_FS = 12;
const NOTE_LH = 17;
const NOTE_PX = 8;
const NOTE_PT = 4;
const NOTE_PB = 8;

/* ---------- 文字幅の概算(全角=1em / 半角≒0.57em) ---------- */
const isWide = (ch: string) =>
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u25bd\u2191\u2193]/.test(ch);
export const textW = (s: string, size: number, bold = false) =>
  [...s].reduce((a, ch) => a + (isWide(ch) ? size : size * (bold ? 0.62 : 0.57)), 0);
function fit(s: string, size: number, maxW: number, bold = false) {
  if (textW(s, size, bold) <= maxW) return s;
  let out = '';
  for (const ch of s) {
    if (textW(`${out}${ch}…`, size, bold) > maxW) break;
    out += ch;
  }
  return `${out}…`;
}

// 付箋の本文を、指定幅に収まるよう折り返す(改行は尊重。英単語は空白で折る)
function wrapText(text: string, size: number, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const ch of para) {
      if (line && textW(line + ch, size) > maxW) {
        const sp = line.lastIndexOf(' ');
        if (ch !== ' ' && !isWide(ch) && sp > 0) {
          out.push(line.slice(0, sp));
          line = line.slice(sp + 1) + ch;
        } else {
          out.push(line);
          line = ch === ' ' ? '' : ch;
        }
      } else line += ch;
    }
    out.push(line);
  }
  return out;
}

/* ---------- レイアウト ---------- */
export interface Pill { kind: BadgeKind; text: string; x: number; y: number; w: number }
export interface RowBox { col: string; name: string; type: string; pk: boolean; all: boolean; sel: boolean; y: number; pills: Pill[] }
export interface TableBox {
  alias: string; table: string; title: string; draft: boolean; x: number; y: number; w: number; h: number;
  filters: number; isBase: boolean; pinned: boolean; rows: RowBox[];
  more: { y: number; n: number } | null; // 隠した列があるときの「… 他N列」の行
}
export interface LinkShape {
  path: string; mx: number; my: number; type: JoinType; marker: 'start' | 'end' | '';
  srcBox: number; srcCol: string; tgtBox: number; tgtCol: string;
}
export interface Legend {
  pills: Pill[]; bars: { x: number; y: number }[]; texts: { x: number; y: number; text: string; size: number }[];
}
export interface NoteBox { x: number; y: number; w: number; h: number; color: NoteColor; text: string; lines: string[] }
export interface Layout { width: number; height: number; boxes: TableBox[]; links: LinkShape[]; notes: NoteBox[]; legend: Legend | null }

// names: 'logical' のとき、テーブル名・列名・条件タグの列名を論理名で描く(未設定のものは物理名のまま)。
// 結合の座標・仕様はどちらでも同じ(内部では常に物理名で扱う)
export function layoutDiagram(s: State, schema: TableDef[], o: { legend: boolean; names?: NameMode }): Layout {
  const mode: NameMode = o.names ?? 'physical';
  const hasAgg = s.fields.some((f) => f.agg);
  const base = planJoins(s).base;

  const boxes: TableBox[] = s.tables.map((p) => {
    const def = schema.find((t) => t.name === p.table)!;
    const bw = p.w ?? W;
    const mine = s.fields.filter((f) => f.table === p.alias);
    const used = usedCols(s, p.alias);
    const all: { name: string; type: string; pk?: boolean; label?: string }[] = [{ name: '*', type: '', pk: false }, ...def.columns];
    const nm = (col: string) => shownName(def.columns.find((c) => c.name === col) ?? { name: col }, mode);
    const cols = p.compact ? all.filter((c) => used.has(c.name)) : all;
    const hidden = p.compact ? def.columns.filter((c) => !used.has(c.name)).length : 0;
    let y = HEAD + 2;
    const rows = cols.map((c): RowBox => {
      const fs = mine.filter((f) => f.col === c.name);
      const row: RowBox = { col: c.name, name: shownName(c, mode), type: c.name === '*' ? '' : typeLabel(c), pk: !!c.pk, all: c.name === '*', sel: fs.some((f) => f.show), y, pills: [] };
      y += ROW;
      const specs = badgeSpecs(fs, hasAgg, nm);
      if (specs.length) {
        let x = PAD_L;
        let line = 0;
        for (const b of specs) {
          const text = fit(b.text, 10, bw - PAD_L - PAD_R - 12, true);
          const w = textW(text, 10, true) + 12;
          if (x > PAD_L && x + w > bw - PAD_R) { x = PAD_L; line++; }
          row.pills.push({ kind: b.cls, text, x, y: y + line * (PILL_H + PILL_GAP), w });
          x += w + 3;
        }
        y += (line + 1) * PILL_H + line * PILL_GAP + 3;
      }
      return row;
    });
    const more = hidden ? { y, n: hidden } : null;
    if (more) y += ROW;
    // 物理名: 「別名 (テーブル名)」/ 論理名: 「論理名 (別名)」。別名が無ければどちらも名前だけ
    const title = mode === 'logical'
      ? (p.alias === p.table ? shownName(def, mode) : `${shownName(def, mode)} (${p.alias})`)
      : (p.alias === p.table ? p.alias : `${p.alias} (${p.table})`);
    return {
      alias: p.alias, table: p.table, title, draft: !!def.draft, x: p.x, y: p.y, w: bw, h: y + 3, more,
      filters: mine.filter((f) => f.criteria.trim()).length,
      isBase: p.alias === base, pinned: s.base === p.alias, rows,
    };
  });

  // 付箋: 本文が空のものは図に載せない。文字が収まるよう、高さは必要なら画面より広げる
  const notes: NoteBox[] = s.notes
    .filter((n) => n.text.trim())
    .map((n) => {
      const text = n.text.replace(/\r/g, '').replace(/\s+$/, '');
      const lines = wrapText(text, NOTE_FS, n.w - NOTE_PX * 2 - 2);
      const need = NHEAD + NOTE_PT + lines.length * NOTE_LH + NOTE_PB;
      return { x: n.x, y: n.y, w: n.w, h: Math.max(n.h, need), color: n.color, text, lines };
    });

  // 余白つきで左上に寄せる
  const minX = Math.min(...boxes.map((b) => b.x), ...notes.map((b) => b.x));
  const minY = Math.min(...boxes.map((b) => b.y), ...notes.map((b) => b.y));
  for (const b of [...boxes, ...notes]) { b.x += MARGIN - minX; b.y += MARGIN - minY; }
  let width = Math.max(...boxes.map((b) => b.x + b.w), ...notes.map((b) => b.x + b.w)) + MARGIN;
  let height = Math.max(...boxes.map((b) => b.y + b.h), ...notes.map((b) => b.y + b.h)) + MARGIN;

  // 結合線(曲線の形は main.ts の drawLinks と同じ)
  const idx = new Map(boxes.map((b, i) => [b.alias, i]));
  const anchor = (bi: number, col: string) => {
    const b = boxes[bi];
    const r = b.rows.find((r) => r.col === col);
    return r ? { l: b.x, r: b.x + b.w, y: b.y + r.y + ROW / 2 } : null;
  };
  const links: LinkShape[] = [];
  let maxLinkX = 0;
  for (const j of s.joins) {
    const bi = idx.get(j.lt);
    const bj = idx.get(j.rt);
    if (bi === undefined || bj === undefined) continue;
    const a = anchor(bi, j.lc);
    const b = anchor(bj, j.rc);
    if (!a || !b) continue;
    let x1: number, x2: number, d1: number, d2: number;
    if (a.r < b.l) { x1 = a.r; x2 = b.l; d1 = 1; d2 = -1; }
    else if (b.r < a.l) { x1 = a.l; x2 = b.r; d1 = -1; d2 = 1; }
    else { x1 = a.r; x2 = b.r; d1 = 1; d2 = 1; }
    const k = 40;
    const mx = (x1 + x2) / 2 + (d1 === d2 ? 30 : 0);
    maxLinkX = Math.max(maxLinkX, x1 + d1 * k, x2 + d2 * k, mx + 26);
    links.push({
      path: `M${x1},${a.y} C${x1 + d1 * k},${a.y} ${x2 + d2 * k},${b.y} ${x2},${b.y}`,
      mx, my: (a.y + b.y) / 2, type: j.type,
      marker: j.type === 'LEFT' ? 'end' : j.type === 'RIGHT' ? 'start' : '',
      srcBox: bi, srcCol: j.lc, tgtBox: bj, tgtCol: j.rc,
    });
  }
  width = Math.max(width, maxLinkX + MARGIN);

  // 凡例(図の下に並べる)
  let legend: Legend | null = null;
  if (o.legend) {
    legend = { pills: [], bars: [], texts: [] };
    const note = `結合線の矢印は「全行を残す側 → 一致した行だけの側」(INNER は矢印なし)`;
    let y = height;
    legend.texts.push({ x: MARGIN, y: y + 12, text: note, size: 11 });
    let right = MARGIN + textW(note, 11) + MARGIN;
    y += 24;
    const items: { kind: BadgeKind | 'bar'; sample: string; label: string }[] = [
      { kind: 'bar', sample: '', label: '出力する列' },
      { kind: 'w', sample: "= 'x'", label: '行の絞り込み(WHERE)' },
      { kind: 'h', sample: 'HAVING', label: '集計後の絞り込み' },
      { kind: 'a', sample: 'SUM', label: '集計' },
      { kind: 'g', sample: 'GROUP BY', label: 'グループ化' },
      { kind: 's', sample: '↑ 昇順', label: '並べ替え' },
    ];
    const limit = Math.max(width, 560) - MARGIN;
    let x = MARGIN;
    for (const it of items) {
      const sw = it.kind === 'bar' ? 3 : textW(it.sample, 10, true) + 12;
      const total = sw + 6 + textW(it.label, 11);
      if (x > MARGIN && x + total > limit) { x = MARGIN; y += PILL_H + 8; }
      if (it.kind === 'bar') legend.bars.push({ x, y: y + 2 });
      else legend.pills.push({ kind: it.kind, text: it.sample, x, y, w: sw });
      legend.texts.push({ x: x + sw + 6, y: y + 12.5, text: it.label, size: 11 });
      x += total + 20;
      right = Math.max(right, x - 20 + MARGIN);
    }
    height = y + PILL_H + MARGIN;
    width = Math.max(width, right);
  }
  return { width: Math.ceil(width), height: Math.ceil(height), boxes, links, notes, legend };
}

/* ---------- SVG ---------- */
const X = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n = (v: number) => Math.round(v * 10) / 10;

function titleOf(b: TableBox) {
  const full = b.title;
  const maxW = b.w - 10 - (b.isBase ? 42 : 6);
  return fit(full, 13, maxW, true);
}

export function toSvg(L: Layout): string {
  const o: string[] = [];
  const pill = (p: Pill, ox = 0, oy = 0) => {
    const c = PILL[p.kind];
    const x = ox + p.x;
    const y = oy + p.y;
    return `<rect x="${n(x + 0.5)}" y="${n(y + 0.5)}" width="${n(p.w - 1)}" height="${PILL_H - 1}" rx="8" fill="${c.bg}" stroke="${c.bd}"/>` +
      `<text x="${n(x + p.w / 2)}" y="${n(y + 12)}" font-size="10" text-anchor="middle" fill="${c.fg}">${X(p.text)}</text>`;
  };

  o.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${L.width}" height="${L.height}" viewBox="0 0 ${L.width} ${L.height}" font-family="${FONT}">`);
  o.push(`<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${C.link}"/></marker></defs>`);
  o.push(`<rect width="${L.width}" height="${L.height}" fill="#ffffff"/>`);

  // 結合線(テーブルの下に敷く)
  for (const l of L.links) {
    const m = l.marker === 'end' ? ' marker-end="url(#arr)"' : l.marker === 'start' ? ' marker-start="url(#arr)"' : '';
    o.push(`<path d="${l.path}" fill="none" stroke="${C.link}" stroke-width="2"${m}/>`);
  }

  for (const b of L.boxes) {
    const { x, y } = b;
    o.push(`<g data-table="${X(b.alias)}">`);
    o.push(`<rect x="${n(x)}" y="${n(y)}" width="${b.w}" height="${b.h}" rx="4" fill="#ffffff" stroke="${b.filters ? C.warn : C.line}" stroke-width="${b.filters ? 2 : 1}"/>`);
    o.push(`<path d="M${x},${y + HEAD} V${y + 4} Q${x},${y} ${x + 4},${y} H${x + b.w - 4} Q${x + b.w},${y} ${x + b.w},${y + 4} V${y + HEAD} Z" fill="${C.accent}"/>`);
    const title = titleOf(b);
    o.push(`<text x="${x + 10}" y="${y + 17.5}" font-size="13" font-weight="700" fill="#ffffff">${X(title)}</text>`);
    if (b.isBase) {
      const fx = x + b.w - 6 - 34;
      o.push(b.pinned
        ? `<rect x="${fx}" y="${y + 5.5}" width="34" height="15" rx="3" fill="#ffffff"/><text x="${fx + 17}" y="${y + 16}" font-size="10" font-weight="700" text-anchor="middle" fill="${C.accent}">FROM</text>`
        : `<rect x="${fx + 0.5}" y="${y + 6}" width="33" height="14" rx="3" fill="none" stroke="#ffffff" stroke-opacity=".8"/><text x="${fx + 17}" y="${y + 16}" font-size="10" font-weight="700" text-anchor="middle" fill="#ffffff">FROM</text>`);
    }
    for (const r of b.rows) {
      const ry = y + r.y;
      if (r.sel) o.push(`<rect x="${x}" y="${ry}" width="3" height="${ROW}" fill="${C.accent}"/>`);
      const inner = b.w - 20;
      const typeFull = r.type;
      const typeMax = Math.min(textW(typeFull, 11), inner * 0.45);
      const typeTxt = typeFull ? fit(typeFull, 11, typeMax) : '';
      const typeW = typeTxt ? textW(typeTxt, 11) + 8 : 0;
      const nameTxt = fit(r.name, 13, inner - typeW, r.pk);
      o.push(`<text x="${x + 10}" y="${n(ry + ROW / 2 + 4.5)}" font-size="13"${r.pk ? ' font-weight="700"' : ''} fill="${r.all ? C.mute : C.ink}">${X(nameTxt)}</text>`);
      if (typeTxt) o.push(`<text x="${x + b.w - 10}" y="${n(ry + ROW / 2 + 4)}" font-size="11" text-anchor="end" fill="${C.mute}">${X(typeTxt)}</text>`);
      for (const p of r.pills) o.push(pill(p, x, y));
    }
    if (b.more) o.push(`<text x="${x + 10}" y="${n(y + b.more.y + ROW / 2 + 4)}" font-size="11" fill="${C.mute}">… 他${b.more.n}列</text>`);
    o.push('</g>');
  }

  // 結合方法のラベル(最前面)
  for (const l of L.links) {
    o.push(`<rect x="${n(l.mx - 26)}" y="${n(l.my - 9)}" width="52" height="18" rx="9" fill="#ffffff" stroke="${C.link}"/>` +
      `<text x="${n(l.mx)}" y="${n(l.my + 4)}" font-size="10" font-weight="600" text-anchor="middle" fill="${C.link}">${l.type}</text>`);
  }

  // 付箋(最前面。画面と同じく表の上に重ねる)
  for (const nb of L.notes) {
    const c = NOTE_PALETTE[nb.color];
    o.push(`<g data-note="1"><rect x="${n(nb.x + 0.5)}" y="${n(nb.y + 0.5)}" width="${n(nb.w - 1)}" height="${n(nb.h - 1)}" rx="2" fill="${c.bg}" stroke="${c.bd}"/>` +
      `<rect x="${n(nb.x + 1)}" y="${n(nb.y + 1)}" width="${n(nb.w - 2)}" height="${NHEAD - 1}" fill="${c.head}"/>`);
    nb.lines.forEach((ln, i) => {
      if (ln.trim()) o.push(`<text x="${n(nb.x + NOTE_PX)}" y="${n(nb.y + NHEAD + NOTE_PT + i * NOTE_LH + 13)}" font-size="${NOTE_FS}" fill="${c.fg}" xml:space="preserve">${X(ln)}</text>`);
    });
    o.push('</g>');
  }

  if (L.legend) {
    for (const b of L.legend.bars) o.push(`<rect x="${b.x}" y="${b.y}" width="3" height="13" fill="${C.accent}"/>`);
    for (const p of L.legend.pills) o.push(pill(p));
    for (const t of L.legend.texts) o.push(`<text x="${n(t.x)}" y="${n(t.y)}" font-size="${t.size}" fill="${C.mute}">${X(t.text)}</text>`);
  }
  o.push('</svg>');
  return o.join('\n');
}

/* ---------- draw.io (.drawio) ---------- */
// html=1 のラベルは「HTMLとして解釈 → XML属性」の二重エスケープが必要
const hx = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const lbl = (s: string) => X(hx(s));

export function toDrawio(L: Layout, name = 'クエリデザイン'): string {
  const cells: string[] = [];
  const geo = (x: number, y: number, w: number, h: number) =>
    `<mxGeometry x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" as="geometry"/>`;
  let seq = 0;
  const pillCell = (p: Pill, parent: string, ox = 0, oy = 0) => {
    const c = PILL[p.kind];
    cells.push(
      `<mxCell id="p${seq++}" value="${lbl(p.text)}" style="rounded=1;arcSize=50;html=1;whiteSpace=nowrap;fontSize=10;fontStyle=1;spacing=0;align=center;verticalAlign=middle;connectable=0;fillColor=${c.bg};strokeColor=${c.bd};fontColor=${c.fg};" vertex="1" parent="${parent}">${geo(ox + p.x, oy + p.y, p.w, PILL_H - 1)}</mxCell>`,
    );
  };

  L.boxes.forEach((b, i) => {
    const t = `t${i}`;
    cells.push(
      `<mxCell id="${t}" value="${lbl(titleOf(b))}" style="swimlane;html=1;whiteSpace=nowrap;fontStyle=1;fontSize=13;startSize=${HEAD};align=left;spacingLeft=4;collapsible=0;rounded=0;fillColor=${C.accent};fontColor=#ffffff;swimlaneFillColor=#ffffff;strokeColor=${b.filters ? C.warn : C.line};strokeWidth=${b.filters ? 2 : 1};" vertex="1" parent="1">${geo(b.x, b.y, b.w, b.h)}</mxCell>`,
    );
    if (b.isBase) {
      const style = b.pinned
        ? `fillColor=#ffffff;strokeColor=#ffffff;fontColor=${C.accent};`
        : 'fillColor=none;strokeColor=#ffffff;fontColor=#ffffff;';
      cells.push(`<mxCell id="${t}b" value="FROM" style="rounded=1;arcSize=20;html=1;fontSize=10;fontStyle=1;spacing=0;connectable=0;${style}" vertex="1" parent="${t}">${geo(b.w - 40, 6, 34, 14)}</mxCell>`);
    }
    b.rows.forEach((r, k) => {
      const style = `text;html=1;whiteSpace=nowrap;overflow=hidden;align=left;verticalAlign=middle;spacingLeft=10;strokeColor=none;rotatable=0;fontSize=13;fillColor=${r.sel ? C.accentSoft : 'none'};` +
        `${r.pk ? 'fontStyle=1;' : ''}${r.all ? `fontColor=${C.mute};` : ''}`;
      cells.push(`<mxCell id="${t}r${k}" value="${lbl(r.name)}" style="${style}" vertex="1" parent="${t}">${geo(0, r.y, b.w, ROW)}</mxCell>`);
      if (r.type) {
        cells.push(`<mxCell id="${t}r${k}t" value="${lbl(r.type)}" style="text;html=1;align=right;verticalAlign=middle;spacingRight=10;strokeColor=none;fillColor=none;fontSize=11;fontColor=${C.mute};connectable=0;" vertex="1" parent="${t}">${geo(b.w - 80, r.y, 80, ROW)}</mxCell>`);
      }
      for (const p of r.pills) pillCell(p, t);
    });
    if (b.more) {
      cells.push(`<mxCell id="${t}m" value="${lbl(`… 他${b.more.n}列`)}" style="text;html=1;whiteSpace=nowrap;align=left;verticalAlign=middle;spacingLeft=10;strokeColor=none;fillColor=none;fontSize=11;fontColor=${C.mute};connectable=0;" vertex="1" parent="${t}">${geo(0, b.more.y, b.w, ROW)}</mxCell>`);
    }
  });

  L.links.forEach((l, i) => {
    const si = L.boxes[l.srcBox].rows.findIndex((r) => r.col === l.srcCol);
    const ti = L.boxes[l.tgtBox].rows.findIndex((r) => r.col === l.tgtCol);
    cells.push(
      `<mxCell id="e${i}" value="${l.type}" style="edgeStyle=entityRelationEdgeStyle;html=1;rounded=1;strokeColor=${C.link};strokeWidth=2;fontColor=${C.link};fontStyle=1;fontSize=10;labelBackgroundColor=#ffffff;` +
        `startArrow=${l.marker === 'start' ? 'block' : 'none'};startFill=1;endArrow=${l.marker === 'end' ? 'block' : 'none'};endFill=1;" edge="1" parent="1" source="t${l.srcBox}r${si}" target="t${l.tgtBox}r${ti}"><mxGeometry relative="1" as="geometry"/></mxCell>`,
    );
  });

  // 付箋: draw.io 側で折り返すので、本文はそのまま入れる(改行は <br>)。上の帯は子セルにして一緒に動く
  L.notes.forEach((nb, i) => {
    const c = NOTE_PALETTE[nb.color];
    const value = X(nb.text.split('\n').map(hx).join('<br>'));
    cells.push(
      `<mxCell id="n${i}" value="${value}" style="rounded=0;html=1;whiteSpace=wrap;overflow=hidden;align=left;verticalAlign=top;spacingLeft=${NOTE_PX};spacingRight=${NOTE_PX};spacingTop=${NHEAD + 2};spacingBottom=4;fontSize=${NOTE_FS};fillColor=${c.bg};strokeColor=${c.bd};fontColor=${c.fg};" vertex="1" parent="1">${geo(nb.x, nb.y, nb.w, nb.h)}</mxCell>`,
      `<mxCell id="n${i}h" value="" style="rounded=0;html=1;connectable=0;fillColor=${c.head};strokeColor=none;" vertex="1" parent="n${i}">${geo(0, 0, nb.w, NHEAD)}</mxCell>`,
    );
  });

  if (L.legend) {
    for (const b of L.legend.bars) {
      cells.push(`<mxCell id="p${seq++}" value="" style="rounded=0;fillColor=${C.accent};strokeColor=none;connectable=0;" vertex="1" parent="1">${geo(b.x, b.y, 3, 13)}</mxCell>`);
    }
    for (const p of L.legend.pills) pillCell(p, '1');
    for (const t of L.legend.texts) {
      cells.push(`<mxCell id="p${seq++}" value="${lbl(t.text)}" style="text;html=1;whiteSpace=nowrap;align=left;verticalAlign=middle;strokeColor=none;fillColor=none;spacing=0;fontSize=${t.size};fontColor=${C.mute};" vertex="1" parent="1">${geo(t.x, t.y - 12, textW(t.text, t.size) + 8, 16)}</mxCell>`);
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="app.diagrams.net">
  <diagram id="query-design" name="${X(name)}">
    <mxGraphModel dx="0" dy="0" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" math="0" shadow="0">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        ${cells.join('\n        ')}
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
`;
}
