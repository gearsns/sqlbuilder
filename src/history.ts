// undo / redo の履歴。画面(DOM)には触れない純粋な処理。
//  - 全体のコピーではなく「前回との差分(パッチ)」だけを積むので、何千回操作してもメモリはほとんど増えない。
//    そのため回数の上限は設けていない(HISTORY_LIMIT で上限を付けることもできる)。
//  - 差分は「set(値の置き換え / 追加 / 削除)」と「splice(配列の一部の差し替え)」の2種類。
//    どちらも元の値と新しい値の両方を持つので、同じパッチを逆向きにも適用できる(= undo / redo)。
//  - 画面側は、状態が変わるたびに record() を呼ぶだけでよい(何が変わったかは自動で見つける)。

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Path = (string | number)[];
export type Op =
  | { t: 'set'; path: Path; old: Json | undefined; next: Json | undefined } // undefined は「キーが無い」
  | { t: 'splice'; path: Path; at: number; removed: Json[]; added: Json[] };

// 履歴の最大件数。Infinity なら無制限(差分なので軽い)
export const HISTORY_LIMIT = Infinity;
// 入力中の細かい変更を1回の undo にまとめる時間(ミリ秒)
export const COALESCE_MS = 1500;

const isObj = (v: unknown): v is { [k: string]: Json } => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

export function equal(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => equal(a[k], b[k]));
  }
  return false;
}

// a → b の差分を out に積む
function diffInto(a: Json | undefined, b: Json | undefined, path: Path, out: Op[]) {
  if (a === b) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    // 先頭と末尾で同じ部分を飛ばし、食い違う真ん中だけを見る
    const n = Math.min(a.length, b.length);
    let p = 0;
    while (p < n && equal(a[p], b[p])) p++;
    let s = 0;
    while (s < n - p && equal(a[a.length - 1 - s], b[b.length - 1 - s])) s++;
    const ma = a.length - p - s;
    const mb = b.length - p - s;
    if (ma === mb) for (let i = 0; i < ma; i++) diffInto(a[p + i], b[p + i], [...path, p + i], out);
    else out.push({ t: 'splice', path, at: p, removed: a.slice(p, p + ma), added: b.slice(p, p + mb) });
    return;
  }
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffInto(a[k], b[k], [...path, k], out);
    return;
  }
  if (!equal(a, b)) out.push({ t: 'set', path, old: a, next: b });
}

export const diff = (a: Json, b: Json): Op[] => {
  const out: Op[] = [];
  diffInto(a, b, [], out);
  return out;
};

// パッチを doc に(その場で)適用する。back=true で逆向き(undo)
export function applyOps(doc: Json, ops: Op[], back: boolean) {
  const walk = (path: Path) => path.reduce<any>((cur, k) => cur[k], doc); // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const op of back ? [...ops].reverse() : ops) {
    if (op.t === 'set') {
      const parent = walk(op.path.slice(0, -1));
      const key = op.path[op.path.length - 1];
      const v = back ? op.old : op.next;
      if (v === undefined) delete parent[key];
      else parent[key] = clone(v);
    } else {
      const [rm, add] = back ? [op.added, op.removed] : [op.removed, op.added];
      walk(op.path).splice(op.at, rm.length, ...add.map(clone));
    }
  }
}

interface Entry { ops: Op[]; typing: boolean; time: number }

const sameShape = (a: Op[], b: Op[]) =>
  a.length === b.length && a.every((o, i) => o.t === 'set' && b[i].t === 'set' && JSON.stringify(o.path) === JSON.stringify(b[i].path));

export class History<D extends object> {
  private base: D; // 最後に記録した時点の内容(差分を取る基準)
  private undos: Entry[] = [];
  private redos: Entry[] = [];
  private sealed = false; // undo / redo の直後は、前の入力とまとめない

  constructor(initial: D, private onChange: () => void = () => {}) {
    this.base = clone(initial);
  }

  // 履歴は残したまま、差分の基準(base)だけを直接書き換える。
  // 他のタブでテーブル一覧(schema)が変わったときに、その変更がこの履歴の差分として紛れ込まないようにするためのもの
  rebase(fn: (base: D) => void) { fn(this.base); }

  get undoCount() { return this.undos.length; }
  get redoCount() { return this.redos.length; }

  // 現在の内容 cur を記録する。変化が無ければ何もしない(= 何度呼んでもよい)。
  // typing=true は文字入力など。続けて同じ項目を変えている間は、1回の undo にまとめる
  record(cur: D, typing = false, now = Date.now()): boolean {
    const ops = diff(this.base as unknown as Json, cur as unknown as Json);
    if (!ops.length) return false;
    applyOps(this.base as unknown as Json, ops, false);
    const top = this.undos[this.undos.length - 1];
    if (typing && !this.sealed && top?.typing && now - top.time < COALESCE_MS && sameShape(top.ops, ops)) {
      top.ops.forEach((o, i) => { (o as Extract<Op, { t: 'set' }>).next = (ops[i] as Extract<Op, { t: 'set' }>).next; });
      top.time = now;
      if (top.ops.every((o) => o.t === 'set' && equal(o.old, o.next))) this.undos.pop(); // 打ち消し合って元に戻った
    } else {
      this.undos.push({ ops, typing, time: now });
      if (this.undos.length > HISTORY_LIMIT) this.undos.shift();
    }
    this.redos = [];
    this.sealed = false;
    this.onChange();
    return true;
  }

  // 1つ前に戻した内容を返す(戻せなければ null)
  undo(): D | null {
    const e = this.undos.pop();
    if (!e) return null;
    applyOps(this.base as unknown as Json, e.ops, true);
    this.redos.push(e);
    this.sealed = true;
    this.onChange();
    return clone(this.base);
  }

  redo(): D | null {
    const e = this.redos.pop();
    if (!e) return null;
    applyOps(this.base as unknown as Json, e.ops, false);
    this.undos.push(e);
    this.sealed = true;
    this.onChange();
    return clone(this.base);
  }
}
