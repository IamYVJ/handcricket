// Generates icons/ (PNG, no dependencies): node scripts/gen-icons.js
// Same encoder idea as bluff: signed-distance shapes, 4x4 supersampling, RGB PNG.
// Palette is the typographic family's light ground, kept in step with manifest.webmanifest
// (background_color, theme_color) and the light <meta name="theme-color"> in index.html.

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');

const GROUND = [0xF4, 0xF2, 0xED]; // --bg (light)
const INK    = [0x14, 0x14, 0x14]; // --ink
const ACCENT = [0xE4, 0x57, 0x2E]; // --accent: the ball

// -- PNG encoder -------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePNG(width, height, rgb) {
  const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// -- Signed distances (negative inside) --------------------------------------
function sdRoundRect(px, py, cx, cy, w, h, r, angle) {
  const ca = Math.cos(-angle), sa = Math.sin(-angle);
  const dx = px - cx, dy = py - cy;
  const x = dx * ca - dy * sa;
  const y = dx * sa + dy * ca;
  const qx = Math.abs(x) - (w / 2 - r);
  const qy = Math.abs(y) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
const sdCircle = (px, py, cx, cy, r) => Math.hypot(px - cx, py - cy) - r;
const sdRing = (px, py, cx, cy, r, half) => Math.abs(Math.hypot(px - cx, py - cy) - r) - half;

// -- The mark: a bat on the diagonal, one accent ball ------------------------
// Blade + handle are two rounded rects on the same rotated axis; the ball sits
// off the blade. The 32px favicon is a bolder drawing (no ring, thicker bat).
const ANGLE = 0.56; // radians, top leans right

function rot(x, y, a) { // point on the bat axis -> unit-square coords, about (0.5, 0.5)
  const dx = x - 0.5, dy = y - 0.5;
  return [0.5 + dx * Math.cos(a) - dy * Math.sin(a), 0.5 + dx * Math.sin(a) + dy * Math.cos(a)];
}

function sample(u, v, scale, small) {
  let out = GROUND.slice();
  const x = 0.5 + (u - 0.5) / scale;
  const y = 0.5 + (v - 0.5) / scale;
  const AA = 0.004 / scale;
  const over = (dist, colour, alpha = 1) => {
    const cov = Math.min(1, Math.max(0, 0.5 - dist / (2 * AA))) * alpha;
    if (cov <= 0) return;
    out = [out[0] + (colour[0] - out[0]) * cov, out[1] + (colour[1] - out[1]) * cov, out[2] + (colour[2] - out[2]) * cov];
  };

  if (!small) over(sdRing(x, y, 0.5, 0.5, 0.42, 0.0075), INK, 0.25);

  const bw = small ? 0.27 : 0.19;      // blade width
  const bh = small ? 0.46 : 0.40;      // blade height
  const hw = small ? 0.10 : 0.07;      // handle width
  const hh = small ? 0.24 : 0.26;      // handle height
  const by = small ? 0.48 : 0.45;      // blade centre y
  const [bx0, by0] = [0.5, by];
  const hy = by - bh / 2 - hh / 2 + 0.03;
  const [bcx, bcy] = rot(bx0 - 0.035, by0 + 0.03, ANGLE);
  const [hcx, hcy] = rot(bx0 - 0.035, hy + 0.03, ANGLE);
  over(sdRoundRect(x, y, bcx, bcy, bw, bh, bw * 0.38, ANGLE), INK);
  over(sdRoundRect(x, y, hcx, hcy, hw, hh, hw / 2, ANGLE), INK);

  const br = small ? 0.17 : 0.105;
  over(sdCircle(x, y, small ? 0.69 : 0.68, small ? 0.70 : 0.70, br), ACCENT);
  return out;
}

const SS = 4;
function renderIcon(size, scale, small = false) {
  const big = size * SS;
  const rgb = Buffer.alloc(size * size * 3);
  const rowAcc = new Float64Array(size * 3);
  for (let py = 0; py < size; py++) {
    rowAcc.fill(0);
    for (let sy = 0; sy < SS; sy++) {
      const v = (py * SS + sy + 0.5) / big;
      for (let px = 0; px < size; px++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = sample((px * SS + sx + 0.5) / big, v, scale, small);
          rowAcc[px * 3] += c[0]; rowAcc[px * 3 + 1] += c[1]; rowAcc[px * 3 + 2] += c[2];
        }
      }
    }
    for (let i = 0; i < size * 3; i++) rgb[py * size * 3 + i] = Math.max(0, Math.min(255, Math.round(rowAcc[i] / (SS * SS))));
  }
  return encodePNG(size, size, rgb);
}

mkdirSync(OUT_DIR, { recursive: true });

// [file, px, foreground scale, small drawing]
const JOBS = [
  ['icon-32.png', 32, 1, true],
  ['icon-192.png', 192, 1],
  ['icon-512.png', 512, 1],
  ['apple-touch-icon.png', 180, 1],
  ['icon-maskable-512.png', 512, 0.72], // inside the 80% safe zone
];

for (const [name, size, scale, small = false] of JOBS) {
  const png = renderIcon(size, scale, small);
  writeFileSync(join(OUT_DIR, name), png);
  console.log(`${name.padEnd(24)} ${String(size).padStart(3)}px ${String(png.length).padStart(6)} bytes`);
}
console.log(`wrote ${JOBS.length} icons to icons/`);
