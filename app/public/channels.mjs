import { NOTHING, decide, isPrivate, letsMoreIn, levelsOf, withSetting } from '/shared/access.mjs';
import { LIMITS, cleanCategoryName, cleanChannelName } from '/shared/text.mjs';
import { ask } from './api.mjs';
import { groupsOf, orderOf, putCategory, putChannel, sameOrder, stepCategory, stepChannel } from './arrange.mjs';
import { askDialog, choices, confirmDialog, field, form, need, openDialog } from './dialogs.mjs';
import { $, badge, button, complain, el, icon, say, setText, sync } from './dom.mjs';
import { makeSortable } from './dragging.mjs';
import { openMenu } from './menu.mjs';
import { dot, runsChannels } from './roles.mjs';

/** The channels of a server in their categories: the list, its menus, and the windows for making and deleting them. */

// ---- The windows ----

export function deleteChannelDialog(server, channel) {
  confirmDialog(`Delete “${channel.name}”?`, 'All its messages are deleted for everyone. This can’t be undone.', 'Delete channel', async () => {
    await ask('channel/delete', { server: server.id, channel: channel.id });
    say(`“${channel.name}” was deleted.`);
  });
}

export function deleteCategoryDialog(server, category) {
  confirmDialog(`Delete the category “${category.name}”?`, 'Its channels stay, with all messages. What people can do there stays the same, too.', 'Delete category', async () => {
    await ask('category/delete', { server: server.id, category: category.id });
    say(`“${category.name}” was deleted.`);
  });
}
/** Asks before a channel opens for more people because of its new category. */
export function moreSeeDialog(channel, label, action) {
  askDialog(`Let more people see “${channel.name}”?`, 'What isn’t set in the channel itself comes from its category. In its new place, more people can see it, with everything that was written there.', label, action,
    el('p', 'field-help', 'To keep it as it is, choose in the channel’s permissions who can see it first.'));
}

/** The check for a channel or category that only some can see. rules() leaves everything else open. */
function privateFields(server, kind) {
  const check = Object.assign(el('input'), { type: 'checkbox', ariaLabel: `Private ${kind}` });
  const ticked = new Set();
  const box = el('div', 'access-roles', ...server.roles.map((role) => {
    const [{ id, name, color }, manages] = [role, runsChannels(role)];
    // Whoever can manage channels sees them all, so there is nothing to choose.
    const input = Object.assign(el('input'), { type: 'checkbox', checked: manages, disabled: manages });
    input.addEventListener('change', () => { if (input.checked) ticked.add(id); else ticked.delete(id); });
    return Object.assign(el('label', 'dialog-check', input, el('span', 'role-line', dot({ color }), name)), { title: role.manages ? 'Can manage channels, so they see all of them' : manages ? 'Administrators see all channels' : '' });
  }));
  const none = el('p', 'field-help private-note', 'There are no roles yet, so only the owner and admins will see it. You make roles in the server settings.');
  const show = () => {
    box.hidden = !check.checked || !server.roles.length;
    none.hidden = !check.checked || server.roles.length > 0;
  };
  check.addEventListener('change', show);
  show();
  return {
    nodes: [el('label', 'dialog-check private-check', check, el('span', '', `Private ${kind}`, el('small', '', `Only the owner, admins and the roles you choose can see ${kind === 'channel' ? 'it' : 'its channels'}.`))), box, none],
    rules: () => (check.checked ? [...ticked].reduce((rules, role) => withSetting(rules, role, 'see', 'yes'), withSetting(NOTHING, null, 'see', 'no')) : NOTHING),
  };
}

/** Makes a channel, in a category if one is given. Everything else about it can be changed later. */
export function createChannelDialog(server, category, onCreated) {
  const name = field('Name', { placeholder: 'For example: music' });
  name.input.dataset.first = '';
  const levels = levelsOf(null, category, server.everywhere);
  const closed = isPrivate(levels);
  const access = server.arranges && !closed ? privateFields(server, 'channel') : null;
  const kind = server.voice ? choices('Type', [['Text', 'text'], ['Voice', 'voice']], 'text') : null;
  openDialog(category ? `Create a channel in “${category.name}”` : 'Create a channel', form([...name.nodes, ...kind?.nodes ?? [], ...access?.nodes ?? [], closed ? el('p', 'field-help', category && decide(levels, [], 'see').level === 0 ? `“${category.name}” is private, so only those who can see it will see this channel.` : 'On this server, not everyone can see channels. You can change that for this one in its permissions.') : null].filter(Boolean), 'Create channel', async (leave) => {
    const wish = { server: server.id, name: need(cleanChannelName(name.input.value), `Channel names have 1 to ${LIMITS.channelMax} characters.`), topic: '', ...kind && { kind: kind.value } };
    const { channel } = await ask('channel/create', { ...wish, ...server.arranges && { category: category?.id ?? null, rules: access?.rules() ?? NOTHING } });
    onCreated(channel);
    leave();
  }));
}

