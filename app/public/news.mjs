import { isNewer } from '/shared/version.mjs';
import { ask } from './api.mjs';
import { $, complain } from './dom.mjs';
import { newsCard } from './news-card.mjs';
import { WHATS_NEW } from './whats-new.mjs';

/**
 * What's new after an update, and messages to everyone from the people who make CaelisLux, see app/lib/news.mjs.
 * `app.news` is what the local part knows: { version, message, messages }. `openLink(href)` asks before it opens one.
 * `isBusy()`: you're talking to someone.
 */

const MOST = 4; // versions at once, for someone who was away for long
const panel = $('news-panel');
const dayOf = (at) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

export function createNews({ app, openLink, openRelease, isBusy, onChange }) {
  let shown = null; // { id, done() }: `id` is a message

  /** The card that was open has been seen. If CaelisLux ends before that, it comes again. */
  function finish() {
    const before = shown;
    shown = null;
    before?.done();
  }
  function show(card, { id = null, done = () => {} } = {}) {
    finish();
    shown = { id, done };
    panel.replaceChildren(newsCard({ ...card, close: () => panel.close(), onLink: openLink }));
    panel.ariaLabel = card.title;
    if (!panel.open) panel.showModal();
    panel.querySelector('.news-body').focus({ preventScroll: true });
    onChange();
  }
  panel.addEventListener('close', () => {
    // This event comes a moment later. By then, the next card may be open.
    if (panel.open) return;
    panel.replaceChildren();
    finish();
    onChange();
  });
  panel.addEventListener('mousedown', (event) => { if (event.target === panel) panel.close(); });
  const tellSeen = (what) => { ask('news/seen', what).catch(complain); };

  /** What has come since a version. Null is before 1.0.1, where nobody wrote it down. */
  const since = (version) => WHATS_NEW.filter((one) => !isNewer(one.version, app.version) && (version === null || isNewer(one.version, version))).slice(0, MOST);
  function showVersions(list, done) {
    show({ kind: 'update', title: `CaelisLux ${app.version}`, parts: list.map(({ version, lead, text }) => ({ heading: list.length > 1 ? `Version ${version}` : null, lead, text })),
      more: [['All versions', () => openRelease()]] }, { done });
  }

  /** Messages that you haven't read, the oldest first. The one in the open window doesn't count. */
  const unread = () => (app.news.message === null ? [] : app.news.messages.filter(({ id }) => id > app.news.message && id !== shown?.id).reverse());
  function read({ id, kind, title, text }) {
    show({ kind, title, parts: [{ text }], note: `From the people who make CaelisLux, ${dayOf(id)}` }, { id, done() {
      app.news.message = Math.max(app.news.message ?? 0, id);
      tellSeen({ message: id });
    } });
  }
  const isTyping = () => { const node = document.activeElement; return Boolean(node?.matches('input, textarea') && node.value); };

  return {
    unread, read,
    /** After the start: what's new, if there was an update. */
    welcome() {
      const list = since(app.news.version);
      if (!list.length || app.problem || document.querySelector('dialog[open]')) return;
      showVersions(list, () => { app.news.version = app.version; tellSeen({}); });
    },
    /** Messages wait in the corner. Only one that is important opens by itself, and never while you're in the middle of something. */
    arrived() {
      const urgent = unread().find(({ kind }) => kind === 'warning');
      if (urgent && !document.hidden && !document.querySelector('dialog[open]') && !isBusy() && !isTyping()) read(urgent);
    },
    /** From the settings. */
    showNewest() { showVersions(WHATS_NEW.filter(({ version }) => !isNewer(version, app.version)).slice(0, 1), () => {}); },
    hasNotes: () => WHATS_NEW.some(({ version }) => !isNewer(version, app.version)),
    last: () => app.news.messages[0] ?? null,
  };
}
