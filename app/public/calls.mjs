import { button, el, icon, setText } from './dom.mjs';
import { paintFace } from './pictures.mjs';
import { ring } from './sounds.mjs';

/** Calls with a friend: the card that says who is calling, the ringing, and what stands about a call in the chat. The call itself is in voice.mjs, as in a voice channel. */

const MINUTE = 60_000;
/** How long you've talked, in words. */
export function describeLength(ms) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
/** The same as a clock that runs, during a call. */
export function lengthNow(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const two = (value) => String(value).padStart(2, '0');
  return `${seconds < 3600 ? '' : `${Math.floor(seconds / 3600)}:`}${seconds < 3600 ? Math.floor(seconds / 60) % 60 : two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}

/** A call in the chat: { title, detail, missed }. `own`: it was you who called. */
export function describeCall({ ms, declined }, own, name) {
  if (ms !== null) return { title: `Call with ${name}`, detail: describeLength(ms), missed: false };
  if (own) return { title: `You called ${name}`, detail: 'No answer', missed: false };
  return declined ? { title: `${name} called you`, detail: 'Declined', missed: false } : { title: `Missed call from ${name}`, detail: '', missed: true };
}

/**
 * The card on top of everything while someone is calling. `friendOf(id)` gives the friend, `accept()` and `decline()` answer, and
 * `isTalking()` tells whether you're in a voice channel, because you'd leave that.
 */
export function createRinging({ friendOf, accept, decline, isTalking }) {
  const [face, name, note] = [el('span', 'contact-avatar'), el('strong', 'call-name'), el('span', 'call-note-text')];
  const [yes, no] = [button('button call-accept', '', accept), button('button call-decline', '', decline)];
  yes.append(icon('phone'), 'Accept');
  no.append(icon('hang-up'), 'Decline');
  const card = el('div', 'call-card', el('span', 'call-face', face), el('div', 'call-copy', name, note), el('div', 'call-buttons', no, yes));
  card.popover = 'manual';
  card.setAttribute('role', 'alertdialog');
  card.ariaLabel = 'Someone is calling you';
  document.body.append(card);
  let shown = null; // the friend who is calling
  let silence = null; // ends the ringing
  let kind = null; // which one that is

  // While a window is open, only what is inside of it can be clicked.
  function place() {
    if (shown === null) return;
    const home = document.activeElement?.closest('dialog:modal') ?? [...document.querySelectorAll('dialog:modal')].at(-1) ?? document.body;
    if (card.parentElement !== home) home.append(card);
    if (!card.matches(':popover-open')) card.showPopover();
  }
  const windows = new MutationObserver(place);

  return {
    /** `call` is what voice.mjs knows about it, or null. */
    show(call) {
      const wanted = !call || !['calling', 'ringing'].includes(call.state) ? null : call.caller ? call.state === 'ringing' && 'calling' : !call.quiet && 'ringing';
      if ((wanted || null) !== kind) {
        silence?.();
        kind = wanted || null;
        silence = kind && ring(kind, { own: call.caller });
      }
      const friend = call && !call.caller && call.state === 'ringing' ? friendOf(call.friend) : null;
      if (!friend) {
        shown = null;
        windows.disconnect();
        if (card.matches(':popover-open')) card.hidePopover();
        if (card.parentElement !== document.body) document.body.append(card);
        return;
      }
      paintFace(face, friend);
      setText(name, friend.name);
      setText(note, isTalking() ? 'is calling. You leave the voice channel if you accept.' : 'is calling you');
      if (shown === null) {
        shown = friend.id;
        windows.observe(document.body, { subtree: true, attributeFilter: ['open'] });
      }
      place();
    },
  };
}
