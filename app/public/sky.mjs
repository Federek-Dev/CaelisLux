/**
 * Caelis' night sky behind the start page: stars drift and twinkle, and now and then a line connects two of them.
 * It stops while it's hidden or the window is in the background. With reduced motion it only twinkles.
 */

const sky = document.getElementById('sky');
const skyContext = sky.getContext('2d');
const calmSky = matchMedia('(prefers-reduced-motion: reduce)');
let colors = {};
let stars = [];
let skyLinks = [];
let meteor = null;
let skyFrame = 0;
let skyLast = 0;
let skyWidth = 0;
let skyHeight = 0;
let pointerX = 0;
let pointerY = 0;
let nextLinkAt = 0;
let nextMeteorAt = 0;

/** Takes the colours from the theme. */
export function paintSky() {
  const style = getComputedStyle(document.documentElement);
  for (const [name, from] of [['star', '--star'], ['soft', '--star-soft'], ['live', '--star-live'], ['line', '--star-line'], ['packet', '--side-live'], ['meteor', '--side-bright']]) colors[name] = style.getPropertyValue(from).trim();
}
paintSky();

function seedSky() {
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  skyWidth = sky.clientWidth;
  skyHeight = sky.clientHeight;
  sky.width = Math.round(skyWidth * ratio);
  sky.height = Math.round(skyHeight * ratio);
  skyContext.setTransform(ratio, 0, 0, ratio, 0, 0);
  const count = Math.round(Math.min(340, (skyWidth * skyHeight) / 6000));
  stars = Array.from({ length: count }, () => ({
    x: Math.random() * skyWidth,
    y: Math.random() * skyHeight,
    r: Math.random() < 0.08 ? 1.4 + Math.random() * 1.1 : 0.4 + Math.random() * 0.9,
    depth: 0.25 + Math.random() * 0.75,
    phase: Math.random() * Math.PI * 2,
    speed: 0.6 + Math.random() * 1.8,
    tint: Math.random() < 0.22 ? 'star' : Math.random() < 0.08 ? 'live' : 'soft',
  }));
  skyLinks = [];
}

function starPoint(star, moving) {
  return moving ? [star.x + pointerX * 14 * star.depth, star.y + pointerY * 10 * star.depth] : [star.x, star.y];
}

function addSkyLink(now) {
  for (let tries = 0; tries < 24; tries++) {
    const a = stars[Math.floor(Math.random() * stars.length)];
    const b = stars[Math.floor(Math.random() * stars.length)];
    const distance = Math.hypot(a.x - b.x, a.y - b.y);
    if (a !== b && distance > 80 && distance < 240) {
      skyLinks.push({ a, b, born: now });
      return;
    }
  }
}

function drawSky(now) {
  skyFrame = 0;
  if (!sky.offsetParent || document.hidden || !stars.length) {
    skyLast = 0;
    return;
  }
  const dt = skyLast ? Math.min(0.05, (now - skyLast) / 1000) : 0;
  skyLast = now;
  const moving = !calmSky.matches;
  const t = now / 1000;
  const c = skyContext;
  c.clearRect(0, 0, skyWidth, skyHeight);
  for (const star of stars) {
    if (moving) {
      star.x -= dt * 6 * star.depth;
      if (star.x < -4) star.x += skyWidth + 8;
    }
    const [x, y] = starPoint(star, moving);
    c.globalAlpha = (0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * star.speed + star.phase))) * (0.45 + 0.55 * star.depth);
    c.fillStyle = colors[star.tint];
    c.beginPath();
    c.arc(x, y, star.r, 0, Math.PI * 2);
    c.fill();
  }
  // Private lines: one grows from a star to another, a packet crosses it, then it fades.
  if (now > nextLinkAt && skyLinks.length < 4) {
    addSkyLink(now);
    nextLinkAt = now + 1500 + Math.random() * 2200;
  }
  skyLinks = skyLinks.filter((link) => now - link.born < 6500);
  for (const link of skyLinks) {
    const age = (now - link.born) / 1000;
    const grow = moving ? Math.min(1, age / 0.9) : 1;
    const fade = Math.min(1, age / 0.4) * Math.max(0, Math.min(1, (6.5 - age) / 1.2));
    const [ax, ay] = starPoint(link.a, moving);
    const [bx, by] = starPoint(link.b, moving);
    const ex = ax + (bx - ax) * grow;
    const ey = ay + (by - ay) * grow;
    c.globalAlpha = 0.55 * fade;
    c.strokeStyle = colors.line;
    c.lineWidth = 1;
    c.setLineDash([3, 5]);
    c.beginPath();
    c.moveTo(ax, ay);
    c.lineTo(ex, ey);
    c.stroke();
    c.setLineDash([]);
    c.globalAlpha = 0.9 * fade;
    c.fillStyle = colors.soft;
    for (const [x, y] of [[ax, ay], [ex, ey]]) {
      c.beginPath();
      c.arc(x, y, 2.2, 0, Math.PI * 2);
      c.fill();
    }
    if (moving && grow === 1) {
      const progress = ((age - 0.9) / 1.6) % 1;
      c.globalAlpha = fade;
      c.fillStyle = colors.packet;
      c.beginPath();
      c.arc(ax + (bx - ax) * progress, ay + (by - ay) * progress, 2.1, 0, Math.PI * 2);
      c.fill();
    }
  }
  // Now and then a shooting star.
  if (moving) {
    if (!meteor && now > nextMeteorAt) {
      meteor = { x: skyWidth * (0.35 + Math.random() * 0.65), y: skyHeight * Math.random() * 0.35, born: now };
      nextMeteorAt = now + 5000 + Math.random() * 7000;
    }
    if (meteor) {
      const age = (now - meteor.born) / 1000;
      if (age > 0.9) meteor = null;
      else {
        const x = meteor.x - age * 520;
        const y = meteor.y + age * 210;
        const tail = c.createLinearGradient(x, y, x + 90, y - 36);
        tail.addColorStop(0, colors.meteor);
        tail.addColorStop(1, `${colors.meteor}00`);
        c.globalAlpha = 1 - age / 0.9;
        c.strokeStyle = tail;
        c.lineWidth = 1.5;
        c.beginPath();
        c.moveTo(x, y);
        c.lineTo(x + 90, y - 36);
        c.stroke();
      }
    }
  }
  c.globalAlpha = 1;
  skyFrame = requestAnimationFrame(drawSky);
}

// Draws the first frame at once (no blank sky while waiting for the next repaint); drawSky schedules the rest.
function wakeSky() {
  if (!skyFrame && sky.offsetParent && !document.hidden) drawSky(performance.now());
}
new ResizeObserver(() => {
  if (sky.clientWidth && sky.clientHeight) {
    seedSky();
    wakeSky();
  }
}).observe(sky);
document.addEventListener('visibilitychange', wakeSky);
if (sky.clientWidth && sky.clientHeight) {
  seedSky();
  wakeSky();
}
document.querySelector('.stage').addEventListener('pointermove', (event) => {
  const box = sky.getBoundingClientRect();
  if (!box.width) return;
  pointerX = ((event.clientX - box.left) / box.width - 0.5) * 2;
  pointerY = ((event.clientY - box.top) / box.height - 0.5) * 2;
}, { passive: true });
