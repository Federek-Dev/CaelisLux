import { ask } from './api.mjs';
import { linkDialog } from './dialogs.mjs';
import { $, button, complain, el, say, setText, sync } from './dom.mjs';
import { siteFrom, siteOf } from './links.mjs';

/**
 * The websites whose links open without a question, see "Links in messages" in SECURITY.md. `app.trusted` has their names.
 * People add them in the question before a link, or in the settings.
 */
export function createTrusted({ app }) {
  const field = $('trusted-name');
  const problem = $('trusted-problem');
  const complainHere = (words) => { setText(problem, words); problem.hidden = !words; };

  async function change(site, on) {
    const { trusted } = await ask('site/trust', { site, on });
    app.trusted = trusted;
    render();
  }
  function render() {
    sync($('trusted-list'), app.trusted, {
      key: (site) => site,
      make: (site) => el('li', 'manage-row', el('div', 'manage-copy', el('span', 'manage-name')), el('div', 'manage-buttons', button('button button-secondary', 'Remove', () => change(site, false).catch(complain)))),
      update(row, site) {
        setText(row.querySelector('.manage-name'), site);
        row.querySelector('button').ariaLabel = `Remove ${site}`;
      },
    });
  }

  $('trusted-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    complainHere('');
    try {
      const { site, reason } = siteFrom(field.value);
      if (!site) throw new Error(reason);
      await change(site, true);
      field.value = '';
      field.focus();
    } catch (error) { complainHere(error.message); }
  });
  field.addEventListener('input', () => complainHere(''));

  return {
    render,
    /** A click on a link in a message. `privately`: in a private chat. */
    open(href, { privately = false } = {}) {
      const site = siteOf(href);
      if (site && app.trusted.includes(site)) return void window.open(href, '_blank', 'noopener,noreferrer');
      return linkDialog(href, { privately, site, trust: () => change(site, true).then(() => say(`Links to ${site} now open without asking.`)).catch(complain) });
    },
  };
}
