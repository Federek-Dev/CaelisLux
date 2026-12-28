/**
 * Moving the rows of a list with the mouse. Everything that can be moved this way also needs a way without it.
 *
 * `canDrag(row)` tells which rows can be moved. `drop(row, before)` gets the row and the one that is now below it, or null
 * at the end. The rows themselves move once the list is drawn again.
 */
export function makeSortable(list, { canDrag, drop }) {
  let held = null; // { row, y, moving, before } while the button is down

  const rows = () => [...list.children];
  const unmark = () => { for (const row of rows()) row.classList.remove('drop-above', 'drop-below', 'dragged'); };
  function letGo() {
    held = null;
    unmark();
    document.body.classList.remove('dragging-row');
  }

  list.addEventListener('pointerdown', (event) => {
    const row = event.target.closest('li');
    if (event.button !== 0 || event.pointerType === 'touch' || row?.parentElement !== list || !canDrag(row) || event.target.closest('[data-no-drag]')) return;
    held = { row, y: event.clientY, moving: false, before: null };
  });
  document.addEventListener('pointermove', (event) => {
    if (!held) return;
    if (!held.row.isConnected || !event.buttons) return letGo();
    if (!held.moving && Math.abs(event.clientY - held.y) < 6) return;
    held.moving = true;
    document.body.classList.add('dragging-row');
    const area = list.parentElement.getBoundingClientRect();
    if (event.clientY < area.top + 24) list.parentElement.scrollBy(0, -10);
    else if (event.clientY > area.bottom - 24) list.parentElement.scrollBy(0, 10);
    const all = rows();
    held.before = all.find((row) => { const box = row.getBoundingClientRect(); return event.clientY < box.top + box.height / 2; }) ?? null;
    unmark();
    held.row.classList.add('dragged');
    if (held.before) held.before.classList.add('drop-above');
    else all.at(-1).classList.add('drop-below');
  });
  document.addEventListener('pointerup', () => {
    if (!held) return;
    const { row, moving, before } = held;
    letGo();
    if (!moving) return;
    // The browser counts this as a click on the row if the pointer is still on it.
    const swallow = (event) => { event.preventDefault(); event.stopPropagation(); };
    list.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => list.removeEventListener('click', swallow, { capture: true }));
    if (row.isConnected && before !== row) drop(row, before);
  });
  document.addEventListener('pointercancel', letGo);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !held?.moving) return;
    event.preventDefault();
    event.stopPropagation();
    letGo();
  }, true);
}
