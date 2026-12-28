import { describeSize, isProgram, isTrap } from '/shared/files.mjs';
import { ask, saveFile } from './api.mjs';
import { askDialog } from './dialogs.mjs';
import { button, complain, el, icon, setText } from './dom.mjs';

/** Pictures, videos and files inside messages. */

const MOST = { width: 460, height: 340 }; // pixels for a single picture

/** Saves a file and writes into `status` how it goes. For a program it asks first. */
export async function save(server, file, status, sure = false) {
  status.classList.remove('problem');
  setText(status, 'Loading…');
  try {
    const { saved, name } = await saveFile(server, file, (done, total) => setText(status, `Loading… ${Math.floor(done / total * 100)} %`), sure);
    status.replaceChildren(`Saved in Downloads\\CaelisLux as “${name}”. `, button('text-button', 'Show in folder', () => { ask('file/show', { saved }).catch(complain); }));
  } catch (error) {
    if (error.code === 'program' && !sure) {
      setText(status, '');
      return askDialog('Save this file?', `“${file.name}” can run code on your PC. Save it only if you trust the person and expected it. If you’re not sure, ask them in another way whether they really sent it.`, 'Save anyway',
        () => { void save(server, file, status, true); });
    }
    status.classList.add('problem');
    setText(status, error.message);
  }
}

/** The size at which a picture is shown, known before it's loaded, so nothing jumps. */
function fit({ width, height }) {
  if (!width || !height) return null;
  const scale = Math.min(1, MOST.width / width, MOST.height / height);
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

function picture(file, { url, open }, single) {
  const image = el('img', 'message-image');
  const size = single && fit(file);
  if (size) [image.width, image.height] = size;
  Object.assign(image, { alt: file.name, loading: 'lazy', decoding: 'async', draggable: false, src: url(file) });
  const note = el('span', 'picture-problem', 'This picture didn’t load. Click to try again.');
  const node = button('image-open', '', () => {
    if (!node.classList.contains('broken')) return open(node);
    node.classList.remove('broken');
    image.src = url(file);
  });
  node.title = file.name;
  node.append(image, note);
  image.addEventListener('error', () => node.classList.add('broken'));
  image.addEventListener('load', () => node.classList.remove('broken'));
  return node;
}

function card(file, { url, server }) {
  const video = file.kind === 'video';
  const row = el('div', 'file-row', el('span', 'file-symbol', icon(video ? 'video' : 'file')),
    el('div', 'file-copy', el('span', 'file-name', file.name), el('span', 'file-meta', describeSize(file.size))));
  row.querySelector('.file-name').title = file.name;
  const node = el('div', video ? 'file-card is-video' : 'file-card', row);
  if (!file.id) return node; // still on its way
  if (file.missing) {
    node.classList.add('missing');
    node.append(el('span', 'file-status', file.missing === 'gone' ? 'Deleted here to make room.' : 'On its way…'));
    return node;
  }

  const status = el('span', 'file-status');
  status.setAttribute('role', 'status');
  const saveButton = button('chip-button', '', async () => {
    saveButton.disabled = true;
    await save(server, file, status);
    saveButton.disabled = false;
  });
  saveButton.append(icon('download'), 'Save');
  const actions = el('div', 'file-actions', saveButton);
  if (video) {
    const play = button('chip-button', '', () => {
      const player = el('video', 'message-video');
      Object.assign(player, { controls: true, autoplay: true, src: url(file) });
      player.addEventListener('error', () => {
        player.remove();
        play.hidden = false;
        status.classList.add('problem');
        setText(status, 'This video can’t be played here. Save it to open it with another program.');
      });
      player.addEventListener('loadeddata', () => {
        setText(status, '');
        node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
      status.classList.remove('problem');
      setText(status, 'Loading…');
      play.hidden = true;
      node.prepend(player);
    });
    play.append(icon('play'), 'Play');
    actions.prepend(play);
  }
  const trap = isTrap(file.name);
  if (!trap) row.append(actions);
  if (trap) node.append(el('p', 'file-warning', 'This kind of file can harm a PC as soon as its folder is opened, so CaelisLux doesn’t save it.'));
  else if (isProgram(file.name)) node.append(el('p', 'file-warning', 'This file can run code on your PC. Open it only if you trust the person and expected it.'));
  node.append(status);
  return node;
}

/**
 * The elements for a message's files: pictures together first, then the others. `url(file)` gives the address,
 * `open(element, number)` shows a picture large. Files without an ID are still on their way.
 */
export function attachmentNodes(files, { url, open, server }) {
  const pictures = files.filter((file) => file.kind === 'picture');
  const nodes = files.filter((file) => file.kind !== 'picture').map((file) => card(file, { url, server }));
  if (pictures.length) {
    nodes.unshift(el('div', pictures.length > 1 ? 'message-media gallery' : 'message-media',
      ...pictures.map((file, number) => picture(file, { url, open: (node) => open(node, number) }, pictures.length === 1))));
  }
  return nodes;
}

/** What a message with files is about, in a few words, for quotes. */
export const describeFile = ({ kind, name }) => ({ picture: 'Picture', video: 'Video' }[kind] ?? name);
