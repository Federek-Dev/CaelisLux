const STILL = 4; // pixels that the hand may move in a click
const KEYS = { ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowUp: [0, -24], ArrowDown: [0, 24] };
/** The springs of what is moved, as [pull, brake]. In the hand it's a short one, and when it's free it swings a tiny bit. */
const [HELD, FREE] = [[1500, 70], [260, 25]];
const GLIDE = 110; // ms that it goes on as fast as it was thrown
const FARTHEST = 180; // pixels that it glides at most
const STIFF = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * A box on top of the page that can be moved with the mouse, a finger or the arrow keys. Its place is { x, y }, each from 0 to
 * 1 of the room that is left, so it's always inside the window, whatever size that gets. The style sheet turns `--x` and `--y`
 * into a place, and has `--edge` and `--top` for what stays free around it. `onMoved` gets the new place when it's let go.
 * Gives a function that puts it somewhere. With null, it goes back to where the style sheet has it.
 *
 * It's at its new place at once, but what you see follows on a spring: `behind` is how far it's still away, and `translate`
 * shows it there. When it's thrown, it glides on a little. If Windows shows no animations, it moves with the mouse as it is.
 */
export function makeMovable(node, onMoved) {
  let held = null; // { id, x, y, left, top, moving, before } while the button is down
  let place = null;
  let isNew = false; // the arrow keys have moved it
  let behind = null; // { x, y, vx, vy, at } while it's on its way: pixels, pixels a second, and the time of the last picture
  let trail = []; // [time, x, y]: where the mouse was a moment ago

  function put(next) {
    place = next;
    node.classList.toggle('placed', Boolean(place));
    for (const name of ['x', 'y']) node.style.setProperty(`--${name}`, place?.[name] ?? 0);
  }
  /** Where it belongs, without the way that is left. */
  function measure() {
    const style = getComputedStyle(node);
    const [left, top, width, height, edge, above] = ['left', 'top', 'width', 'height', '--edge', '--top'].map((name) => parseFloat(style.getPropertyValue(name)));
    return { left, top, width, height, edge, above };
  }
  function moveTo(left, top) {
    const { width, height, edge, above, ...before } = measure();
    const share = (at, room) => (room > 0 ? Math.min(1, Math.max(0, at / room)) : 0);
    put({ x: share(left - edge, innerWidth - width - 2 * edge), y: share(top - above, innerHeight - height - above - edge) });
    follow(before);
  }
  /** It has got a new place. `before` was the old one, and from there it follows. */
  function follow(before) {
    if (STIFF.matches) return;
    const now = measure();
    if (!behind) {
      behind = { x: 0, y: 0, vx: 0, vy: 0, at: performance.now() };
      requestAnimationFrame(step);
    }
    behind.x += before.left - now.left;
    behind.y += before.top - now.top;
    show();
  }
  const show = () => { node.style.translate = behind ? `${behind.x.toFixed(2)}px ${behind.y.toFixed(2)}px` : ''; };
  function step(now) {
    if (!behind) return;
    const [pull, brake] = held?.moving ? HELD : FREE;
    // In small steps, so that a slow picture doesn't make it swing. After a long pause, it's simply there.
    let time = Math.min(0.1, Math.max(0, (now - behind.at) / 1000));
    behind.at = Math.max(now, behind.at);
    for (; time > 0; time -= 0.004) {
      const part = Math.min(time, 0.004);
      behind.vx -= (pull * behind.x + brake * behind.vx) * part;
      behind.vy -= (pull * behind.y + brake * behind.vy) * part;
      behind.x += behind.vx * part;
      behind.y += behind.vy * part;
    }
    const rests = Math.hypot(behind.x, behind.y) < 0.3 && Math.hypot(behind.vx, behind.vy) < 8;
    if (rests || !node.checkVisibility()) behind = null;
    else requestAnimationFrame(step);
    show();
  }
  /** How far it glides on after it was let go, in pixels. Whoever stops before gets exactly the place they chose. */
  function throwOf(now) {
    const start = trail.find(([time]) => now - time <= 80);
    const end = trail.at(-1);
    if (STIFF.matches || !start || end[0] - start[0] < 8) return [0, 0];
    const [across, down] = [1, 2].map((axis) => (end[axis] - start[axis]) / (end[0] - start[0]) * GLIDE);
    const most = Math.min(1, FARTHEST / Math.hypot(across, down));
    return [across * most, down * most];
  }
  function letGo() {
    held = null;
    node.classList.remove('moving');
  }

  node.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button, input')) return;
    const { left, top } = measure();
    trail = [];
    // Caught on its way, it stays under the hand where it is.
    held = { id: event.pointerId, x: event.clientX, y: event.clientY, left: left + (behind?.x ?? 0), top: top + (behind?.y ?? 0), moving: false, before: place };
  });
  document.addEventListener('pointermove', (event) => {
    if (held?.id !== event.pointerId) return;
    if (!event.buttons || !node.checkVisibility()) return letGo();
    const [across, down] = [event.clientX - held.x, event.clientY - held.y];
    if (!held.moving && Math.hypot(across, down) <= STILL) return;
    if (!held.moving) {
      held.moving = true;
      node.classList.add('moving');
      node.setPointerCapture(event.pointerId);
    }
    trail = [...trail.filter(([time]) => event.timeStamp - time < 200), [event.timeStamp, event.clientX, event.clientY]];
    moveTo(held.left + across, held.top + down);
  });
  document.addEventListener('pointerup', (event) => {
    if (held?.id !== event.pointerId) return;
    const { moving, x, y, left, top } = held;
    const [across, down] = throwOf(event.timeStamp);
    letGo();
    if (!moving) return;
    if (across || down) moveTo(left + event.clientX - x + across, top + event.clientY - y + down);
    // The browser counts this as a click.
    const swallow = (click) => { click.preventDefault(); click.stopPropagation(); };
    node.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => node.removeEventListener('click', swallow, { capture: true }));
    onMoved(place);
  });
  document.addEventListener('pointercancel', (event) => { if (held?.id === event.pointerId) letGo(); });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !held?.moving) return;
    event.preventDefault();
    event.stopPropagation();
    const before = measure();
    put(held.before);
    letGo();
    follow(before);
  }, true);
  node.addEventListener('keydown', (event) => {
    const way = KEYS[event.key];
    if (!way || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    const { left, top } = measure();
    moveTo(left + way[0], top + way[1]);
    isNew = true;
  });
  node.addEventListener('keyup', () => { if (isNew) onMoved(place); isNew = false; });
  return (next) => { if (!held && !isNew) put(next); };
}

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