export function createCategoryDialog(server) {
  const name = field('Name', { placeholder: 'For example: Games' });
  name.input.dataset.first = '';
  const closed = isPrivate(levelsOf(null, null, server.everywhere));
  const access = closed ? null : privateFields(server, 'category');
  openDialog('Create a category', form([...name.nodes, ...access?.nodes ?? [el('p', 'field-help', 'On this server, not everyone can see channels. You can change that for this category in its permissions.')]], 'Create category', async (leave) => {
    await ask('category/create', { server: server.id, name: need(cleanCategoryName(name.input.value), `Names of categories have 1 to ${LIMITS.channelMax} characters.`), rules: access?.rules() ?? NOTHING });
    leave();
  }));
}

// ---- The list ----

/**
 * `server()` gives the server that is open, and `open(id, { chat })` shows one of its channels, a voice channel also with its chat. `create(server, category)` makes one, and
 * `edit` is the window for changing a channel or a category, see place-panel.mjs. `voice` is for voice channels, see voice.mjs.
 */
export function createChannelList({ server, open, create, edit, voice }) {
  const list = $('channel-list');
  let shown = []; // the rows: { category, folded, unread } or { channel }
  const keyOf = (row) => (row.category ? `category ${row.category.id}` : `${server().id}/${row.channel.id}`);
  const arranges = (current) => current.manages && current.arranges;

  /** Asks the server for a new order. If more people can see a channel in its new category, you're asked first. */
  function apply(current, groups, next) {
    if (!next || sameOrder(groups, next)) return;
    const levelsIn = (list, channel) => levelsOf(channel, list.find(({ channels }) => channels.includes(channel))?.category, current.everywhere);
    const opened = current.channels.filter((channel) => letsMoreIn(levelsIn(groups, channel), levelsIn(next, channel)));
    const closed = current.channels.find((channel) => letsMoreIn(levelsIn(next, channel), levelsIn(groups, channel)));
    const save = async () => {
      await ask('channel/order', { server: current.id, order: orderOf(next) });
      if (closed) say(`Fewer people can see “${closed.name}” now, because of its category.`);
    };
    if (!opened.length) return void save().catch(complain);
    moreSeeDialog(opened[0], 'Move it', save);
  }
  /** Moves something, by the time of the click. */
  const move = (current, change) => () => {
    const now = server();
    if (now?.id !== current.id || !arranges(now)) return;
    const groups = groupsOf(now);
    apply(now, groups, change(groups));
  };
  const steps = (current, step, id) => [[-1, 'up', 'Move up'], [1, 'down', 'Move down']].filter(([way]) => step(groupsOf(current), id, way)).map(([way, symbol, label]) => ({ icon: symbol, label, action: move(current, (groups) => step(groups, id, way)) }));

  /** The right-click menu of a channel: for those who may change it, and in a voice channel for everyone. */
  function channelMenu(event, node, id) {
    const current = server();
    const talks = current.state === 'online' && current.channels.some((one) => one.id === id && one.voice);
    if (!current.manages && !talks) return;
    // By the time of the click, the channel may have a new name or be gone.
    const act = (work) => () => {
      const entry = server()?.id === current.id && server().channels.find((one) => one.id === id);
      if (entry) work(server(), entry);
    };
    openMenu(event, node, 'Channel', [
      ...talks ? [voice.isIn(current.id, id) ? { icon: 'hang-up', label: 'Leave voice', action: voice.leave } : { icon: 'voice', label: 'Join voice', action: act((now, channel) => { open(channel.id); voice.join(now.id, channel.id); }) },
        { icon: 'chat', label: 'Open the chat only', action: act((_now, channel) => open(channel.id, { chat: true })) }] : [],
      ...current.manages ? [...talks ? ['line'] : [], { icon: 'edit', label: 'Edit channel', action: act(edit.channel) },
      ...current.arranges ? [{ icon: 'shield', label: 'Permissions', action: act((now, channel) => edit.channel(now, channel, 'permissions')) }, ...steps(current, stepChannel, id)] : [],
      ...current.channels.length > 1 ? [{ icon: 'trash', label: 'Delete channel', danger: true, action: act(deleteChannelDialog) }] : []] : [],
    ]);
  }
  function categoryMenu(event, node, id) {
    const current = server();
    if (!arranges(current)) return;
    const act = (work) => () => {
      const entry = server()?.id === current.id && server().categories.find((one) => one.id === id);
      if (entry) work(server(), entry);
    };
    openMenu(event, node, 'Category', [
      { icon: 'plus', label: 'Create channel', action: act(create) },
      { icon: 'edit', label: 'Edit category', action: act(edit.category) },
      { icon: 'shield', label: 'Permissions', action: act((now, category) => edit.category(now, category, 'permissions')) },
      ...steps(current, stepCategory, id),
      { icon: 'trash', label: 'Delete category', danger: true, action: act(deleteCategoryDialog) },
    ], { focus: node.querySelector('button') });
  }

  /** The menu of an empty space in the list. */
  $('channel-column').addEventListener('contextmenu', (event) => {
    const current = server();
    if (!current?.manages || !event.target.closest('.contacts-scroll, .contacts-actions') || event.target.closest('li, button')) return;
    const act = (work) => () => { if (server()?.id === current.id) work(server()); };
    openMenu(event, $('channel-column'), 'Channels', [
      { icon: 'plus', label: 'Create channel', action: act((now) => create(now)) },
      ...current.arranges ? [{ icon: 'folder', label: 'Create category', action: act(createCategoryDialog) }] : [],
    ], { focus: $('server-menu') });
  });

  function makeCategory({ category: { id } }) {
    const name = button('category-name', '', () => {
      const current = server();
      ask('category/fold', { server: current.id, category: id, on: !current.folded.includes(id) }).catch(complain);
    });
    name.append(icon('next'), el('span', 'category-label'));
    const node = el('li', 'category-row', name);
    const more = button('category-button category-more', '', (event) => categoryMenu(event, node, id));
    const add = button('category-button', '', () => {
      const category = server().categories.find((one) => one.id === id);
      if (category) create(server(), category);
    });
    for (const [one, symbol] of [[more, 'more'], [add, 'plus']]) {
      one.append(icon(symbol));
      one.dataset.noDrag = '';
    }
    node.append(more, add);
    node.addEventListener('contextmenu', (event) => categoryMenu(event, node, id));
    return node;
  }
  function makeChannel({ channel: { id, voice: talks } }) {
    const node = el('button', 'contact-item channel-item', el('span', 'channel-symbol'), el('span', 'contact-name'));
    node.type = 'button';
    node.addEventListener('click', () => {
      open(id);
      if (talks) voice.join(server().id, id);
    });
    node.addEventListener('contextmenu', (event) => channelMenu(event, node, id));
    return el('li', '', node, talks ? Object.assign(el('ul', 'voice-people'), { ariaLabel: 'In this voice channel' }) : null);
  }

  makeSortable(list, {
    canDrag: (row) => Boolean(server()?.arranges) && arranges(server()) && shown.some((one) => keyOf(one) === row.dataset.key),
    drop(row, below) {
      const current = server();
      const groups = groupsOf(current);
      const rows = shown.filter((one) => keyOf(one) !== row.dataset.key);
      const moved = shown.find((one) => keyOf(one) === row.dataset.key);
      const at = below ? rows.findIndex((one) => keyOf(one) === below.dataset.key) : rows.length;
      const above = rows[at - 1]; // it goes below this one
      const group = !above ? 0 : groups.findIndex(({ category, channels }) => (above.category ? category?.id === above.category.id : channels.includes(above.channel)));
      if (moved.category) return apply(current, groups, putCategory(groups, moved.category.id, group + 1));
      const place = !above ? 0 : above.category ? (above.folded ? groups[group].channels.length : 0) : groups[group].channels.indexOf(above.channel) + 1;
      apply(current, groups, putChannel(groups, moved.channel.id, groups[group].category?.id ?? null, place));
    },
  });

  return {
    /** `here` is the channel that is open. A folded category still shows that one, and those with something new or with people talking. */
    render(here) {
      const current = server();
      const manages = arranges(current);
      $('channel-column').classList.toggle('manages', current.manages); // there is always some empty space for a right click then
      shown = groupsOf(current).flatMap(({ category, channels }) => {
        const folded = Boolean(category) && current.folded.includes(category.id);
        return [...category ? [{ category, folded }] : [], ...channels.filter((one) => !folded || one.unread > 0 || one === here || one.people?.length > 0).map((channel) => ({ channel }))];
      });
      sync(list, shown, {
        key: keyOf,
        make: (row) => (row.category ? makeCategory(row) : makeChannel(row)),
        update(item, { category, folded, channel }) {
          const node = item.firstChild;
          if (category) {
            setText(node.querySelector('.category-label'), category.name);
            node.title = category.name;
            node.setAttribute('aria-expanded', String(!folded));
            const [, more, add] = item.children;
            more.hidden = add.hidden = !manages;
            more.ariaLabel = more.title = `Options for ${category.name}`;
            add.ariaLabel = add.title = `Create a channel in ${category.name}`;
            return;
          }
          setText(node.querySelector('.contact-name'), channel.name);
          node.title = [channel.topic || channel.name, channel.limited && 'Only some people can see it'].filter(Boolean).join(' · ');
          const symbol = channel.voice ? 'voice' : channel.limited ? 'lock' : 'hash';
          if (node.dataset.symbol !== symbol) {
            node.dataset.symbol = symbol;
            node.querySelector('.channel-symbol').replaceChildren(icon(symbol));
          }
          node.classList.toggle('selected', channel === here);
          node.classList.toggle('has-unread', channel.unread > 0);
          node.setAttribute('aria-current', String(channel === here));
          badge(node, channel.unread);
          if (channel.voice) voice.renderPeople(item.lastChild, current, channel);
        },
      });
    },
  };
}
