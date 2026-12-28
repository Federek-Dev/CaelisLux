import { LIMITS, cleanServerName, shorten } from '/shared/text.mjs';
import { ask } from './api.mjs';
import { closeDialog, deleteServerDialog, field, form, introductionDialog, openDialog } from './dialogs.mjs';
import { button, el, icon, say, setText } from './dom.mjs';

/**
 * "Host a server": the windows for making a server on this PC and for looking after it. The work is done by
 * lib/hosting.mjs, and `hosting()` is what it last said: null where the app can't host.
 *
 * `invite(server)` opens the window for that, and `enter(id, numbered)` shows a server once it's in the list. `background` changes a switch of the settings, and `startup(on)` asks
 * Windows; both are null outside of the window of the desktop app.
 */
export function createHostingPage({ app, hosting, servers, enter, invite, background = null, startup = null }) {
  let refresh = null; // brings the open window up to date

  // ---- Making one ----

  async function make(wish, leave) {
    const { server, numbered } = await ask('host/create', wish);
    await enter(server, numbered, () => servers.get(server)?.hosted && hosting().server === server);
    leave(manage);
  }

  /** The two kinds of servers, as large buttons of which one is chosen. */
  function kinds(onlyCalls, change) {
    const make = (value, symbol, title, text) => {
      const input = Object.assign(el('input'), { type: 'radio', name: 'host-kind', checked: value === onlyCalls });
      input.addEventListener('change', () => change(value));
      return el('label', 'kind-card', input, el('span', 'kind-symbol', icon(symbol)), el('span', 'kind-title', title), el('span', 'kind-text', text));
    };
    const node = el('div', 'kind-cards', make(false, 'hash', 'With channels', 'For a group, to write and talk in channels'), make(true, 'phone', 'Only for calls', 'For calls with friends. No channels, and not in anyone’s list of servers'));
    node.setAttribute('role', 'radiogroup');
    node.ariaLabel = 'What it’s for';
    return node;
  }

  /** `onlyCalls`: which kind is chosen at first. */
  function create({ onlyCalls = false } = {}) {
    if (!app.profile.name || !app.profile.username) {
      return introductionDialog(app.profile, async (names) => { await ask('profile', names); Object.assign(app.profile, names); create({ onlyCalls }); }, 'Continue');
    }
    if (hosting().left) {
      return openDialog('Your server is still here', form([el('p', 'dialog-text', 'There is a server on this PC from before, with its channels, messages and members. Your present account becomes its owner.')], 'Bring it back', (leave) => make({ name: null }, leave)));
    }
    const usual = () => shorten(onlyCalls ? `Calls with ${app.profile.name}` : `${app.profile.name}’s server`, LIMITS.serverNameMax);
    const name = field('Name of your server', { value: usual(), help: 'Everyone on the server sees it. You can change it later.' });
    name.input.dataset.first = '';
    const stored = el('li');
    const tell = () => setText(stored, onlyCalls ? 'It keeps the names of its members, but no messages. Nobody can listen in on calls, not even you.' : 'Its messages, pictures and files are stored on this PC.');
    tell();
    const choose = (value) => {
      const untouched = name.input.value === usual();
      onlyCalls = value;
      if (untouched) name.input.value = usual();
      tell();
    };
    return openDialog('Host a server', form([
      el('p', 'dialog-text', 'Your server runs right here, on this PC. It’s free.'),
      kinds(onlyCalls, choose),
      ...name.nodes,
      el('ul', 'host-facts',
        el('li', '', 'It’s online while this PC is on and CaelisLux is running.'),
        stored,
        el('li', '', 'At first, only you can reach it. You let friends in with the next step.')),
    ], 'Create server', (leave) => {
      const wish = cleanServerName(name.input.value);
      if (!wish) throw new Error(`Server names have 1 to ${LIMITS.serverNameMax} characters.`);
      return make({ name: wish, onlyCalls }, leave);
    }));
  }

  // ---- Looking after it ----

  const ROUTER = {
    open: () => ['good', 'It lets people through to this PC.'],
    refused: ({ port, home }) => ['bad', `It doesn’t open the way by itself. Look for “Port forwarding” in its settings, also called NAT or PAT, and pass TCP port ${port} on to this PC${home ? ` (${home})` : ''}.`],
    taken: ({ port }) => ['bad', `It passes port ${port} on to another device already. Use another port.`],
    shared: () => ['bad', 'Your Internet provider shares one address between several homes, so nobody can reach this PC from outside. Ask the provider for a public IPv4 address of your own.'],
  };
  ROUTER.none = ROUTER.refused;

  /** The three things that friends have to get past: [state, text, button]. */
  const steps = {
    firewall: ({ firewall }) => (firewall === 'fine' ? ['good', 'It lets people through to your server.', null]
      : ['bad', firewall === 'blocked' ? 'One of its rules blocks your server, so only you can reach it.' : 'The rule for your server is gone, so only you can reach it.', 'Allow again']),
    router(now) {
      if (now.check === 'reached') return ['good', `It passes port ${now.port} on to this PC.`, null];
      if (now.firewall !== 'fine') return ['wait', 'It’s asked once Windows Firewall lets people through.', null];
      const [state, text] = ROUTER[now.router]?.(now) ?? ['wait', 'CaelisLux is asking it…'];
      return [state, text, state === 'bad' && now.router !== 'shared' ? 'Use another port' : null];
    },
    address({ address, named, nameProblem }) {
      if (nameProblem) return ['bad', nameProblem, 'Change'];
      if (named) return ['good', address, 'Change'];
      if (address) return ['good', `${address}. This number can change, and then friends don’t find your server any more. A free name prevents that.`, 'Get a name'];
      return ['bad', 'CaelisLux doesn’t know the address of your home, so friends can’t find it. Give your server a name.', 'Get a name'];
    },
  };
  const RESULT = {
    reached: 'Yes. Your server can be reached from the Internet.',
    checking: 'Checking from outside, through Tor. This can take a minute…',
    missed: 'Not from the Internet yet. Friends in your home network can join already.',
    unknown: 'CaelisLux couldn’t check it, because Tor isn’t ready.',
  };

  /** A line with a switch, as in the settings. */
  function choice(title, text, on, change) {
    const input = Object.assign(el('input', 'switch'), { type: 'checkbox', id: `host-${title.toLowerCase().replace(/\W+/g, '-')}`, checked: on });
    input.setAttribute('role', 'switch');
    input.addEventListener('change', async () => { input.checked = await change(input.checked); });
    const label = Object.assign(el('label', '', title), { htmlFor: input.id });
    return { input, node: el('div', 'setting', el('div', 'setting-row', el('div', 'setting-copy', label, el('p', 'setting-summary', text)), input)) };
  }

  /** `inviting`: you wanted to invite someone, but nobody can get in yet. */
  function manage({ inviting = false } = {}) {
    const problem = Object.assign(el('p', 'setting-warning form-error'), { hidden: true });
    problem.setAttribute('role', 'alert');
    const unblock = button('button button-secondary', 'Switch that rule off', () => run('host/open', { unblock: true }));
    let running = null; // which button was clicked
    /** Everything here takes a moment, and only one thing happens at a time. */
    async function run(action, data) {
      if (running) return;
      running = action;
      problem.hidden = unblock.hidden = true;
      update();
      try { await ask(action, data); } catch (error) {
        setText(problem, error.message);
        problem.hidden = false;
        unblock.hidden = error.code !== 'blocked';
      } finally {
        running = null;
        update();
      }
    }

    const changePort = () => (servers.get(hosting().server)?.members.length > 1 ? portDialog() : run('host/port'));
    const elsewhere = button('button button-secondary', 'Use another port', changePort);
    const title = el('span', 'setting-name');
    const about = el('p', 'setting-summary');
    const power = button('button button-secondary', '', () => run(hosting().state === 'stopped' ? 'host/start' : 'host/stop'));
    const letIn = button('button button-primary', '', () => run('host/open'));
    const closedPart = el('section', 'dialog-section', el('h3', '', 'Let friends in'),
      inviting ? el('p', 'dialog-text', 'Nobody else can reach your server yet. Do this first, then you can invite people.') : null,
      el('p', 'dialog-text', 'CaelisLux opens the way for them in Windows Firewall and asks your router to do the same. Windows asks you for permission first, for “Windows PowerShell”.'),
      el('p', 'field-help', 'People who join, or who get an invite link, can find out your home’s Internet address (IP). So invite only people you trust.'), letIn);

    const result = el('p', 'host-result');
    result.setAttribute('role', 'status');
    const actions = { firewall: () => run('host/open'), router: changePort, address: nameDialog };
    const lines = Object.fromEntries(Object.entries({ firewall: 'Windows Firewall', router: 'Your router', address: 'Address' }).map(([key, name]) => {
      const [mark, text, act] = [el('span', 'host-mark'), el('span', 'manage-detail'), button('button button-secondary', '', actions[key])];
      return [key, { mark, text, act, node: el('li', 'manage-row host-step', mark, el('div', 'manage-copy', el('span', 'manage-name', name), text), act) }];
    }));
    const again = button('button button-secondary', 'Check again', () => run('host/check'));
    const inviteButton = button('button button-primary', 'Invite friends', () => invite(servers.get(hosting().server)));
    const openPart = el('section', 'dialog-section', el('h3', '', 'Can friends get in?'), result, el('ul', 'manage-list', ...Object.values(lines).map(({ node }) => node)), el('div', 'dialog-actions', again, el('span', 'spacer'), inviteButton));

    const keep = background && choice('Keep running when I close the window', 'Otherwise, closing the window also stops your server.', app.background, async (on) => (await background(on) ? on : !on));
    const boot = startup && choice('Start with Windows', 'Then your server is back after a restart of this PC, as soon as you sign in.', false, startup);
    if (boot) {
      boot.node.hidden = true;
      startup(null).then((on) => { boot.input.checked = on === true; boot.node.hidden = on === null; }, () => {});
    }
    const onlinePart = keep && el('section', 'dialog-section', el('h3', '', 'Keep it online'), keep.node, boot.node);

    const remove = button('button button-danger', 'Delete server', () => deleteServerDialog(servers.get(hosting().server)));
    const removePart = el('section', 'dialog-section', el('div', 'setting-row host-state', el('div', 'setting-copy', el('span', 'setting-name', 'Delete server'), el('p', 'setting-summary', `For everyone${servers.get(hosting().server)?.only ? '' : ', with all messages and files'}. You type its name to confirm.`)), remove));

    function update() {
      const now = hosting();
      if (!now?.server) return closeDialog(); // it was deleted
      const busy = now.busy || Boolean(running);
      const state = now.state === 'running' ? 'good' : now.state === 'starting' || (busy && now.state !== 'stopped') ? 'wait' : 'bad';
      setText(title, { good: 'Running', wait: 'Starting…', bad: now.state === 'stopped' ? 'Stopped' : 'Not running' }[state]);
      title.dataset.state = state;
      setText(about, state === 'good' ? (now.open ? 'It’s online while this PC is on and CaelisLux is running.' : 'Only you can reach it so far.')
        : now.state === 'stopped' ? 'Nobody can reach it now. Everything on it stays.' : now.problem ? `${now.problem}${state === 'bad' ? ' CaelisLux keeps trying by itself.' : ''}` : 'This takes a moment.');
      setText(power, now.state === 'stopped' ? 'Start' : 'Stop');
      const off = now.state === 'stopped' || now.state === 'failed';
      closedPart.hidden = now.open || off;
      openPart.hidden = !now.open || off;
      elsewhere.hidden = !(now.state === 'failed' && now.clash);
      if (problem.textContent === now.problem) problem.hidden = true; // it says so above
      setText(letIn, running === 'host/open' ? 'Setting it up…' : 'Let friends in');
      setText(result, busy && now.check !== 'checking' ? 'Setting it up…' : RESULT[now.check] ?? 'Not from the Internet yet. One step is missing.');
      result.dataset.state = now.check === 'reached' ? 'good' : now.check === 'checking' || busy ? 'wait' : 'bad';
      for (const [key, { mark, text, act }] of Object.entries(lines)) {
        const [how, words, label] = steps[key](now);
        if (mark.dataset.state !== how) { mark.dataset.state = how; mark.replaceChildren(...how === 'wait' ? [] : [icon(how === 'good' ? 'check' : 'warning')]); }
        setText(text, words);
        setText(act, label ?? '');
        act.hidden = !label;
        // Usually, the router only needs the right entry. Another port helps when it has one already.
        if (key === 'router') act.className = now.router === 'taken' ? 'button button-secondary' : 'text-button';
      }
      // What is missing comes first, so inviting isn't the next step before that.
      inviteButton.classList.toggle('button-primary', now.check === 'reached');
      inviteButton.classList.toggle('button-secondary', now.check !== 'reached');
      if (keep) keep.input.checked = app.background;
      for (const node of [power, letIn, again, inviteButton, unblock, elsewhere, remove, ...Object.values(lines).map(({ act }) => act)]) node.disabled = busy;
      again.disabled ||= now.check === 'checking' || !now.address;
    }
    unblock.hidden = true;
    update();
    openDialog('Your server on this PC', el('div', 'setting-row host-state', el('div', 'setting-copy', title, about), power), elsewhere, problem, unblock, closedPart, openPart, onlinePart, removePart).then(() => { if (refresh === update) refresh = null; });
    refresh = update;
  }

  /** Members know the present port, and no name tells them another one. */
  function portDialog() {
    openDialog('Use another port?', form([el('p', 'dialog-text', 'Everyone who has joined already needs a new invite link once. Their account and messages stay.')], 'Use another port', async (leave) => { await ask('host/port'); leave(manage); }, button('button button-secondary', 'Back', manage)));
  }

  // ---- Its name ----

  function nameDialog() {
    const link = field('Link from the page', { placeholder: 'https://freemyip.com/update?token=…', help: 'An update link from DuckDNS works too, and so does an address you have already, such as the dynamic DNS of your router.' });
    const label = field('The name you’ve claimed', { placeholder: 'my-server.freemyip.com' });
    const more = el('div', '', ...label.nodes);
    more.hidden = true;
    const save = async (leave) => {
      try { await ask('host/name', { text: link.input.value.trim(), label: label.input.value }); } catch (error) {
        if (error.code === 'name-missing') { more.hidden = false; label.input.focus(); }
        throw error;
      }
      say('Your server has a name now.');
      leave(manage);
    };
    const back = button('button button-secondary', 'Back', manage);
    const none = hosting().named ? button('button button-danger', 'Remove the name', async () => { await ask('host/name', { text: null }).catch((error) => say(error.message)); manage(); }) : null;
    openDialog('A name for your server', el('p', 'dialog-text', 'Your home can get a new address from your provider at any time. A name always leads to it, so friends keep finding your server. It’s free.'),
      el('ol', 'host-guide',
        el('li', '', 'Open the page, type a name you like and claim it. You don’t need an account.', button('button button-secondary', 'Open freemyip.com in the browser', () => window.open('https://freemyip.com/', '_blank', 'noopener,noreferrer'))),
        el('li', '', 'The page then shows a link with “update?token=” in it. Copy all of it and paste it here.')),
      form([...link.nodes, more], 'Save', save, ...[back, none].filter(Boolean)));
  }

  return {
    create,
    manage,
    /** Whether there is room for a server on this PC. */
    possible: () => Boolean(hosting()) && !hosting().server,
    changed: () => refresh?.(),
  };
}
