import { FILE_LIMITS, describeSize } from '/shared/files.mjs';
import { LIMITS, cleanMessage, countCharacters, shorten } from '/shared/text.mjs';
import { describeFile } from './attachments.mjs';
import { $, button, complain, el, icon, setText, sync } from './dom.mjs';
import { plainInvites } from './invites.mjs';
import { usualFormat } from './pictures.mjs';

const TYPING_EVERY = 3000;
const input = $('message-input');
let numbers = 0;

/**
 * The box for writing: text, files and what you reply to. Every channel keeps its own unsent draft. `send(draft)` gets
 * { text, files, reply }. `typing()` is called now and then while someone writes. `nameOf(id)` gives a person's name.
 *
 * It's also where one of your messages gets a new text: `save(place, message, text)` changes it. What you had written before waits
 * meanwhile. `editLast()` looks for your last message and tells whether there is one.
 */
const NO_FILES = 'You can’t send pictures or files in this channel.';

export function createComposer({ send, save, editLast, typing, nameOf }) {
  // 'server/channel' -> { text, files, reply }. While you change a message, there is also { edit, before, saving }: the message, the
  // draft that waits, and whether the new text is on its way.
  const drafts = new Map();
  let key = null;
  let draft = { text: '', files: [], reply: null };
  let typedAt = 0;
  let attaches = true; // whether files can be sent here

  function render() {
    const { files, reply, edit, saving } = draft;
    const about = edit ?? reply;
    $('reply-bar').hidden = !about;
    if (about) {
      setText($('reply-author'), edit ? 'Change your message' : `Reply to ${nameOf(reply.from)}`);
      setText($('reply-text'), shorten(plainInvites(about.text), 160) || (about.files?.length ? describeFile(about.files[0]) : ''));
      $('reply-icon').setAttribute('href', edit ? '#i-edit' : '#i-reply');
      const cancel = edit ? 'Don’t change it' : 'Don’t reply';
      Object.assign($('reply-cancel'), { ariaLabel: cancel, title: `${cancel} (Esc)` });
    }
    $('send-hint').hidden = Boolean(edit);
    $('edit-hint').hidden = !edit;
    $('send-icon').setAttribute('href', edit ? '#i-check' : '#i-send');
    Object.assign($('send-button'), edit ? { ariaLabel: 'Save the change', title: 'Save' } : { ariaLabel: 'Send message', title: 'Send' });
    $('attachment-list').hidden = !files.length;
    sync($('attachment-list'), files, {
      key: (file) => file.number,
      make(file) {
        const remove = button('remove-image', '', () => drop(file));
        remove.append(icon('close'));
        remove.ariaLabel = `Remove ${file.name}`;
        const symbol = file.url ? el('img', 'attachment-thumb') : el('span', 'attachment-symbol', icon(file.kind === 'video' ? 'video' : 'file'));
        if (file.url) Object.assign(symbol, { src: file.url, alt: '' });
        return el('li', 'attachment-preview', symbol, el('div', 'attachment-copy', el('span', 'attachment-name', file.name), el('span', 'attachment-detail', describeSize(file.size))), remove);
      },
    });
    const count = countCharacters(input.value.trim());
    setText($('character-count'), `${count.toLocaleString()} / ${LIMITS.message.toLocaleString()}`);
    $('character-count').classList.toggle('over-limit', count > LIMITS.message);
    const ready = files.length || (edit?.files?.length && !count) ? count <= LIMITS.message : cleanMessage(input.value);
    $('send-button').disabled = input.disabled || !ready || Boolean(saving);
    $('attach-button').disabled = input.disabled || Boolean(edit) || !attaches;
    $('attach-button').title = attaches ? 'Add pictures or files' : NO_FILES;
  }

  function grow() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 150)}px`;
    render();
  }

  function drop(file) {
    draft.files = draft.files.filter((other) => other !== file);
    if (file.url) URL.revokeObjectURL(file.url);
    render();
    input.focus();
  }

  /** Puts files into the message. What a picture is gets decided by the server; here it's only about showing it. */
  async function add(list) {
    if (input.disabled) return;
    if (!attaches) return complain(NO_FILES);
    if (draft.edit) return complain('Files can only go into a new message. Finish changing this one first.');
    const target = draft;
    for (const chosen of list) {
      const file = await usualFormat(chosen);
      if (target.files.length >= FILE_LIMITS.perMessage) { complain(`A message can have up to ${FILE_LIMITS.perMessage} files.`); break; }
      const readable = await file.slice(0, 1).arrayBuffer().then((start) => start.byteLength > 0, () => false);
      if (!readable) { complain(`“${file.name}” is empty, or it’s a folder. Folders can be sent as a ZIP file.`); continue; }
      if (file.size > FILE_LIMITS.size) { complain(`“${file.name}” is too big. Files can have up to ${describeSize(FILE_LIMITS.size)}, and this one has ${describeSize(file.size)}.`); continue; }
      const entry = { number: ++numbers, file, name: file.name || 'file', size: file.size, kind: file.type.startsWith('video/') ? 'video' : 'file' };
      target.files.push(entry);
      if (/^image\/(png|jpeg|gif)$/.test(file.type)) {
        const url = URL.createObjectURL(file);
        const picture = new Image();
        picture.src = url;
        try {
          await picture.decode();
          Object.assign(entry, { url, kind: 'picture', width: picture.naturalWidth, height: picture.naturalHeight, number: ++numbers });
        } catch { URL.revokeObjectURL(url); }
      }
      render();
    }
    render();
    input.focus();
  }

  /** Goes back to what was written before. The draft may be in another channel by now. */
  function finish(one) {
    if (one === draft) {
      draft = one.before;
      input.value = draft.text;
      grow();
      return;
    }
    for (const [place, other] of drafts) {
      if (other !== one) continue;
      if (isWorthKeeping(one.before)) drafts.set(place, one.before);
      else drafts.delete(place);
    }
  }
  const isWorthKeeping = ({ text, files, reply, edit }) => Boolean(text.trim() || files.length || reply || edit);
  async function change(text) {
    const mine = draft;
    if (text === mine.edit.text) return finish(mine);
    mine.saving = true;
    render();
    try {
      await save(key, mine.edit, text);
      finish(mine);
    } catch (error) { complain(error); } finally {
      mine.saving = false;
      render();
    }
  }

  $('message-form').addEventListener('submit', (event) => {
    event.preventDefault();
    render();
    if ($('send-button').disabled || !key) return;
    const { files, reply } = draft;
    const text = cleanMessage(input.value) ?? '';
    if (draft.edit) return void change(text);
    draft = { text: '', files: [], reply: null };
    drafts.delete(key);
    input.value = '';
    typedAt = 0;
    grow();
    send({ text, files, reply });
  });
  input.addEventListener('input', () => {
    grow();
    if (draft.edit || !input.value.trim() || Date.now() - typedAt < TYPING_EVERY) return;
    typedAt = Date.now();
    typing();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && (draft.reply || draft.edit)) { event.preventDefault(); cancel(); return; }
    if (event.key === 'ArrowUp' && !input.value && !draft.files.length && !draft.reply && !draft.edit && editLast()) return event.preventDefault();
    // While a Japanese or Chinese word is being put together, Enter only confirms the word.
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    $('message-form').requestSubmit();
  });
  input.addEventListener('paste', (event) => {
    // Office programs put a picture of the text next to the text. Then the text is what people want.
    if (!event.clipboardData.files.length || event.clipboardData.types.includes('text/plain')) return;
    event.preventDefault();
    void add([...event.clipboardData.files]);
  });
  // The text field is lower than the box around it. A click beside it means the field too, also when the box is just moving up.
  $('message-form').addEventListener('mousedown', (event) => {
    if (event.target !== $('message-form') || input.disabled) return;
    event.preventDefault();
    input.focus();
  });
  $('attach-button').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', () => { void add([...$('file-input').files]); $('file-input').value = ''; });
  const cancel = () => { if (draft.edit) { finish(draft); input.focus(); } else api.reply(null); };
  $('reply-cancel').addEventListener('click', cancel);

  // Files can be dropped anywhere on the chat. Beside it, the browser must not open them instead of the page.
  const panel = document.querySelector('.conversation-panel');
  const carriesFiles = (event) => event.dataTransfer?.types.includes('Files');
  let depth = 0;
  document.addEventListener('dragover', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (!event.target.closest?.('.conversation-panel, [data-drop]')) event.dataTransfer.dropEffect = 'none';
  });
  document.addEventListener('drop', (event) => { if (carriesFiles(event)) event.preventDefault(); });
  panel.addEventListener('dragenter', (event) => { if (carriesFiles(event) && !input.disabled && attaches) { depth++; panel.classList.add('drop-ready'); } });
  panel.addEventListener('dragleave', () => { if (depth && !--depth) panel.classList.remove('drop-ready'); });
  panel.addEventListener('drop', (event) => {
    depth = 0;
    panel.classList.remove('drop-ready');
    if (carriesFiles(event)) void add([...event.dataTransfer.files]);
  });

  const api = {
    /** Goes to another channel and brings back what was written there. */
    open(next) {
      if (next === key) return;
      if (key) {
        draft.text = input.value;
        if (isWorthKeeping(draft)) drafts.set(key, draft);
        else drafts.delete(key);
      }
      key = next;
      draft = drafts.get(key) ?? { text: '', files: [], reply: null };
      input.value = draft.text;
      typedAt = 0;
      grow();
    },
    /** `placeholder` stands in the empty box, also when nobody can write right now. `files`: whether some can be sent here. */
    setEnabled(on, placeholder, { files = true } = {}) {
      input.disabled = !on;
      attaches = files;
      input.placeholder = placeholder;
      render();
    },
    reply(message) {
      if (draft.edit) finish(draft);
      draft.reply = message;
      render();
      input.focus();
    },
    /** Puts one of your messages into the box, so you can change it. */
    edit(message) {
      if (draft.edit) finish(draft);
      draft.text = input.value;
      draft = { text: message.text, files: [], reply: null, edit: message, before: draft, saving: false };
      input.value = message.text;
      grow();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    },
    /** Messages were deleted, so nobody can reply to them any more, or change them. `isGone(key, message)` tells which: IDs alone come again on every server. */
    forget(isGone) {
      for (const [place, one] of [[key, draft], ...drafts]) {
        for (const part of [one, one.before]) if (part?.reply && isGone(place, part.reply)) part.reply = null;
        if (one.edit && isGone(place, one.edit)) finish(one);
      }
      render();
    },
    /** A message has a new text, perhaps from another device. */
    changed(place, message) {
      for (const [other, one] of [[key, draft], ...drafts]) {
        if (other !== place) continue;
        for (const part of [one, one.before]) if (part?.reply?.id === message.id) part.reply = message;
        if (one.edit?.id === message.id) one.edit = message;
      }
      render();
    },
    focus: () => input.focus(),
    render,
  };
  return api;
}
