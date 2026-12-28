import { ADMIN, OPEN_POWERS, PERMISSIONS, POWERS, givesAll } from '/shared/access.mjs';
import { LIMITS, cleanRoleName, nameKey } from '/shared/text.mjs';
import { ask } from './api.mjs';
import { closeDialog, confirmDialog, field, guard, makeSwitch, openDialog } from './dialogs.mjs';
import { $, button, complain, el, icon, makeTabs, say, setText, sync } from './dom.mjs';
import { makeSortable } from './dragging.mjs';
import { openMenu } from './menu.mjs';
import { fullName, rolesOf } from './names.mjs';
import { TONES, paintFace } from './pictures.mjs';
import { isAdmin, isOwner } from './rights.mjs';
import { PEOPLE, WORDS, canGive, canGiveRole, describePowers, dot } from './roles.mjs';

/**
 * The window for the roles of a server: how they look, what they and everyone can do on the whole server, and who has
 * them. And the small one for the roles of one person. What is different in a channel or category is chosen there, see
 * place-panel.mjs.
 */

const FIELDS = ['name', 'color', 'apart', 'manages', 'can', 'powers'];
const same = (a, b) => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((word) => b.includes(word)) : a === b);
const count = (number) => (number === 1 ? '1 person' : `${number} people`);

