#!/usr/bin/env node
/**
 * Generates every PWA icon from the brand palette in one place.
 *
 *   node scripts/build-icons.mjs
 *
 * Produces (all under public/icons/, plus public/favicon.png):
 *   icon-192, icon-512, icon-1024      standard "any" icons
 *   maskable-512                       safe-zone padded for adaptive launchers
 *   apple-touch-icon (180)             iOS home screen
 *   favicon-32, favicon-64             browser tabs
 *
 * The artwork is drawn with the same tokens the UI uses, so re-branding the app
 * only means changing the constants below and re-running this script. It is
 * pure Node (zlib + PNG encoding) so it works without ImageMagick, Cairo or a
 * browser installed.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/* ------------------------------------------------------------ brand tokens */
const BG_TOP = [22, 22, 25]; // #161619  charcoal
const BG_BOTTOM = [8, 8, 9]; // #080809  near-black
const BLUE = [142, 44, 72]; // #8e2c48  --wine
const VIOLET = [196, 87, 122]; // #c4577a  --wine-bright
const TEAL = [240, 214, 221]; // #f0d6dd  pale pink accent, reads on wine
const WHITE = [255, 255, 255];

/* --------------------------------------------------------------- geometry */
/**
 * Signed distance from a point to a rounded rectangle.
 * Negative inside, positive outside — used for anti-aliased edges.
 */
function sdRoundRect(px, py, cx, cy, halfW, halfH, r) {
  const qx = Math.abs(px - cx) - (halfW - r);
  const qy = Math.abs(py - cy) - (halfH - r);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  return outside + Math.min(Math.max(qx, qy), 0) - r;
}

/** Signed distance to a circle. */
function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

/**
 * Signed distance to a triangle. Negative inside.
 *
 * Rather than depend on a subtle winding convention, compute the *unsigned*
 * distance to the three edges and decide the sign with an explicit barycentric
 * inside test. That is slower than the classic branch-free version but it is
 * unambiguous and easy to verify.
 */
function sdTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const edges = [
    [ax, ay, bx, by],
    [bx, by, cx, cy],
    [cx, cy, ax, ay],
  ];
  let dist = Infinity;
  for (const [x1, y1, x2, y2] of edges) {
    const ex = x2 - x1;
    const ey = y2 - y1;
    const lenSq = ex * ex + ey * ey || 1e-9;
    let t = ((px - x1) * ex + (py - y1) * ey) / lenSq;
    t = Math.min(1, Math.max(0, t));
    const dx = px - (x1 + ex * t);
    const dy = py - (y1 + ey * t);
    dist = Math.min(dist, Math.hypot(dx, dy));
  }
  // Barycentric inside test (same sign on all three cross products).
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  const inside = !(hasNeg && hasPos);
  return inside ? -dist : dist;
}

/**
 * Signed distance to a map pin: a circular head unioned with a tapered tail
 * that narrows to a point below it. Union of two SDFs is their minimum.
 */
function sdPin(px, py, cx, cy, headR, tailDrop) {
  const head = sdCircle(px, py, cx, cy, headR);
  const halfBase = headR * 0.78;
  // Wind clockwise: left → right → tip.
  const tail = sdTriangle(
    px, py,
    cx - halfBase, cy,
    cx, cy + headR + tailDrop,
    cx + halfBase, cy,
  );
  return Math.min(head, tail);
}

/** Coverage 0..1 from a signed distance, 1.5px anti-aliased band. */
function coverage(sd, feather = 1.5) {
  return Math.min(1, Math.max(0, 0.5 - sd / feather));
}

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/* ---------------------------------------------------------------- renderer */
/**
 * @param {number} size        output pixel size
 * @param {object} opts
 * @param {number} opts.pad    icon artwork inset as a fraction of size (maskable safe zone)
 * @param {boolean} opts.rounded  rounded-square background (false = full bleed)
 */
