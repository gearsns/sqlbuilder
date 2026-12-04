// ヘッダーのドロップダウン(ファイル / 書き出し)。項目を押す・外側を押す・Esc で閉じる
const menus = [...document.querySelectorAll<HTMLElement>('.bar .menu')];

function setOpen(m: HTMLElement, on: boolean) {
  m.classList.toggle('open', on);
  m.querySelector('.menu-btn')?.setAttribute('aria-expanded', String(on));
}
function closeAll(except?: HTMLElement) {
  for (const m of menus) if (m !== except) setOpen(m, false);
}

for (const m of menus) {
  m.querySelector('.menu-btn')?.addEventListener('click', () => {
    const on = !m.classList.contains('open');
    closeAll(m);
    setOpen(m, on);
  });
  // 項目(button・リンク)を押したら閉じる。チェックボックスは開いたまま
  m.querySelector('.menu-pop')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button, a')) setOpen(m, false);
  });
}
document.addEventListener('click', (e) => {
  if (!(e.target as HTMLElement).closest('.menu')) closeAll();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeAll();
});