/** `servers` are those in the list, each always in its newest state. `back(server)` leads to the settings of a server. */
export function createRolesPanel({ servers, back }) {
  const panel = $('roles-panel');
  const list = $('role-list');
  const { tabs, choose } = makeTabs($('role-tabs'));
  const [overviewTab, , peopleTab] = tabs;
  let shown = null; // the ID of the server
  let role = null; // the one on the right, or null for everyone
  let coming = null; // a role that was just made, until the server tells about it
  let had = new Set(); // who had the role when it was opened. They come first, and nobody jumps around at a tick
  const wishes = new Map(); // role, or null for everyone -> what was changed and not saved yet
  const sent = new Set(); // those that are saved. Their wishes stay until the news of them is here
  let busy = false;

  // ---- What is in the window ----

  const name = field('Name');
  const own = Object.assign(el('input', 'color-input'), { type: 'color', ariaLabel: 'Another colour', title: 'Another colour' });
  const plain = button('chip-button', 'None', () => set('color', null));
  const swatches = TONES.map((tone, index) => Object.assign(button(`avatar-swatch avatar-${index}`, '', () => set('color', tone)), { ariaLabel: `Colour ${index + 1}` }));
  const colors = el('div', 'color-row role-colors', plain, ...swatches, own);
  colors.setAttribute('role', 'group');
  colors.setAttribute('aria-label', 'Colour');

  const apart = makeSwitch('role-apart', 'Their own group in the list of members', 'Below the name of the role, above the others', (on) => set('apart', on));
  const lookHelp = el('p', 'field-help', 'If someone has several roles, the upper one in the list counts for the colour and the group. To move a role, drag it or use the arrows.');
  $('role-overview').append(...name.nodes, el('span', 'field-label', 'Colour'), colors, el('p', 'field-help', 'For the names of the people who have it.'), el('div', 'sheet-card', apart.node), lookHelp);

  /** Switches for words in a list. */
  const wordSwitches = (what, words, texts) => words.map((word) => ({ word, ...makeSwitch(`role-${what}-${word}`, ...texts(word), (on) => {
    const now = current()[what].filter((one) => one !== word);
    set(what, on ? [...now, word] : now);
  }) }));
  const canRows = wordSwitches('can', PERMISSIONS, (word) => (word === 'see' ? ['See channels', WORDS.see[1]] : WORDS[word]));
  const manages = makeSwitch('role-manages', 'Manage channels', 'See, create, change and delete all channels and categories, and decide what each role can do there', (on) => set('manages', on));
  const powerRows = wordSwitches('powers', POWERS, (word) => PEOPLE[word]);
  const canHelp = el('p', 'field-help role-lead');
  const canCard = el('div', 'sheet-card', el('h4', '', 'Channels'), ...canRows.map(({ node }) => node), manages.node);
  const closed = el('p', 'place-note', 'Without “See channels”, people see no channel until they have a role that lets them.');
  const powerCard = el('div', 'sheet-card', el('h4', '', 'User moderation'), ...powerRows.map(({ node }) => node));
  const safe = el('p', 'field-help', 'With this, nobody can kick, ban or mute the owner, an admin, or someone whose role lets them do the same or manage channels.');
  const admin = makeSwitch('role-admin', 'Administrator', 'Do everything in this list, and change the server and its roles', (on) => (on ? askForAll() : set('powers', current().powers.filter((word) => word !== ADMIN))));
  const adminWarning = el('span');
  const adminCard = el('div', 'sheet-card role-admin', admin.node, el('p', 'role-warning', icon('warning'), adminWarning));
  const tooOld = el('p', 'field-help');
  $('role-permissions').append(canHelp, canCard, closed, powerCard, safe, adminCard, tooOld);

  const search = Object.assign(el('input', 'dialog-search'), { type: 'search', placeholder: 'Find someone', ariaLabel: 'Find someone', autocomplete: 'off', spellcheck: false });
  const people = el('ul', 'sheet-card role-people');
  const nobody = el('p', 'field-help', 'Nobody has this name.');
  $('role-people').append(el('p', 'field-help role-lead', 'Tick everyone who should have this role. That works at once.'), search, people, nobody);

  const up = $('role-up');
  const down = $('role-down');
  const status = el('p', 'place-status');
  status.setAttribute('role', 'status');
  const cancel = button('button button-secondary', 'Close', () => panel.close());
  const saveButton = button('button button-primary', 'Save', () => save());
  $('roles-footer').append(status, cancel, saveButton);

  // ---- What is saved, and what was changed ----

  /** The server in its newest state, or null when there is nothing to change any more. */
  function find() {
    const server = servers.get(shown);
    return server && (server.state !== 'online' || isAdmin(server)) ? server : null;
  }
  /** What the server knows of a role, or of everyone (null). */
  function saved(server, id) {
    if (id === null) return { name: 'Everyone', can: server.everywhere?.everyone.yes ?? [], powers: server.powers?.everyone ?? [] };
    return { ...server.roles.find((one) => one.id === id), can: server.everywhere?.roles.find((one) => one.role === id)?.yes ?? [] };
  }
  const wished = (server, id) => ({ ...saved(server, id), ...wishes.get(id) });
  const current = () => wished(find(), role);
  const unsaved = () => [...wishes.keys()].filter((id) => !sent.has(id));
  function tell(text, isProblem = false) {
    status.dataset.problem = isProblem ? 'yes' : '';
    setText(status, text);
  }
  function set(what, next) {
    const server = find();
    if (!server) return;
    wishes.set(role, { ...wishes.get(role), [what]: next });
    sent.delete(role);
    tell('');
    render();
  }
  /** Forgets wishes that are the same as what the server has, and those for roles that are gone. */
  function tidy(server) {
    for (const [id, wish] of wishes) {
      const exists = id === null || server.roles.some((one) => one.id === id);
      const now = exists && saved(server, id);
      const rest = Object.entries(wish).filter(([what, value]) => exists && !same(value, now[what]));
      if (rest.length) wishes.set(id, Object.fromEntries(rest));
      else { wishes.delete(id); sent.delete(id); }
    }
  }

  // ---- Drawing it ----

  function select(id, { tab = null } = {}) {
    role = id;
    const server = find();
    had = new Set(server?.members.filter(({ roles }) => roles.includes(id)).map((member) => member.id));
    search.value = '';
    if (tab) choose(tab);
    $('role-panes').scrollTop = 0;
    render();
  }

  function renderList(server) {
    const places = server.roles.map(({ id }) => id);
    sync(list, [...server.roles, ...server.everywhere ? [{ id: null }] : []], {
      key: ({ id }) => id ?? 'everyone',
      make({ id }) {
        const node = button('place-person', '', () => select(id));
        node.append(id === null ? el('span', 'role-dot place-all') : dot({}), el('span', 'place-person-name'), el('span', 'role-count'));
        if (id !== null) node.addEventListener('contextmenu', (event) => openRoleMenu(event, node, id));
        const row = el('li', id === null ? 'role-everyone' : '', node);
        row.dataset.role = id ?? '';
        return row;
      },
      update(row, { id }) {
        const node = row.firstChild;
        const one = wished(server, id);
        const number = server.members.filter(({ roles }) => roles.includes(id)).length;
        if (id !== null) node.children[0].style.backgroundColor = one.color ?? '';
        setText(node.children[1], one.name.trim() || 'No name');
        setText(node.children[2], id === null ? '' : String(number));
        node.title = id === null ? 'What people can do without a role' : `${one.name} · ${count(number)}`;
        node.ariaLabel = one.name;
        node.classList.toggle('unsaved', wishes.has(id) && !sent.has(id));
        node.setAttribute('aria-current', String(id === role));
      },
    });
    const at = places.indexOf(role);
    up.hidden = down.hidden = role === null || places.length < 2;
    up.disabled = at <= 0;
    down.disabled = at === places.length - 1;
    $('role-add').disabled = busy || places.length >= LIMITS.roles || server.state !== 'online';
    $('role-add').title = places.length >= LIMITS.roles ? `A server has up to ${LIMITS.roles} roles` : 'New role';
    $('role-none').hidden = places.length > 0;
    $('role-delete').hidden = !canDelete(server, role);
  }

  function renderPermissions(server, one) {
    const everyone = role === null;
    const all = !everyone && givesAll(one); // then there is nothing else to choose
    const [canAll, powersAll] = [server.everywhere?.everyone.yes ?? [], server.powers?.everyone ?? []];
    canHelp.hidden = !server.everywhere;
    setText(canHelp, all ? 'Administrators can do everything, so there is nothing else to choose. The switch for that is at the bottom.' : `This counts in all channels${everyone ? ', also for people without a role' : ''}. What is set for a channel or category comes first.`);
    for (const { word, node, input, text, say: describe } of canRows) {
      node.hidden = !server.everywhere || (word === 'speak' && !server.voice) || (word === 'share' && !server.screens);
      input.checked = all || Boolean(one.manages) || one.can.includes(word); // whoever manages channels can do all of it
      input.disabled = all || Boolean(one.manages);
      describe(!everyone && !input.checked && canAll.includes(word) ? 'Everyone can do this already' : text);
    }
    manages.node.hidden = everyone;
    manages.input.checked = all || Boolean(one.manages);
    manages.input.disabled = all;
    closed.hidden = !everyone || one.can.includes('see');
    powerCard.hidden = !server.powers;
    for (const { word, node, input, text, say: describe } of powerRows) {
      node.hidden = (everyone && !OPEN_POWERS.includes(word)) || (word === 'mute' && !server.voice);
      input.checked = all || one.powers.includes(word);
      input.disabled = all;
      describe(!everyone && !input.checked && powersAll.includes(word) ? 'Everyone can do this already' : text);
    }
    safe.hidden = everyone || all || !server.powers || !one.powers.some((word) => !OPEN_POWERS.includes(word));
    adminCard.hidden = everyone || !server.leaders;
    admin.input.checked = all;
    admin.input.disabled = !isOwner(server);
    setText(adminWarning, `This gives all permissions. ${isOwner(server) ? 'Only give it to people you trust completely.' : 'Only the owner can change it.'}`);
    tooOld.hidden = server.voice;
    setText(tooOld, 'To choose more here, this server needs CaelisLux 0.25.0 or later.');
  }

  function renderPeople(server) {
    search.hidden = server.members.length < 9;
    const words = search.value.trim().toLowerCase();
    const found = server.members.filter((member) => fullName(member).toLowerCase().includes(words));
    people.hidden = !found.length;
    nobody.hidden = Boolean(found.length);
    sync(people, found.sort((a, b) => had.has(b.id) - had.has(a.id) || a.name.localeCompare(b.name)), {
      key: ({ id }) => id,
      make({ id }) {
        const input = Object.assign(el('input'), { type: 'checkbox' });
        input.addEventListener('change', async () => {
          input.disabled = true;
          try { await ask('member/give', { server: shown, member: id, role, on: input.checked }); } catch (error) {
            input.checked = !input.checked;
            tell(error.message, true);
          }
          render();
        });
        return el('li', '', el('label', 'role-person', el('span', 'contact-avatar role-person-face'), el('span', 'role-person-name'), input));
      },
      update(row, member) {
        const [face, label, input] = row.firstChild.children;
        paintFace(face, { ...member, server: server.id });
        setText(label, fullName(member));
        input.ariaLabel = fullName(member); // without the letter in the picture
        input.checked = member.roles.includes(role);
        input.disabled = !canGiveRole(server, member, saved(server, role));
        row.title = !input.disabled || server.state !== 'online' ? '' : canGive(server, member) ? 'Only the owner can give this role to someone.' : 'Only the owner can change the roles of the owner and other admins.';
      },
    });
  }

  function render() {
    if (shown === null || !panel.open) return;
    const server = find();
    if (!server) {
      say('You can’t change the roles here any more.');
      return panel.close();
    }
    tidy(server);
    if (coming !== null && server.roles.some(({ id }) => id === coming)) {
      const made = coming;
      coming = null;
      select(made, { tab: overviewTab });
      name.input.focus();
      return name.input.select();
    }
    if (role !== null && !server.roles.some(({ id }) => id === role)) return select(server.roles[0]?.id ?? null);

    renderList(server);
    const everyone = role === null;
    const nothing = everyone && !server.everywhere; // no roles yet, on a server from before 0.22.0
    const one = wished(server, role);
    setText($('roles-title'), `Roles on ${server.name}`);
    $('role-top').hidden = $('role-panes').hidden = nothing;
    $('role-face').replaceChildren(everyone ? el('span', 'role-dot place-all') : dot(one));
    setText($('role-name'), one.name.trim() || 'No name');
    setText($('role-about'), everyone ? 'What people can do without a role' : `${count(server.members.filter(({ roles }) => roles.includes(role)).length)}${describePowers(one)}`);
    $('role-tabs').hidden = everyone;
    if (everyone) for (const [id, hidden] of [['role-overview', true], ['role-permissions', false], ['role-people', true]]) $(id).hidden = hidden;
    else choose(tabs.find((tab) => tab.getAttribute('aria-selected') === 'true') ?? overviewTab);

    if (!everyone) {
      if (document.activeElement !== name.input && name.input.value !== one.name) name.input.value = one.name;
      plain.classList.toggle('active', !one.color);
      plain.setAttribute('aria-pressed', String(!one.color));
      swatches.forEach((node, index) => { node.classList.toggle('active', TONES[index] === one.color); node.setAttribute('aria-pressed', String(TONES[index] === one.color)); });
      own.classList.toggle('active', Boolean(one.color) && !TONES.includes(one.color));
      if (document.activeElement !== own) own.value = one.color ?? TONES[0];
      apart.input.checked = one.apart;
      lookHelp.hidden = server.roles.length < 2;
      renderPeople(server);
    }
    if (!nothing) renderPermissions(server, one);

    const changes = unsaved().length;
    if (!status.dataset.problem) setText(status, server.state !== 'online' ? 'You’re not connected to this server right now.' : busy ? 'Saving…' : changes ? 'Not saved yet' : status.textContent === 'Saved.' ? 'Saved.' : '');
    setText(cancel, changes ? 'Cancel' : 'Close');
    saveButton.disabled = busy || !changes || server.state !== 'online';
    cancel.disabled = busy;
  }

  // ---- Changing something ----

  /** Only the owner decides about roles for administrators. */
  const canDelete = (server, id) => id !== null && (isOwner(server) || !givesAll(saved(server, id)));
  /** All permissions at once: that's asked first. It counts when it's saved, like everything here. */
  function askForAll() {
    render(); // the switch goes back until there is a yes
    const [one, id] = [current(), role];
    const number = find().members.filter(({ roles }) => roles.includes(id)).length;
    confirmDialog(`Give “${one.name.trim() || 'this role'}” all permissions?`, `Everyone with this role becomes an admin${number ? `. Right now, that’s ${count(number)}` : ''}. They can read every channel, delete messages, kick and ban members, and change this server and its roles.`, 'Give all permissions', () => {
      if (role === id) set('powers', [...current().powers.filter((word) => word !== ADMIN), ADMIN]);
    });
  }

  /** Saves the changes to all roles, one after the other. A problem leads to the role that has it. */
  async function save() {
    const server = find();
    if (busy || !server || !unsaved().length) return;
    tell('');
    busy = true;
    render();
    let at = null;
    try {
      for (const id of unsaved()) {
        at = id;
        const [wish, one] = [wishes.get(id), wished(server, id)];
        // Words that didn't change stay out, so nobody takes back what another admin has just done.
        const words = { ...'can' in wish && { can: one.can }, ...'powers' in wish && { powers: one.powers } };
        if (id === null) await ask('role/everyone', { server: server.id, can: one.can, ...words });
        else {
          const clean = cleanRoleName(one.name);
          if (!clean) throw new Error(`Names of roles have 1 to ${LIMITS.channelMax} characters.`);
          await ask('role/change', { server: server.id, role: id, name: clean, color: one.color, apart: one.apart, manages: one.manages, ...words });
          if ('name' in wish) wishes.set(id, { ...wish, name: clean });
        }
        sent.add(id);
      }
      tell('Saved.');
      // Normally, the news comes at once. Should someone else have changed the same, what the server says counts.
      setTimeout(() => { for (const id of sent) wishes.delete(id); sent.clear(); render(); }, 2000);
    } catch (error) {
      if (role !== at) select(at);
      if (at !== null && !cleanRoleName(current().name)) { choose(overviewTab); name.input.focus(); }
      tell(error.message, true);
    } finally {
      busy = false;
      render();
    }
  }

  /** Makes a role that can do nothing yet, and lets you name it. */
  async function create() {
    const server = find();
    if (busy || !server) return;
    const taken = new Set(server.roles.map((one) => nameKey(one.name)));
    let title = 'New role';
    for (let number = 2; taken.has(nameKey(title)); number++) title = `New role ${number}`;
    busy = true;
    tell('');
    try {
      ({ role: coming } = await ask('role/create', { server: server.id, name: title, color: TONES[server.roles.length % TONES.length], apart: true, manages: false }));
    } catch (error) { tell(error.message, true); }
    busy = false;
    render();
  }

  /** Gives the roles a new order, at once: `id` goes to the place that `to(order, at)` says. */
  function move(id, to) {
    const server = find();
    const order = server?.roles.map((one) => one.id) ?? [];
    const at = order.indexOf(id);
    if (at < 0) return;
    order.splice(at, 1);
    order.splice(to(order, at), 0, id);
    if (order.every((one, index) => one === server.roles[index].id)) return;
    ask('role/order', { server: server.id, roles: order }).catch(complain);
  }
  const shift = (id, step) => move(id, (order, at) => Math.min(order.length, Math.max(0, at + step)));
  function remove(id) {
    const server = find();
    if (server) confirmDialog(`Delete the role “${saved(server, id).name}”?`, 'Everyone who has it loses it. Channels that only this role opened stay closed for others. What was only forbidden for this role is allowed again.', 'Delete role',
      () => ask('role/delete', { server: server.id, role: id }));
  }
  function openRoleMenu(event, node, id) {
    const at = find()?.roles.findIndex((one) => one.id === id) ?? -1;
    if (at < 0) return;
    openMenu(event, node, saved(find(), id).name, [
      at > 0 && { icon: 'up', label: 'Move up', action: () => shift(id, -1) },
      at < find().roles.length - 1 && { icon: 'down', label: 'Move down', action: () => shift(id, 1) },
      canDelete(find(), id) && { icon: 'trash', label: 'Delete role', danger: true, action: () => remove(id) },
    ].filter(Boolean));
  }

  name.input.addEventListener('input', () => set('name', name.input.value));
  name.input.addEventListener('blur', () => render());
  name.input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void save(); } });
  own.addEventListener('input', () => set('color', own.value));
  search.addEventListener('input', () => render());
  peopleTab.addEventListener('click', () => { $('role-panes').scrollTop = 0; });
  $('role-add').addEventListener('click', () => void create());
  up.addEventListener('click', () => shift(role, -1));
  down.addEventListener('click', () => shift(role, 1));
  $('role-delete').addEventListener('click', () => remove(role));
  makeSortable(list, {
    canDrag: (row) => Boolean(row.dataset.role) && find()?.state === 'online',
    drop: (row, before) => move(Number(row.dataset.role), (order) => { const at = order.indexOf(Number(before?.dataset.role)); return at < 0 ? order.length : at; }),
  });

  /** Closing by accident shouldn't lose what was changed. "Cancel" means it. Then it goes on with `then(server)`. */
  function tryClose(then = () => {}) {
    if (busy) return;
    const go = () => { const server = servers.get(shown); panel.close(); if (server) then(server); };
    if (!unsaved().length) return go();
    confirmDialog('Discard your changes?', 'The roles stay the way they were.', 'Discard', () => { setTimeout(go); });
  }
  guard(panel, $('roles-close'), () => tryClose());
  $('roles-back').addEventListener('click', () => tryClose(back));
  panel.addEventListener('close', (event) => {
    if (event.target !== panel || panel.open) return;
    shown = coming = null;
    wishes.clear();
    sent.clear();
  });

  /** `id` is the role that it shows first, with null for everyone. */
  function open(server, id = server.roles[0]?.id ?? null) {
    closeDialog(); // the roles of a person, when they led here
    shown = server.id;
    coming = null;
    wishes.clear();
    sent.clear();
    tell('');
    name.input.value = '';
    if (!panel.open) panel.showModal();
    select(id, { tab: overviewTab });
  }

  // ---- The roles of one person ----

  let person = null; // { server, draw } while that window is open
  /** A tick works at once. */
  function ofMember(server, member) {
    const rows = el('ul', 'sheet-card role-people');
    const none = el('p', 'dialog-text', 'There are no roles on this server yet.');
    const mine = person = { server: server.id, draw(now) {
      const found = now.members.find(({ id }) => id === member.id);
      if (!found || !canGive(now, found)) return closeDialog();
      none.hidden = now.roles.length > 0;
      rows.hidden = !now.roles.length;
      sync(rows, now.roles, {
        key: ({ id }) => id,
        make({ id }) {
          const input = Object.assign(el('input'), { type: 'checkbox' });
          input.addEventListener('change', async () => {
            input.disabled = true;
            try { await ask('member/give', { server: server.id, member: member.id, role: id, on: input.checked }); } catch (error) {
              input.checked = !input.checked;
              complain(error);
            }
            if (person === mine) mine.draw(servers.get(server.id) ?? now);
          });
          return el('li', '', el('label', 'role-person', dot({}), el('span', 'role-person-name'), input));
        },
        update(row, one) {
          const [mark, label, input] = row.firstChild.children;
          mark.style.backgroundColor = one.color ?? '';
          setText(label, one.name);
          input.checked = rolesOf(now, found).includes(one);
          input.disabled = !canGiveRole(now, found, one);
          row.title = input.disabled ? 'Only the owner can give this role to someone.' : '';
        },
      });
    } };
    void openDialog(`Roles of ${fullName(member)}`, none, rows, el('div', 'dialog-actions', button('button button-secondary', 'Manage roles', () => open(servers.get(server.id) ?? server)), el('span', 'spacer'), button('button button-primary', 'Done', closeDialog)))
      .then(() => { if (person === mine) person = null; });
    mine.draw(server);
  }

  return {
    open, ofMember,
    /** A server has changed, and a window here may show something of it. */
    changed(server) {
      if (shown === server.id) render();
      if (person?.server === server.id) person.draw(server);
    },
  };
}
