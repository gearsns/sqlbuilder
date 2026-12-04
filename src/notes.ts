// 付箋(仕様書向けの補足メモ)。キャンバス上に自由に置け、図の書き出しにも載る。
// 色は style.css の .c-y / .c-p / .c-b / .c-g と揃えてある。
export type NoteColor = 'y' | 'p' | 'b' | 'g';
export interface Note { x: number; y: number; w: number; h: number; color: NoteColor; text: string }

export const NOTE_COLORS: NoteColor[] = ['y', 'p', 'b', 'g'];
export const NOTE_COLOR_JA: Record<NoteColor, string> = { y: '黄', p: 'ピンク', b: '青', g: '緑' };

export const NOTE_DEFAULT = { w: 200, h: 110 };
export const NOTE_MIN = { w: 120, h: 60 };
export const NOTE_MAX = { w: 600, h: 600 };
export const NOTE_MAX_TEXT = 2000;

// bg=付箋の地 / head=上の帯 / bd=枠線 / fg=文字
export const NOTE_PALETTE: Record<NoteColor, { bg: string; head: string; bd: string; fg: string }> = {
  y: { bg: '#fff3a8', head: '#f2df70', bd: '#d9c24a', fg: '#4a3d00' },
  p: { bg: '#ffd9e2', head: '#f7b3c4', bd: '#e08fa5', fg: '#6b1d34' },
  b: { bg: '#d6ebff', head: '#a9d1f5', bd: '#7db4e0', fg: '#1b3f63' },
  g: { bg: '#dcf3d2', head: '#b0e09f', bd: '#86c274', fg: '#24521a' },
};
