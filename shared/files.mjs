/**
 * What the app and the server agree on about files and pictures. The server enforces all limits, because a changed
 * app could ignore them.
 */

const KB = 1024;
const MB = 1024 * KB;

export const FILE_LIMITS = Object.freeze({
  size: 50 * MB,
  perMessage: 10,
  name: 120, // characters
  sendPart: 48 * KB, // one piece from the app to a server. It has to fit into one message, see node/websocket.mjs
  readPart: 256 * KB, // one piece from a server to the app
});

// Everyone's app loads all profile pictures at every start, but a banner only when someone looks at that profile.
// `animatedBytes` is for GIFs. They must stay within what the chat allows, or older apps wouldn't show them.
const FACE = Object.freeze({ bytes: 200 * KB, animatedBytes: 5 * MB, side: 1024, pixels: MB, frames: 600, framePixels: 160 * MB });

/** What still counts as a picture that is shown in the chat. Anything bigger is sent as a file. */
export const PICTURE_LIMITS = Object.freeze({
  chat: Object.freeze({ bytes: 10 * MB, side: 8192, pixels: 26 * MB, frames: 600, framePixels: 160 * MB }),
  avatar: FACE,
  server: FACE, // the picture of a whole server
  banner: Object.freeze({ bytes: 500 * KB, animatedBytes: 8 * MB, side: 2048, pixels: 2 * MB, frames: 600, framePixels: 160 * MB }),
});

// A file is named by the SHA-256 of its contents, in lower case hex: it's also its file name on the server.
export const isFileId = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const BLANK = /[\s\u2800]+/g; // the empty Braille sign looks like a space and is used to push an ending out of sight
const NOT_ON_WINDOWS = /[<>:"/\\|?*]/g;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;
const READ_BY_WINDOWS = /^(desktop\.ini|autorun\.inf)$/i; // Windows takes settings for a whole folder or drive from these

/**
 * A file name that is safe to show and to save on any system: no folders, nothing invisible or text-flipping (which
 * can disguise a program as a picture), and no names that Windows reserves. Never empty. It comes from an earlier app.
 */
export function cleanFileName(value) {
  let name = typeof value === 'string' ? value.slice(0, 1000).normalize('NFC') : '';
  name = name.replace(INVISIBLE, '').replace(NOT_ON_WINDOWS, '_').replace(BLANK, ' ').trim();
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) name = 'file';
  const dot = name.lastIndexOf('.');
  let base = dot > 0 ? name.slice(0, dot) : name;
  let extension = dot > 0 ? name.slice(dot) : '';
  if (extension.length > 16) { base = name; extension = ''; }
  if (RESERVED.test(base.split('.')[0].trim())) base = `_${base}`;
  if (READ_BY_WINDOWS.test(name)) base = `_${base}`;
  const room = FILE_LIMITS.name - extension.length;
  // The cut may end at a dot, which would hide the ending from isProgram().
  if ([...base].length > room) base = [...base].slice(0, room).join('').replace(/[.\s]+$/, '');
  return `${base}${extension}`;
}

// Opening these can run code: everything Windows itself calls dangerous (AssocIsDangerous), what else is known for it,
// and programs of other systems. The app asks before it saves one.
const PROGRAMS = new Set(`
  ade adp app appcontent-ms appinstaller application appref-ms appx appxbundle asp bas bat cdxml cer chm cmd cnt com cpl crt csh der deskthemepack
  desktopthemepackfile diagcab dll docm dotm drv exe fxp gadget grp hlp hpj hta htm html img inf ins iqy iso isp its jar jnlp job js jse ksh library-ms
  lnk mad maf mag mam maq mar mas mat mau mav maw mcf mda mdb mde mdt mdw mdz mht mhtml msc msh msh1 msh2 mshxml msi msix msixbundle msp mst msu ocx one
  ops pcd pif pl plg potm ppam ppsm pptm prf prg printerexport ps1 ps1xml ps2 ps2xml psc1 psc2 psd1 psm1 pst py pyw pyz rdp reg scf scr sct search-ms
  searchconnector-ms settingcontent-ms shb shs shtml sldm slk svg sys theme themepack tmp udl url vb vbe vbp vbs vhd vhdx vsix vsmacros vsto vsw webpnp
  website wim ws wsb wsc wsf wsh xbap xhtml xlam xll xlsb xlsm xltm xnk
  apk appimage command deb desktop dmg pkg rpm run sh`.trim().split(/\s+/));

// Windows already reads these when it only shows the folder they are in, for example to fetch their icon from the
// Internet. That can give away your address or your Windows sign-in, so they are never saved.
const TRAPS = new Set(`appref-ms deskthemepack desktopthemepackfile library-ms lnk pif scf search-ms searchconnector-ms theme themepack url website`.split(' '));

const endingOf = (name) => /\.([^.]+)$/.exec(String(name))?.[1].toLowerCase() ?? null;

export const isProgram = (name) => PROGRAMS.has(endingOf(name));
export const isTrap = (name) => TRAPS.has(endingOf(name));

const ENDINGS = { image: ['png', 'jpg', 'jpeg', 'jpe', 'jfif', 'gif'], video: ['mp4', 'm4v', 'mov', 'qt', '3gp', '3g2', 'webm', 'mkv'] };
const USUAL = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };

/**
 * The name of a file whose contents are known. A real picture can carry a script and be called "cute.hta": in the chat
 * it's a picture, but opened from a folder it's a program. So pictures and videos always end like one: "cute.hta.gif".
 */
export function honestName(name, mime) {
  const clean = cleanFileName(name);
  if (!Object.hasOwn(USUAL, mime ?? '') || ENDINGS[mime.split('/')[0]].includes(endingOf(clean))) return clean;
  return cleanFileName(`${clean}.${USUAL[mime]}`);
}

/** "3.4 MB" or "2 GB", for people. */
export function describeSize(bytes) {
  if (bytes < KB) return `${bytes} B`;
  if (bytes < MB) return `${Math.round(bytes / KB)} KB`;
  const [size, unit] = bytes < 1000 * MB ? [bytes / MB, 'MB'] : [bytes / MB / 1024, 'GB'];
  return `${Number(size.toFixed(size < 10 ? 1 : 0))} ${unit}`;
}