function render(size, { pad = 0.0, rounded = true } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const radius = rounded ? size * 0.22 : 0;
  // Available artwork box after the maskable safe zone.
  const box = size * (1 - pad * 2);
  const art = box / size;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const i = (y * size + x) * 4;

      /* background: subtle vertical gradient clipped to the rounded square */
      const bgSd = rounded
        ? sdRoundRect(px, py, cx, cy, size / 2, size / 2, radius)
        : -1;
      const bgA = coverage(bgSd);
      const tGrad = y / size;
      const bg = mix(BG_TOP, BG_BOTTOM, tGrad);

      if (bgA <= 0) {
        buf[i] = 0; buf[i + 1] = 0; buf[i + 2] = 0; buf[i + 3] = 0;
        continue;
      }

      let r = bg[0];
      let g = bg[1];
      let b = bg[2];

      /* ambient rings behind the pin — reads as a "radius" / live signal */
      const ringR1 = size * 0.38 * art;
      const ringR2 = size * 0.30 * art;
      for (const [ringR, alpha] of [[ringR1, 0.20], [ringR2, 0.30]]) {
        const sd = Math.abs(sdCircle(px, py, cx, cy, ringR)) - size * 0.006;
        const a = coverage(sd) * alpha;
        if (a > 0) {
          const c = mix([r, g, b], BLUE, a);
          r = c[0]; g = c[1]; b = c[2];
        }
      }

      /* pin shadow for depth */
      const shadowSd = sdPin(px, py, cx + size * 0.006, cy + size * 0.012 * art,
        size * 0.20 * art, size * 0.05 * art);
      const shadowA = coverage(shadowSd) * 0.45;
      if (shadowA > 0) {
        const c = mix([r, g, b], [0, 0, 0], shadowA);
        r = c[0]; g = c[1]; b = c[2];
      }

      /* the map pin, filled with the blue → violet brand gradient */
      const pinSd = sdPin(px, py, cx, cy - size * 0.045 * art,
        size * 0.20 * art, size * 0.225 * art);
      const pinA = coverage(pinSd);
      if (pinA > 0) {
        const gradT = Math.min(1, Math.max(0, (py - (cy - size * 0.22 * art)) / (size * 0.44 * art)));
        const fill = mix(BLUE, VIOLET, gradT);
        const c = mix([r, g, b], fill, pinA);
        r = c[0]; g = c[1]; b = c[2];
      }

      /* inner hole — the "you are here" punch-out */
      const holeSd = sdCircle(px, py, cx, cy - size * 0.012 * art, size * 0.081 * art);
      const holeA = coverage(holeSd);
      if (holeA > 0) {
        const c = mix([r, g, b], BG_BOTTOM, holeA);
        r = c[0]; g = c[1]; b = c[2];
      }

      /* small teal "live" dot at the pin's upper right */
      const dotX = cx + size * 0.175 * art;
      const dotY = cy - size * 0.175 * art;
      const dotSd = sdCircle(px, py, dotX, dotY, size * 0.052 * art);
      const dotA = coverage(dotSd);
      if (dotA > 0) {
        // ring around the dot keeps it legible on the gradient
        const c = mix([r, g, b], TEAL, dotA);
        r = c[0]; g = c[1]; b = c[2];
      }
      const dotCoreSd = sdCircle(px, py, dotX, dotY, size * 0.036 * art);
      const coreA = coverage(dotCoreSd);
      if (coreA > 0) {
        const c = mix([r, g, b], WHITE, coreA * 0.92);
        r = c[0]; g = c[1]; b = c[2];
      }

      /* composite onto the background alpha */
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = Math.round(255 * bgA);
    }
  }
  return buf;
}

/* ------------------------------------------------------------ PNG encoding */
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i += 1) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(rgba, size) {
  // Filter type 0 (None) per scanline.
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------------------------------------------ output */
const OUT = path.join(process.cwd(), 'public/icons');
fs.mkdirSync(OUT, { recursive: true });

const targets = [
  { file: 'icon-192.png', size: 192, opts: {} },
  { file: 'icon-512.png', size: 512, opts: {} },
  { file: 'icon-1024.png', size: 1024, opts: {} },
  // Maskable icons must keep all meaningful artwork inside a 40% safe circle,
  // so the pin is padded inward and the background runs edge to edge.
  { file: 'maskable-512.png', size: 512, opts: { pad: 0.16, rounded: false } },
  { file: 'apple-touch-icon.png', size: 180, opts: { rounded: false } },
  { file: 'favicon-32.png', size: 32, opts: {} },
  { file: 'favicon-64.png', size: 64, opts: {} },
];

for (const t of targets) {
  const rgba = render(t.size, t.opts);
  const png = encodePng(rgba, t.size);
  fs.writeFileSync(path.join(OUT, t.file), png);
  console.log(`  ✔ ${t.file.padEnd(22)} ${String(t.size).padStart(4)}×${String(t.size).padEnd(4)} ${(png.length / 1024).toFixed(1)} KB`);
}

// The browser-facing favicon lives at the public root.
fs.copyFileSync(path.join(OUT, 'favicon-32.png'), path.join(process.cwd(), 'public/favicon.png'));
console.log('  ✔ public/favicon.png');
console.log('\nIcons rebuilt from brand tokens.\n');
