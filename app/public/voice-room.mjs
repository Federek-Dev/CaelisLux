import { lengthNow } from './calls.mjs';
import { $, button, el, icon, setText } from './dom.mjs';

/** The page of a voice channel, or of a call with a friend: a card for everyone who is in it. The chat stands beside them and is opened in main.mjs. */

const GAP = 16;
const [SMALLEST, LARGEST] = [132, 320];
const [IN_ROW, ROW_GAP] = [96, 12]; // below the picture of a screen
const SCROLLBAR = 18;
const SHAPE = 0.75; // how high a card is, compared to its width

/**
 * How many cards stand in a row and how wide they are, so that all of them fit and are as large as possible. Rows with
 * the same number of cards look calmer, so a gap in the last one counts against it. `fits` is false when there are so
 * many that one has to scroll.
 */
export function fitCards(count, width, height) {
  let best = null;
  for (let columns = 1; columns <= Math.max(1, count); columns++) {
    const rows = Math.ceil(count / columns);
    const size = Math.min(LARGEST, (width - GAP * (columns - 1)) / columns, (height - GAP * (rows - 1)) / rows / SHAPE);
    if (size < SMALLEST) continue;
    const gaps = (rows * columns - count) / columns;
    const score = size * (1 - 0.15 * gaps) * (columns === 1 && count > 1 ? 0.8 : 1);
    if (!best || score > best.score) best = { columns, size: Math.floor(size), fits: true, score };
  }
  if (best) return { columns: best.columns, size: best.size, fits: true };
  const rest = width - SCROLLBAR;
  const columns = Math.max(1, Math.min(count, Math.floor((rest + GAP) / (SMALLEST + GAP))));
  return { columns, size: Math.floor(Math.min(LARGEST, (rest - GAP * (columns - 1)) / columns)), fits: false };
}

/**
 * `renderPeople(list, server, channel)` fills in the cards, and `placeScreen()` puts the picture of a screen above them if you
 * watch one. The rest is from voice.mjs.
 */
export function createVoiceRoom({ renderPeople, isIn, isComing, join, leave, placeScreen, share }) {
  const room = $('voice-room');
  const cards = $('voice-cards');
  const foot = $('voice-foot');
  const enter = button('button button-primary', '', () => join(...place));
  const show = button('button button-secondary', '', () => share.begin());
  show.append(icon('screen'), 'Share your screen');
  const end = button('button call-decline', '', leave);
  foot.append(el('div', 'voice-buttons', enter, show, end));
  let place = null; // [server, channel]
  let since = null; // when the call began
  const note = $('voice-note');
  const tick = () => setText(note, lengthNow(Date.now() - since));
  let clock = null;

  function arrange() {
    const count = cards.childElementCount;
    if (room.hidden || !count) return;
    // Below a large picture, they stand in one row.
    const small = !$('voice-stage').hidden;
    room.classList.toggle('showing', small);
    const { paddingTop, paddingBottom, paddingLeft, paddingRight, rowGap } = getComputedStyle(room);
    if (small) {
      const each = (room.getBoundingClientRect().width - parseFloat(paddingLeft) - parseFloat(paddingRight) - ROW_GAP * (count - 1)) / count;
      cards.style.maxWidth = '';
      cards.classList.remove('crowded');
      return cards.style.setProperty('--card', `${Math.floor(Math.max(IN_ROW, Math.min(SMALLEST, each)))}px`);
    }
    const below = foot.hidden ? 0 : foot.offsetHeight + parseFloat(rowGap);
    const { width, height } = room.getBoundingClientRect(); // clientWidth would be rounded up, and then a row would have no room for its last card
    const { columns, size, fits } = fitCards(count, width - parseFloat(paddingLeft) - parseFloat(paddingRight), height - parseFloat(paddingTop) - parseFloat(paddingBottom) - below);
    cards.style.setProperty('--card', `${size}px`);
    cards.style.maxWidth = fits ? `${columns * size + (columns - 1) * GAP}px` : '';
    cards.classList.toggle('crowded', !fits);
    return undefined;
  }
  new ResizeObserver(arrange).observe(room);

  /** `shown`: whether the open channel is one for voice, on a server that is there. `call`: what callWith() in voice.mjs says about a call. */
  return function render(server, channel, shown, call = null) {
    room.hidden = !shown;
    since = shown && call ? call.since : null;
    if (since === null) clock = clearInterval(clock) ?? null;
    else clock ??= setInterval(tick, 1000);
    if (!shown) return;
    room.ariaLabel = call ? 'Private call' : 'Voice channel';
    cards.ariaLabel = call ? 'In this call' : 'In this voice channel';
    const id = `${server.id}/${channel.id}`;
    if (place?.join('/') !== id) cards.replaceChildren();
    place = [server.id, channel.id];
    room.dataset.place = id;
    placeScreen();
    renderPeople(cards, server, channel);
    const count = channel.people.length;
    const [inside, joining] = [isIn(...place), isComing(...place)];
    room.classList.toggle('inside', inside);
    cards.hidden = !count;
    $('voice-empty').hidden = count > 0;
    if (since !== null) tick();
    else setText(note, call ? call.note : inside && count === 1 ? 'You’re the only one here so far.' : inside && channel.speaks === false ? 'You can listen here, but not talk.' : '');
    note.hidden = !note.textContent;
    note.classList.toggle('call-time', since !== null);
    note.setAttribute('role', since === null ? 'status' : 'timer'); // nobody wants to hear every second read out
    enter.hidden = inside || Boolean(call);
    end.hidden = !call;
    if (call && end.dataset.text !== call.end) {
      end.dataset.text = call.end;
      end.replaceChildren(icon('hang-up'), call.end);
    }
    enter.disabled = joining;
    enter.replaceChildren(icon('voice'), joining ? 'Joining…' : 'Join voice');
    show.hidden = !inside || !share.can(server, channel);
    foot.hidden = enter.hidden && show.hidden && end.hidden && note.hidden;
    arrange();
  };
}
