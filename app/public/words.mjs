import { ask } from './api.mjs';
import { $, complain, setText, sync, el } from './dom.mjs';

/**
 * The card above a private chat or a call that asks two friends to compare their safety words. Only these show whether
 * a server's host sat in between when they became friends, see "Adding a friend" in SECURITY.md. It goes for good once
 * they've compared them, or when someone puts it away. The shield above the chat still has the words.
 *
 * They have to be spoken: whoever sits in between could change a message with the words in it, but not a voice.
 */
export function createWordsNote({ differ }) {
  let friend = null;
  const act = (action, more) => async () => { try { await ask(action, { friend: friend.id, ...more }); } catch (error) { complain(error); } };
  $('words-same').addEventListener('click', act('friend/checked', { checked: true }));
  $('words-away').addEventListener('click', act('friend/words-away'));
  $('words-differ').addEventListener('click', () => differ(friend));

  /** `now`: the friend whose chat is open, or null. `talking`: you're in a call with them, and both are there. */
  return function render(now, talking) {
    friend = now;
    const shown = Boolean(friend?.words) && !friend.ended && !friend.checked && !friend.wordsAway;
    $('words-note').hidden = !shown;
    if (!shown) return;
    setText($('words-text'), talking ? 'If they match, only the two of you can hear this call and read your chat.'
      : `Do it in a call or when you meet ${friend.name}, not in a message. If they match, only the two of you can read this chat and hear your calls.`);
    sync($('words-list'), friend.words.map((word, index) => ({ word, index })), { key: ({ index }) => index, make: () => el('li'), update(node, { word }) { setText(node, word); } });
  };
}
