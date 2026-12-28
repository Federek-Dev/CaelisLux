import { ask } from './api.mjs';
import { $, el, icon, setText } from './dom.mjs';

/** What a click on the green text above your profile shows: how good the connection to the voice channel is, with the pings of the last two minutes. */

const SPAN = 2 * 60_000; // ms, as many as app/lib/voice.mjs keeps
const LOOK = 1000; // ms between two questions while it's open
const RATE = 5000; // ms over which it's counted how much goes over the line
const [SLOW, SLOWER] = [150, 300]; // ms there and back
const [FEW, MANY] = [3, 12]; // gaps in the last two minutes
const HEIGHT = 58; // of the graph
const LEAST = 50; // ms that the graph shows at least, so that 2 or 3 ms don't look like a mountain

/** 'good', 'fair' or 'poor'. `ping` may be null, as long as nobody knows. */
export function qualityOf(ping, gaps) {
  if (ping > SLOWER || gaps >= MANY) return 'poor';
  return ping > SLOW || gaps >= FEW ? 'fair' : 'good';
}
const HEADINGS = { good: 'Good connection', fair: 'Slow connection', poor: 'Very slow connection' };
const SLOW_TEXT = 'What you say takes a moment to arrive, so people may start to talk at the same time.';
const GAPS_TEXT = 'Some of the sound arrives too late, so you hear short gaps. It can be the Wi-Fi, a busy line, or the connection of whoever speaks.';

const seconds = (ms) => { const count = Math.round(ms / 1000); return count < 2 ? 'now' : count < 60 ? `${count} seconds ago` : `${Math.floor(count / 60)} min ${count % 60} s ago`; };
function duration(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'Less than a minute';
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
function speed(bytesPerSecond) {
  const kilobits = bytesPerSecond * 8 / 1000;
  return kilobits < 1000 ? `${Math.round(kilobits)} kbit/s` : `${(kilobits / 1000).toFixed(1)} Mbit/s`;
}
const shape = (name, attributes = {}) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
};

