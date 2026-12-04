// ここを書き換えると、自分のスキーマでクエリを組み立てられます。
// type が空文字なら「型未定」(下書きテーブルのみ)。
// label は論理名(日本語名)。仕様書や図の表示用で、SQL には一切使わない。無ければ未設定
export interface Column { name: string; type: string; pk?: boolean; label?: string }
// draft=true は実DBにまだ無い下書きテーブル(State.drafts にだけ入り、この schema には入らない)
// schema は DDL の "sales.orders" の sales 部分。サイドバーのツリー表示にだけ使い、SQL や図には出さない
// label はテーブルの論理名(例: 顧客)
export interface TableDef { name: string; columns: Column[]; draft?: boolean; schema?: string; label?: string }

export const SAMPLE_SCHEMA: TableDef[] = [
  { name: 'customers', label: '顧客', columns: [
    { name: 'id', type: 'INTEGER', pk: true, label: '顧客ID' },
    { name: 'name', type: 'TEXT', label: '顧客名' },
    { name: 'email', type: 'TEXT', label: 'メールアドレス' },
    { name: 'city', type: 'TEXT', label: '都市' },
    { name: 'created_at', type: 'DATE', label: '登録日' },
  ] },
  { name: 'orders', label: '注文', columns: [
    { name: 'id', type: 'INTEGER', pk: true, label: '注文ID' },
    { name: 'customer_id', type: 'INTEGER', label: '顧客ID' },
    { name: 'ordered_at', type: 'DATE', label: '注文日' },
    { name: 'status', type: 'TEXT', label: '注文状況' },
    { name: 'total', type: 'REAL', label: '合計金額' },
  ] },
  { name: 'order_items', label: '注文明細', columns: [
    { name: 'id', type: 'INTEGER', pk: true, label: '明細ID' },
    { name: 'order_id', type: 'INTEGER', label: '注文ID' },
    { name: 'product_id', type: 'INTEGER', label: '商品ID' },
    { name: 'quantity', type: 'INTEGER', label: '数量' },
    { name: 'unit_price', type: 'REAL', label: '単価' },
  ] },
  { name: 'products', label: '商品', columns: [
    { name: 'id', type: 'INTEGER', pk: true, label: '商品ID' },
    { name: 'name', type: 'TEXT', label: '商品名' },
    { name: 'category', type: 'TEXT', label: 'カテゴリ' },
    { name: 'price', type: 'REAL', label: '価格' },
  ] },
];

// 論理名を編集しても元のサンプルが書き換わらないよう、使うときは複製を渡す
export const sampleSchema = (): TableDef[] => JSON.parse(JSON.stringify(SAMPLE_SCHEMA));

// 画面が参照するスキーマ。DDL の読み込みで中身を入れ替える(配列そのものは同じなので、import 先からも最新が見える)
export const schema: TableDef[] = sampleSchema();
export function setSchema(defs: TableDef[]) {
  schema.splice(0, schema.length, ...defs);
}
