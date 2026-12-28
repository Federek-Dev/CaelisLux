import { PICTURE_LIMITS } from '/shared/files.mjs';
import { ask, uploadServerPicture } from './api.mjs';
import { complain, el, say, toneOf } from './dom.mjs';
import { makePicture, paintFace } from './pictures.mjs';

/** The picture of a whole server: in your list of servers, and where the owner and admins change it. */

const FORM = { width: 256, height: 256, shape: 'soft', limits: PICTURE_LIMITS.server };

/** The square that stands for a server. paintServer() fills it. */
export const serverFace = () => el('span', 'server-face', el('span', 'face'));
/** Shows its picture, or the first letter of its name. */
export const paintServer = (node, { id, name, picture }) => paintFace(node.querySelector('.face'), { id: toneOf(id), name, avatar: picture, server: id });

/** Asks for a picture and makes it the server's one. */
export function chooseServerPicture(server) {
  const input = Object.assign(el('input'), { type: 'file', accept: 'image/*' });
  input.addEventListener('change', () => { void take(server, input.files[0]); });
  input.click();
}
export const removeServerPicture = (server) => ask('server/picture/remove', { server: server.id });

async function take(server, file) {
  if (!file) return;
  try {
    const picture = await makePicture(file, FORM, () => say('Getting the GIF ready…'));
    if (!picture) return;
    say('Saving…');
    await uploadServerPicture(server.id, picture);
    say(`“${server.name}” has a new picture.`);
  } catch (error) {
    say('');
    complain(error);
  }
}
