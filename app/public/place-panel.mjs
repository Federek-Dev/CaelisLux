import { NOTHING, PERMISSIONS, accessTo, decide, givesAll, isPrivate, letsMoreIn, levelsOf, settingOf, withSetting, withoutRole } from '/shared/access.mjs';
import { LIMITS, cleanCategoryName, cleanChannelName, cleanTopic } from '/shared/text.mjs';
import { ask } from './api.mjs';
import { deleteCategoryDialog, deleteChannelDialog, moreSeeDialog } from './channels.mjs';
import { confirmDialog, field, guard, need } from './dialogs.mjs';
import { $, button, el, icon, makeTabs, say, setText, sync } from './dom.mjs';
import { openMenu } from './menu.mjs';
import { isAdmin } from './rights.mjs';
import { WORDS, dot, runsChannels } from './roles.mjs';

/** The window for one channel or category: its name, and what everyone and each role can do there. */

/** What can be set, in the order of the buttons. Null leaves it open. */
const CHOICES = [['no', 'close', 'No'], [null, 'slash', 'Not set here'], ['yes', 'check', 'Yes']];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const setFor = (rules, id) => Boolean(rules?.roles.some(({ role }) => role === id));

/** `servers` are those in the list, each always in its newest state. `manageRoles(server)` opens the window for roles. */
export function createPlacePanel({ servers, manageRoles }) {
  const panel = $('place-panel');
  const { tabs, choose } = makeTabs($('place-tabs'));
  let shown = null; // { server, kind, id }: which channel or category
  let wish = {}; // what was changed and not saved yet
  let role = null; // the one whose permissions are shown, or null for everyone. Undefined: the first one
  const added = new Set(); // roles that are in the list since it was opened, also when nothing is set for them
  let busy = false;
  let deleting = false;

  const name = field('Name');
  const topic = field('Topic', { help: 'Optional. It appears next to the name.' });
  const category = Object.assign(el('select'), { id: 'place-category' });
  const categoryHelp = el('p', 'field-help');
  const topicPart = el('div', '', ...topic.nodes);
  const categoryPart = el('div', '', Object.assign(el('label', '', 'Category'), { htmlFor: category.id }), category, categoryHelp);
  const tooOld = el('p', 'field-help', 'To choose what roles can do here, this server needs CaelisLux 0.21.0 or later.');
  $('place-overview').append(...name.nodes, topicPart, categoryPart, tooOld);

  const secret = Object.assign(el('input', 'switch'), { type: 'checkbox', id: 'place-private' });
  secret.setAttribute('role', 'switch');
  const secretLabel = Object.assign(el('label'), { htmlFor: secret.id });
  const secretHelp = el('p', 'setting-summary');
  const follow = el('div', 'place-follow', el('p', 'setting-summary'), button('button button-secondary', '', () => { added.clear(); set('rules', NOTHING); }));
  const own = el('p', 'field-help');
  const people = el('ul', 'place-people');
  people.setAttribute('aria-label', 'For whom');
  const rows = el('div', 'place-rows');
  const none = el('p', 'field-help');
  const add = Object.assign(button('icon-button place-add', '', (event) => addRole(event)), { ariaLabel: 'Add a role', title: 'Add a role' });
  add.append(icon('plus'));
  const manage = button('text-button place-manage', 'Manage roles', () => manageRoles(find().server));
  const help = el('p', 'field-help');
  $('place-permissions').append(follow, el('div', 'setting place-private', el('div', 'setting-row', el('div', 'setting-copy', secretLabel, secretHelp), secret)), own,
    el('div', 'place-desk', el('div', 'place-side', el('div', 'place-side-head', el('span', '', 'Roles'), add), people, manage), rows), none, help,
    el('p', 'field-help', 'If someone has several roles, one ✓ is enough. The owner, admins, and people who can manage channels can always do everything.'));

  const status = el('p', 'place-status');
  status.setAttribute('role', 'status');
  const cancel = button('button button-secondary', 'Cancel', () => panel.close());
  const saveButton = button('button button-primary', 'Save', () => save());
  $('place-footer').append(status, cancel, saveButton);

  /** The server and the place in their newest state, or null when there is nothing to change any more. */
  function find() {
    const server = servers.get(shown?.server);
    const place = (shown?.kind === 'channel' ? server?.channels : server?.categories)?.find(({ id }) => id === shown.id);
    return place && (server.manages || server.state !== 'online') ? { server, place } : null;
  }
  const changed = () => Object.keys(wish).length > 0;
  const value = (place, what) => (what in wish ? wish[what] : place[what]);
  function set(what, next) {
    const found = find();
    if (!found) return;
    if (same(next, found.place[what])) delete wish[what];
    else wish[what] = next;
    tell('');
    render();
  }
  function tell(text, isProblem = false) {
    status.dataset.problem = isProblem ? 'yes' : '';
    setText(status, text);
  }

  /** The rules of this place with what was changed here, its category, and all levels that count here, see access.mjs. */
  function rulesNow({ server, place }) {
    const above = shown.kind === 'channel' ? server.categories.find(({ id }) => id === value(place, 'category')) ?? null : null;
    const rules = value(place, 'rules');
    return { rules, above, everywhere: server.everywhere, levels: levelsOf({ rules }, above, server.everywhere) };
  }
  /** The roles in the list: those for which something is set here or in the category, and those that were added. */
  const listed = (server, { rules, above }) => server.roles.filter(({ id }) => added.has(id) || setFor(rules, id) || setFor(above?.rules, id));
  function addRole(event) {
    const found = find();
    if (!found) return;
    const there = listed(found.server, rulesNow(found));
    openMenu(event, add, 'Add a role', found.server.roles.filter((one) => !there.includes(one)).map((one) => ({ icon: dot(one), label: one.name, action: () => { added.add(role = one.id); render(); } })));
  }
  /** Nothing is set for the role here any more. */
  function removeRole() {
    const found = find();
    if (!found) return;
    added.delete(role);
    set('rules', withoutRole(value(found.place, 'rules'), role));
  }
  function permit(who, what, setting) {
    if (who !== null) added.add(who); // it stays in the list when the last setting goes
    const found = find();
    if (found) set('rules', withSetting(value(found.place, 'rules'), who, what, setting));
  }
  /** Where something that isn't set gets its answer from, in words. */
  function answerOf({ levels, above, everywhere }, what) {
    const roles = role === null ? [] : [role];
    if (what === 'files' && decide(levels, roles, 'write').setting === 'no') return 'No, because they can’t write';
    const { setting, level } = decide(levels, roles, what);
    return `${setting === 'yes' ? 'Yes' : 'No'}, ${level === null ? 'by default' : levels[level] === everywhere ? 'on the whole server' : level === 0 ? 'from Everyone' : `from “${above.name}”`}`;
  }

  function renderPermissions({ server, place }) {
    const channel = shown.kind === 'channel';
    const now = rulesNow({ server, place });
    const { rules, above, everywhere, levels } = now;
    const follows = same(rules, NOTHING);
    follow.hidden = !above;
    if (above) {
      setText(follow.firstChild, follows ? `This channel has the permissions of “${above.name}”. What you set here comes first.` : `What is set here comes first, and the rest is from “${above.name}”.`);
      setText(follow.lastChild, `Use only “${above.name}”`);
      follow.lastChild.hidden = follows;
    }
    setText(help, `With /, nothing is set here. Then the setting of Everyone counts, ${above ? `next the one of “${above.name}”, ` : ''}and last ${everywhere ? 'what is allowed on the whole server' : 'the default'}.`);
    setText(secretLabel, channel ? 'Private channel' : 'Private category');
    secret.checked = isPrivate(levels);
    // Then other roles than those in the list may see it as well.
    const usual = everywhere && levels[decide(levels, [], 'see').level] === everywhere && secret.checked;
    setText(secretHelp, usual ? 'On this server, only some roles can see channels.' : `Only the owner, admins and the roles you allow can see ${channel ? 'it' : 'its channels'}.`);
    const others = channel ? [] : server.channels.filter((one) => one.category === place.id && !same(one.rules, NOTHING)).map((one) => `“${one.name}”`);
    setText(own, channel ? '' : `This counts for all channels in it. ${others.length ? `In ${others.slice(0, 3).join(', ')}${others.length > 3 ? ` and ${others.length - 3} more` : ''}, something else is set, and that comes first.` : 'What is set in a channel comes first.'}`);

    const roles = listed(server, now);
    // For a role that manages channels, there is nothing to choose, so another one is better to start with.
    if (role !== null && !roles.some(({ id }) => id === role)) role = (roles.find((one) => !runsChannels(one)) ?? roles[0])?.id ?? null;
    sync(people, [...roles, { id: null, name: 'Everyone' }], {
      key: ({ id }) => id ?? 'everyone',
      make({ id }) {
        const node = button('place-person', '', () => { role = id; render(); });
        node.append(id === null ? el('span', 'role-dot place-all') : dot({}), el('span', 'place-person-name'));
        return el('li', '', node);
      },
      update(item, one) {
        const node = item.firstChild;
        if (one.id !== null) node.children[0].style.backgroundColor = one.color ?? '';
        setText(node.children[1], one.name);
        node.title = one.name;
        node.setAttribute('aria-current', String(one.id === role));
      },
    });
    setText(none, !server.roles.length ? 'There are no roles yet. With a role, some people can do more here than others, or less.' : roles.length ? '' : 'If some people should be able to do more here than others, or less, add their role with the plus.');
    none.hidden = !none.textContent;
    add.hidden = !server.roles.length;
    add.disabled = roles.length === server.roles.length;
    add.title = add.disabled ? 'All roles are in the list' : 'Add a role';
    manage.hidden = !isAdmin(server);

    // Drawn again only when something is different, and then the choice that was just clicked keeps the focus.
    const person = server.roles.find(({ id }) => id === role) ?? null;
    // What belongs to voice comes first in a voice channel, and isn't there in one for text.
    const VOICE = ['speak', 'share'].filter((what) => server[what === 'speak' ? 'voice' : 'screens']);
    const rest = PERMISSIONS.filter((what) => !['see', 'speak', 'share'].includes(what));
    const words = ['see', ...channel && place.voice ? VOICE : [], ...rest, ...channel ? [] : VOICE];
    const settings = words.map((what) => [what, settingOf(rules, role, what), answerOf(now, what)]);
    const unseen = person && !accessTo(levels, { roles: [role] }).see;
    const removable = person && !setFor(above?.rules, role); // what its category sets keeps it in the list
    const mark = JSON.stringify([role, person?.name, person?.manages, person && givesAll(person), channel, settings, unseen, removable]);
    if (rows.dataset.mark === mark) return;
    rows.dataset.mark = mark;
    const focused = rows.contains(document.activeElement) ? document.activeElement.dataset.choice : null;
    const title = el('h4', '', person ? `What “${person.name}” can do` : 'What everyone can do');
    const remove = removable ? button('text-button place-remove', 'Remove from this list', removeRole) : '';
    if (person && runsChannels(person)) return rows.replaceChildren(title, el('p', 'setting-summary', `${givesAll(person) ? 'This role is for administrators' : 'This role can manage channels'}, so its people can see every channel and do everything there.`), remove);
    const node = ([what, setting, answer]) => {
      const [label, text] = [what === 'see' && !channel ? 'See its channels' : what === 'speak' && channel ? 'Talk' : WORDS[what][0], WORDS[what][1]];
      const group = el('div', 'place-choice', ...CHOICES.map(([option, symbol, caption]) => {
        const chip = button(`place-option place-${option ?? 'open'}`, '', () => permit(role, what, option));
        chip.append(icon(symbol));
        chip.ariaLabel = chip.title = caption;
        chip.setAttribute('role', 'radio');
        chip.setAttribute('aria-checked', String(option === setting));
        chip.dataset.choice = `${what} ${option}`;
        return chip;
      }));
      group.setAttribute('role', 'radiogroup');
      group.ariaLabel = label;
      return el('div', 'place-row', el('div', 'setting-copy', el('span', 'setting-name', label), el('p', 'setting-summary', setting ? text : answer)), group);
    };
    rows.replaceChildren(title, ...settings.map(node),
      unseen ? el('p', 'place-note', `Whoever has only this role can’t see ${channel ? 'this channel' : 'these channels'}.`) : '', remove);
    if (focused) rows.querySelector(`[data-choice="${focused}"]`)?.focus();
  }

  function render() {
    if (!shown || !panel.open) return;
    const found = find();
    if (!found) {
      if (!deleting) say(shown.kind === 'channel' ? 'You can’t change this channel any more.' : 'You can’t change this category any more.');
      return panel.close();
    }
    const { server, place } = found;
    const channel = shown.kind === 'channel';
    // A role that is gone, or a category, can't be saved any more.
    if (wish.rules) for (const { role: id } of wish.rules.roles) if (!server.roles.some((one) => one.id === id)) wish.rules = withoutRole(wish.rules, id);
    if (wish.category && !server.categories.some(({ id }) => id === wish.category)) delete wish.category;

    setText($('place-title'), `${channel ? 'Channel' : 'Category'} “${place.name}”`);
    for (const [input, what] of [[name.input, 'name'], [topic.input, 'topic']]) if (document.activeElement !== input && input.value !== (value(place, what) ?? '')) input.value = value(place, what) ?? '';
    topicPart.hidden = !channel;
    categoryPart.hidden = !channel || !server.arranges || !server.categories.length;
    tooOld.hidden = server.arranges;
    const options = [{ id: '', name: 'None' }, ...server.categories];
    if (category.dataset.list !== JSON.stringify(options.map((one) => [one.id, one.name]))) {
      category.dataset.list = JSON.stringify(options.map((one) => [one.id, one.name]));
      category.replaceChildren(...options.map((one) => Object.assign(el('option', '', one.name), { value: one.id })));
    }
    category.value = value(place, 'category') ?? '';
    setText(categoryHelp, !category.value ? '' : same(value(place, 'rules'), NOTHING) ? 'This channel has the permissions of its category.' : 'What is set in this channel stays. The rest comes from its category.');

    $('tab-place-permissions').hidden = !server.arranges;
    if (!server.arranges && $('place-overview').hidden) choose(tabs[0]);
    if (server.arranges) renderPermissions(found);
    $('place-delete').hidden = !server.manages || (channel && server.channels.length < 2);
    setText($('place-delete-text'), channel ? 'Delete channel' : 'Delete category');
    if (!status.dataset.problem) setText(status, server.state !== 'online' ? 'You’re not connected to this server right now.' : changed() ? 'Not saved yet' : '');
    saveButton.disabled = busy || !changed() || !server.manages;
    cancel.disabled = busy;
  }

  async function save() {
    const found = find();
    if (busy || !found || !changed()) return;
    const { server, place } = found;
    const channel = shown.kind === 'channel';
    tell('');
    try {
      const change = { server: server.id, [shown.kind]: place.id, name: need((channel ? cleanChannelName : cleanCategoryName)(value(place, 'name')), channel ? `Channel names have 1 to ${LIMITS.channelMax} characters.` : `Names of categories have 1 to ${LIMITS.channelMax} characters.`),
        ...channel && { topic: need(cleanTopic(value(place, 'topic')), `A topic has up to ${LIMITS.topicMax} characters.`) }, ...'category' in wish && { category: wish.category }, ...'rules' in wish && { rules: wish.rules } };
      const send = async () => {
        await ask(`${shown.kind}/change`, change);
        wish = {};
        panel.close();
        say('Saved.');
      };
      const before = channel && levelsOf(place, server.categories.find(({ id }) => id === place.category), server.everywhere);
      if ('category' in wish && letsMoreIn(before, rulesNow(found).levels)) return moreSeeDialog(place, 'Save', send);
      busy = true;
      render();
      await send();
    } catch (error) { tell(error.message, true); } finally {
      busy = false;
      render();
    }
  }

  name.input.addEventListener('input', () => set('name', name.input.value));
  topic.input.addEventListener('input', () => set('topic', topic.input.value));
  for (const { input } of [name, topic]) input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void save(); } });
  category.addEventListener('change', () => set('category', Number(category.value) || null));
  secret.addEventListener('change', () => {
    const found = find();
    if (!found) return;
    // Without the switch, it's open again if that is usual here, and otherwise it has to be a yes.
    const [, ...above] = rulesNow(found).levels;
    permit(null, 'see', secret.checked ? 'no' : isPrivate(above) ? 'yes' : null);
  });
  $('place-delete').addEventListener('click', () => {
    const { server, place } = find();
    deleting = true;
    (shown.kind === 'channel' ? deleteChannelDialog : deleteCategoryDialog)(server, place);
  });

  /** Closing by accident shouldn't lose what was changed. "Cancel" means it. */
  function tryClose() {
    if (busy) return;
    if (!changed()) return panel.close();
    confirmDialog('Discard your changes?', 'Everything stays the way it was.', 'Discard', () => panel.close());
  }
  guard(panel, $('place-close'), tryClose);
  panel.addEventListener('close', (event) => {
    if (event.target !== panel || panel.open) return;
    shown = null;
    wish = {};
  });

  function open(kind, server, place, tab) {
    shown = { server: server.id, kind, id: place.id };
    wish = {};
    role = undefined;
    added.clear();
    deleting = false;
    tell('');
    delete rows.dataset.mark;
    for (const input of [name.input, topic.input]) input.value = '';
    choose(tabs[tab === 'permissions' ? 1 : 0]);
    if (!panel.open) panel.showModal();
    render();
    if (tab !== 'permissions') name.input.focus();
  }
  return {
    channel: (server, channel, tab) => open('channel', server, channel, tab),
    category: (server, category, tab) => open('category', server, category, tab),
    /** A server has changed, and this window may show something of it. */
    changed(server) { if (shown?.server === server.id) render(); },
  };
}
