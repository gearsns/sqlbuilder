import { condText, type Field } from './sql';

// 黄=WHERE(行の絞り込み) / 赤=HAVING(集計後の絞り込み) / 紫=集計 / 青=並べ替え / 緑=グループ化
export type BadgeKind = 'w' | 'h' | 'a' | 's' | 'g';
export interface Badge { cls: BadgeKind; text: string; tip: string }

export const AGG_JA: Record<string, string> = { COUNT: 'カウント', SUM: '合計', AVG: '平均', MIN: '最小', MAX: '最大' };

// 1つの列に紐づくグリッド設定(fs)を、列の下に並べる小さなタグの仕様に変換する。
// 画面(main.ts)と図の書き出し(export.ts)で同じ結果になるよう、ここに一本化している。
// nm: 列名の表示用の変換(論理名モードの図で、条件タグの列名も論理名にそろえる)。省略すると物理名のまま
export function badgeSpecs(fs: Field[], hasAgg: boolean, nm: (col: string) => string = (c) => c): Badge[] {
  const out: Badge[] = [];
  for (const f of fs) {
    const c = f.criteria.trim();
    const e = f.col === '*' ? '*' : nm(f.col);
    if (f.agg) {
      out.push({ cls: 'a', text: `${f.agg}${f.col === '*' ? '(*)' : ''}`, tip: `${AGG_JA[f.agg]}(${e})を出力` });
      if (c) out.push({ cls: 'h', text: `HAVING ${condText(c)}`, tip: `集計後の絞り込み: ${f.agg}(${e}) ${condText(c)}` });
    } else {
      if (c) out.push({ cls: 'w', text: `${e} ${condText(c)}`, tip: `行の絞り込み (WHERE): ${e} ${condText(c)}` });
      if (hasAgg && f.show) out.push({ cls: 'g', text: 'GROUP BY', tip: 'この列ごとにまとめて集計' });
    }
    if (f.sort) out.push({ cls: 's', text: f.sort === 'ASC' ? '↑ 昇順' : '↓ 降順', tip: `並べ替え: ${f.sort === 'ASC' ? '昇順' : '降順'}` });
  }
  return out;
}
