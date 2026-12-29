import { el } from './dom.mjs';
import { splitLinks, webAddress } from './links.mjs';

/**
 * Formatted text, for what's new and for messages to everyone. It becomes elements, never HTML:
 *
 *   # Title   ## Smaller title   - point   1. point   > a box around it   ---
 *   **bold**   *slanted*   ~~crossed out~~   ==marked==   `code`   [words](https://…)
 *
 * An empty line begins a new paragraph. A backslash before a sign shows the sign itself.
 */

const MARKS = [
  { find: /\\([\\`*~=[\]#>-])/y, make: ([, sign]) => sign },
  { find: /`([^`]+)`/y, make: ([, words]) => el('code', '', words) },
  { find: /\[([^\]]+)\]\((https?:\/\/[^\s()]+)\)/y, make([whole, words, address], link) { const href = webAddress(address); return href ? link(words, href) : whole; } },
  { find: /(?:https?:\/\/|www\.)\S+/iy, make: ([whole], link) => splitLinks(whole).map((part) => (typeof part === 'string' ? part : link(part.text, part.href))) },
  { find: /\*\*(?=\S)(.+?)(?<=\S)\*\*/y, make: ([, words], link) => el('strong', '', ...inline(words, link)) },
  { find: /~~(?=\S)(.+?)(?<=\S)~~/y, make: ([, words], link) => el('s', '', ...inline(words, link)) },
  { find: /==(?=\S)(.+?)(?<=\S)==/y, make: ([, words], link) => el('mark', '', ...inline(words, link)) },
  { find: /\*(?=[^\s*])(.+?)(?<=[^\s*])\*/y, make: ([, words], link) => el('em', '', ...inline(words, link)) },
];

/** One line of text as nodes and strings. */
function inline(text, link) {
  const result = [];
  let plain = '';
  for (let at = 0; at < text.length;) {
    let found = null;
    // Only at a sign that can begin something, or where an address can start.
    if (/[\\`[*~=]/.test(text[at]) || (/[hw]/i.test(text[at]) && !/[\p{L}\p{N}]/u.test(text[at - 1] ?? ''))) {
      for (const { find, make } of MARKS) {
        find.lastIndex = at;
        const match = find.exec(text);
        if (!match) continue;
        found = [make(match, link)].flat();
        at += match[0].length;
        break;
      }
    }
    if (!found) { plain += text[at++]; continue; }
    if (plain) result.push(plain);
    plain = '';
    result.push(...found);
  }
  if (plain) result.push(plain);
  return result;
}

const BLOCKS = [
  { find: /^(#{1,2})\s+(.+)$/, make: ([[, signs, words]], link) => el(signs.length === 1 ? 'h3' : 'h4', '', ...inline(words, link)), alone: true },
  { find: /^-{3,}$/, make: () => el('hr'), alone: true },
  { find: /^[-*]\s+(.+)$/, make: (lines, link) => el('ul', '', ...lines.map(([, words]) => el('li', '', ...inline(words, link)))) },
  { find: /^\d{1,3}[.)]\s+(.+)$/, make: (lines, link) => el('ol', '', ...lines.map(([, words]) => el('li', '', ...inline(words, link)))) },
  { find: /^>\s?(.*)$/, make: (lines, link) => el('blockquote', '', ...broken(lines.map(([, words]) => words), link)) },
  { find: /^(.+)$/, make: (lines, link) => el('p', '', ...broken(lines.map(([, words]) => words), link)) },
];
const broken = (lines, link) => lines.flatMap((words, index) => [...index ? [el('br')] : [], ...inline(words, link)]);

/** The text as elements. `onLink(href)` is a click on an address. Like in messages, it has no href, so nothing opens by itself. */
export function richText(text, onLink) {
  const link = (words, href) => {
    const node = el('a', 'message-link', words);
    node.setAttribute('role', 'link');
    Object.assign(node, { tabIndex: 0, title: href });
    node.addEventListener('click', () => onLink(href));
    node.addEventListener('keydown', (event) => { if (event.key === 'Enter') onLink(href); });
    return node;
  };
  const nodes = [];
  let open = null; // the block that the next line may belong to: { block, lines }
  const end = () => { if (open) nodes.push(open.block.make(open.lines, link)); open = null; };
  for (const line of text.split(/\r?\n/).map((one) => one.trim())) {
    if (!line) { end(); continue; }
    const block = BLOCKS.find(({ find }) => find.test(line));
    if (open?.block !== block || block.alone) end();
    open ??= { block, lines: [] };
    open.lines.push(block.find.exec(line));
  }
  end();
  return nodes;
}
