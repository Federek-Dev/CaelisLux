import { ask } from './api.mjs';
import { $, say, setText } from './dom.mjs';

/** The "Updates" category of the settings, see app/lib/updates.mjs. Only the installed app has it. `app.update` is what the local part knows. */
export const RELEASES = 'https://github.com/Federek-Dev/CaelisLux/releases';
export const openRelease = (version = null) => { window.open(version ? `${RELEASES}/tag/v${version}` : `${RELEASES}/latest`, '_blank', 'noopener,noreferrer'); };
/** The server has releases of its own, see tools/releases.mjs. */
export const openServerRelease = (version) => { window.open(`${RELEASES}/tag/server-v${version}`, '_blank', 'noopener,noreferrer'); };
export const installUpdate = () => ask('update/install');
/** Gives the newer version, or null. */
export const lookForUpdate = async () => (await ask('update/look')).version;

export function createUpdatesPage({ app, news }) {
  const [look, install] = [$('update-look'), $('update-install')];
  let words = null; // what the last click led to
  const describe = ({ state, version, looked, done }) => (state === 'loading' ? `Downloading ${version}… ${done} %`
    : state === 'starting' ? 'CaelisLux closes in a moment and opens again by itself.'
    : words ?? (version ? `CaelisLux ${version} is ${state === 'ready' ? 'ready' : 'here'}.` : looked ? 'You have the newest version.' : 'It hasn’t looked for a newer version yet.'));

  function render() {
    const now = app.update;
    $('tab-updates').hidden = !now;
    if (!now) return;
    $('news-setting').hidden = !news.hasNotes();
    $('news-last-setting').hidden = !news.last();
    setText($('news-last-title'), news.last()?.title ?? '');
    setText($('update-version'), `CaelisLux ${app.version}`);
    setText($('update-status'), describe(now));
    look.hidden = Boolean(now.version);
    install.hidden = !now.version;
    install.disabled = ['loading', 'starting'].includes(now.state);
    setText(install, now.state === 'ready' ? 'Restart now' : 'Update now');
    $('autoUpdate-toggle').disabled = !app.updates;
  }
  /** Shows an error here, because a message in the corner would be behind the settings. */
  async function run(node, action) {
    node.disabled = true;
    words = null;
    render();
    try { await action(); } catch (error) { words = error.message; } finally { node.disabled = false; render(); }
  }
  look.addEventListener('click', () => { void run(look, async () => { setText($('update-status'), 'Looking…'); if (!await lookForUpdate()) say('You have the newest version.'); }); });
  install.addEventListener('click', () => { void run(install, installUpdate); });
  $('news-versions').addEventListener('click', news.showNewest);
  $('news-last').addEventListener('click', () => { if (news.last()) news.read(news.last()); });
  return { render };
}