/** `state()` gives { on, name, delay, gaps, through } of the channel you're in, or null. `gaps` are those of the last two minutes. `through` is the server that passes a private call on. */
export function createVoiceDetails({ state }) {
  const card = $('voice-details');
  const symbol = el('span', 'details-symbol', icon('signal'));
  const [heading, place, why] = [el('h3'), el('p', 'details-place'), el('p', 'details-why')];
  const [ping, usual] = [el('strong', 'details-ping'), el('p', 'details-usual')];
  const graph = shape('svg', { class: 'details-graph', height: HEIGHT, role: 'img' });
  const line = shape('path', { class: 'details-line' });
  const dot = shape('circle', { class: 'details-dot', r: 4 });
  const cross = shape('path', { class: 'details-cross' });
  const seen = shape('circle', { class: 'details-dot', r: 4 });
  graph.append(shape('path', { class: 'details-ground', d: `M0 ${HEIGHT - 0.5}H2000` }), cross, line, dot, seen);
  const [from, pointed, now] = [el('span', '', '2 min ago'), el('span', 'details-pointed'), el('span', '', 'Now')];
  const chart = el('div', 'details-chart', graph, el('div', 'details-scale', from, pointed, now));
  const list = el('dl', 'details-list');
  const rows = Object.fromEntries([
    ['time', 'Connected for'], ['losses', 'Connection lost'], ['gaps', 'Gaps in what you hear'], ['sent', 'You send'], ['got', 'You receive'], ['through', 'Goes through'], ['way', 'The server is'], ['safe', 'Encryption'],
  ].map(([name, label]) => {
    const value = el('dd');
    const row = el('div', '', el('dt', '', label), value);
    list.append(row);
    return [name, { row, value }];
  }));
  card.append(el('header', 'details-head', symbol, el('div', '', heading, place)), why, el('div', 'details-now', el('div', '', ping, el('span', 'details-label', 'ping')), usual), chart, list);

  let timer = null;
  let news = null; // the last answer
  let counts = []; // { at, sent, got }
  let pointer = null; // where the mouse is on the graph, in pixels
  const isOpen = () => card.matches(':popover-open');

  function drawGraph() {
    const width = graph.clientWidth;
    const pings = news?.pings.filter(({ ago }) => ago <= SPAN) ?? [];
    const known = pings.filter(({ ms }) => ms !== null);
    const most = Math.max(LEAST, ...known.map(({ ms }) => ms * 1.15));
    const at = ({ ago, ms }) => ({ x: 5 + (width - 10) * (1 - ago / SPAN), y: HEIGHT - 6 - (HEIGHT - 12) * ms / most });
    // Where the connection was lost, there's a gap in the line.
    let [path, goesOn] = ['', false];
    for (const one of pings) {
      const { x, y } = at(one);
      if (one.ms !== null) path += `${goesOn ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
      goesOn = one.ms !== null;
    }
    line.setAttribute('d', path);
    const mark = (node, one) => {
      node.toggleAttribute('hidden', !one);
      if (!one) return;
      const { x, y } = at(one);
      node.setAttribute('cx', x);
      node.setAttribute('cy', y);
    };
    mark(dot, known.at(-1));
    const near = pointer === null || !known.length ? null : known.reduce((best, one) => (Math.abs(at(one).x - pointer) < Math.abs(at(best).x - pointer) ? one : best));
    mark(seen, near);
    cross.setAttribute('d', near ? `M${at(near).x.toFixed(1)} 0V${HEIGHT}` : '');
    setText(pointed, near ? `${near.ms} ms, ${seconds(near.ago)}` : '');
    from.hidden = now.hidden = Boolean(near);
    const all = known.map(({ ms }) => ms);
    const average = Math.round(all.reduce((sum, ms) => sum + ms, 0) / all.length);
    setText(usual, all.length > 1 ? `${average} ms on average, ${Math.max(...all)} at most` : '');
    graph.setAttribute('aria-label', all.length > 1 ? `Ping in the last two minutes: from ${Math.min(...all)} to ${Math.max(...all)} ms, ${average} on average` : 'Ping in the last two minutes');
  }
  function rateOf(what) {
    const [first, last] = [counts[0], counts.at(-1)];
    return counts.length < 2 ? '…' : speed((last[what] - first[what]) / (last.at - first.at) * 1000);
  }

  function render() {
    if (!isOpen()) return;
    const talk = state();
    if (!talk) return card.hidePopover();
    const { on, delay, gaps, through = null } = talk;
    const quality = qualityOf(delay, gaps);
    const uneven = on && gaps >= FEW && qualityOf(delay, 0) === 'good';
    card.dataset.quality = on ? quality : 'none';
    setText(heading, !on ? 'Connecting…' : uneven ? 'Uneven connection' : HEADINGS[quality]);
    setText(place, talk.name);
    const reason = !on ? (news?.losses ? 'The connection was lost. CaelisLux tries again for a minute.' : '') : gaps >= FEW ? GAPS_TEXT : quality === 'good' ? '' : SLOW_TEXT;
    why.hidden = !reason;
    setText(why, reason);
    setText(ping, on && delay !== null ? `${delay} ms` : '…');
    const show = (name, text) => { rows[name].row.hidden = text === null; if (text !== null) setText(rows[name].value, text); };
    show('time', news?.on ? duration(news.on) : '…');
    show('losses', news?.losses ? (news.losses === 1 ? 'Once' : `${news.losses} times`) : null);
    show('gaps', gaps ? `${gaps} in 2 minutes` : 'None');
    show('sent', rateOf('sent'));
    show('got', rateOf('got'));
    show('way', !news ? '…' : news.near ? 'In your own network' : 'On the Internet');
    show('through', through);
    show('safe', through === null ? 'TLS 1.3, up to the server' : 'End-to-end, between the two of you');
    return drawGraph();
  }
  async function look() {
    let details = null;
    try { ({ details } = await ask('voice/details')); } catch { return; } // the next question may work
    if (!isOpen()) return;
    if (details) {
      news = details;
      const at = performance.now();
      if (counts.length && details.sent < counts.at(-1).sent) counts = []; // another channel
      counts = [...counts.filter((one) => at - one.at < RATE), { at, sent: details.sent, got: details.got }];
    }
    render();
  }
  card.addEventListener('toggle', ({ newState }) => {
    clearInterval(timer);
    [news, counts, pointer] = [null, [], null];
    if (newState !== 'open') return;
    timer = setInterval(look, LOOK);
    render();
    void look();
  });
  chart.addEventListener('pointermove', ({ clientX }) => { pointer = clientX - graph.getBoundingClientRect().left; drawGraph(); });
  chart.addEventListener('pointerleave', () => { pointer = null; drawGraph(); });

  return { card, render };
}
