// Loaf Achieved v2 — the joke is the composition.
// A tiny flour-dusted robot leans hard left as a counterweight while its
// lopsided sourdough sags and droops over the right edge of a tilted board,
// one heavy end hanging down, crumbs falling. Pure Node stdlib: shapes are
// painted into a pixel buffer and encoded as a 1024x1024 PNG by hand.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const W = 1024, H = 1024;
const buf = new Uint8ClampedArray(W * H * 4);

type RGB = [number, number, number];
const mix = (a: RGB, b: RGB, t: number): RGB =>
  [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (v: number) => v < 0 ? 0 : v > 1 ? 1 : v;

// deterministic speckle source (fixed seed -> byte-identical reruns)
let seed = 20261215;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

function blend(x: number, y: number, c: RGB, a: number) {
  if (x < 0 || y < 0 || x >= W || y >= H || a <= 0) return;
  const i = (y * W + x) * 4, ia = 1 - a;
  buf[i] = c[0] * a + buf[i] * ia;
  buf[i + 1] = c[1] * a + buf[i + 1] * ia;
  buf[i + 2] = c[2] * a + buf[i + 2] * ia;
  buf[i + 3] = 255;
}

// Paint a shape: fn returns [colour, alpha] or null outside the shape.
// A 1px soft edge comes from fn returning fractional alpha near borders.
function paint(x0: number, y0: number, x1: number, y1: number,
               fn: (x: number, y: number) => [RGB, number] | null) {
  const xa = Math.max(0, Math.floor(x0)), xb = Math.min(W - 1, Math.ceil(x1));
  const ya = Math.max(0, Math.floor(y0)), yb = Math.min(H - 1, Math.ceil(y1));
  for (let y = ya; y <= yb; y++)
    for (let x = xa; x <= xb; x++) {
      const r = fn(x + 0.5, y + 0.5);
      if (r) blend(x, y, r[0], clamp01(r[1]));
    }
}

const rotPt = (x: number, y: number, cx: number, cy: number, deg: number) => {
  const a = -deg * Math.PI / 180, dx = x - cx, dy = y - cy;
  return [cx + dx * Math.cos(a) - dy * Math.sin(a),
          cy + dx * Math.sin(a) + dy * Math.cos(a)] as const;
};

// Rotated ellipse with vertical two-stop shading.
function ellipse(cx: number, cy: number, rx: number, ry: number, deg: number,
                 top: RGB, bot: RGB, alpha = 1) {
  const R = Math.max(rx, ry) + 2;
  paint(cx - R, cy - R, cx + R, cy + R, (x, y) => {
    const [lx, ly] = rotPt(x, y, cx, cy, deg);
    const d = ((lx - cx) / rx) ** 2 + ((ly - cy) / ry) ** 2;
    if (d > 1.02) return null;
    const t = clamp01((ly - (cy - ry)) / (2 * ry));
    return [mix(top, bot, t), alpha * clamp01((1 - d) * 14 + 0.5)];
  });
}

// Soft radial blob: shadows, glows, flour puffs.
function puff(cx: number, cy: number, r: number, c: RGB, alpha: number, squash = 1) {
  paint(cx - r, cy - r * squash, cx + r, cy + r * squash, (x, y) => {
    const d = Math.hypot(x - cx, (y - cy) / squash) / r;
    if (d >= 1) return null;
    const f = (1 - d) * (1 - d);
    return [c, alpha * f];
  });
}

// Rounded rectangle, optionally rotated, vertical shading.
function rrect(cx: number, cy: number, w: number, h: number, r: number,
               deg: number, top: RGB, bot: RGB, alpha = 1) {
  const R = Math.hypot(w, h) / 2 + 2;
  paint(cx - R, cy - R, cx + R, cy + R, (x, y) => {
    const [lx, ly] = rotPt(x, y, cx, cy, deg);
    const qx = Math.abs(lx - cx) - (w / 2 - r), qy = Math.abs(ly - cy) - (h / 2 - r);
    const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
    if (d > 1) return null;
    const t = clamp01((ly - (cy - h / 2)) / h);
    return [mix(top, bot, t), alpha * clamp01(0.5 - d)];
  });
}

// Thick segment with round caps (arms, legs, slashes, steam).
function capsule(x1: number, y1: number, x2: number, y2: number, r: number,
                 c: RGB, alpha = 1) {
  const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
  paint(Math.min(x1, x2) - r - 2, Math.min(y1, y2) - r - 2,
        Math.max(x1, x2) + r + 2, Math.max(y1, y2) + r + 2, (x, y) => {
    const t = clamp01(((x - x1) * dx + (y - y1) * dy) / len2);
    const d = Math.hypot(x - (x1 + dx * t), y - (y1 + dy * t));
    if (d > r + 1) return null;
    return [c, alpha * clamp01(r + 0.5 - d)];
  });
}

// Filled polygon from sampled outline points; shade fn gets (x, y).
function poly(pts: [number, number][], shade: (x: number, y: number) => RGB, alpha = 1) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const [px, py] of pts) {
    x0 = Math.min(x0, px); y0 = Math.min(y0, py);
    x1 = Math.max(x1, px); y1 = Math.max(y1, py);
  }
  paint(x0 - 1, y0 - 1, x1 + 1, y1 + 1, (x, y) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi)
        inside = !inside;
    }
    return inside ? [shade(x, y), alpha] : null;
  });
}

// Sample a closed Catmull-Rom spline through control points -> smooth blob.
function blobOutline(ctrl: [number, number][], per = 14): [number, number][] {
  const out: [number, number][] = [], n = ctrl.length;
  for (let i = 0; i < n; i++) {
    const p0 = ctrl[(i - 1 + n) % n], p1 = ctrl[i];
    const p2 = ctrl[(i + 1) % n], p3 = ctrl[(i + 2) % n];
    for (let k = 0; k < per; k++) {
      const t = k / per, t2 = t * t, t3 = t2 * t;
      out.push([0, 1].map(ax => 0.5 * (2 * p1[ax] + (-p0[ax] + p2[ax]) * t +
        (2 * p0[ax] - 5 * p1[ax] + 4 * p2[ax] - p3[ax]) * t2 +
        (-p0[ax] + 3 * p1[ax] - 3 * p2[ax] + p3[ax]) * t3)) as [number, number]);
    }
  }
  return out;
}

// ---------- palette ----------
const CREAM: RGB = [252, 238, 214], PEACH: RGB = [246, 205, 160];
const WALL_LO: RGB = [232, 176, 128], WOOD: RGB = [166, 106, 62];
const WOOD_DK: RGB = [128, 76, 42], TEAL: RGB = [64, 168, 160];
const TEAL_DK: RGB = [34, 112, 110], TEAL_LT: RGB = [128, 214, 200];
const SCREEN: RGB = [38, 52, 64], GLOW: RGB = [255, 214, 120];
const CRUST_HI: RGB = [238, 178, 96], CRUST: RGB = [206, 128, 58];
const CRUST_DK: RGB = [150, 84, 36], CRUMB: RGB = [250, 228, 178];
const FLOUR: RGB = [255, 252, 244], APRON: RGB = [250, 244, 228];
const CHEEK: RGB = [248, 150, 130], INK: RGB = [70, 44, 34];

// ---------- background: warm, simple kitchen ----------
paint(0, 0, W, H, (x, y) => {
  const t = y / H;
  let c = mix(CREAM, PEACH, clamp01(t * 1.5));
  if (t > 0.62) c = mix(c, WALL_LO, clamp01((t - 0.62) * 2.2));
  const vig = Math.hypot(x - 512, y - 470) / 760;
  c = mix(c, [214, 150, 104], clamp01((vig - 0.55) * 0.55));
  return [c, 1];
});
// big soft arch of window light behind the pair
puff(500, 430, 470, [255, 244, 205], 0.55, 1.05);
rrect(500, 400, 760, 700, 340, 0, [255, 240, 200], [250, 216, 168], 0.35);
// shelf with two jars, kept quiet on the right
rrect(858, 238, 250, 16, 7, 0, WOOD, WOOD_DK);
rrect(800, 182, 62, 96, 14, 0, [214, 160, 110], [188, 128, 82]);
rrect(800, 140, 66, 18, 8, 0, WOOD_DK, WOOD_DK);
rrect(892, 196, 52, 68, 12, 0, [150, 190, 178], [112, 156, 146]);
rrect(892, 164, 56, 16, 8, 0, WOOD_DK, WOOD_DK);
// hanging pan, left
capsule(128, 60, 128, 130, 6, WOOD_DK);
ellipse(128, 196, 62, 66, 0, [120, 130, 138], [84, 94, 104]);
ellipse(128, 192, 46, 50, 0, [150, 160, 166], [110, 120, 128]);
// counter
paint(0, 872, W, H, (x, y) => {
  const t = (y - 872) / 152;
  let c = mix([196, 132, 80], WOOD_DK, t);
  if (Math.abs(((x + y * 2.2) % 128)) < 2) c = mix(c, WOOD_DK, 0.35);
  return [c, 1];
});
rrect(512, 876, 1060, 22, 10, 0, [214, 152, 96], [186, 122, 72]);
// spilled flour + slumped sack on the counter (the lost flour fight)
puff(210, 924, 140, FLOUR, 0.85, 0.22);
puff(320, 938, 90, FLOUR, 0.7, 0.2);
poly(blobOutline([[92, 928], [96, 856], [140, 822], [196, 830], [224, 876],
                  [218, 928]], 10),
     (x, y) => mix([238, 220, 188], [202, 176, 136], clamp01((y - 820) / 115)));
rrect(158, 838, 118, 34, 14, -4, [222, 200, 162], [196, 170, 128]); // folded sack top
rrect(158, 892, 104, 30, 8, -2, [206, 128, 92], [186, 108, 74]);    // sack label band
puff(210, 862, 52, FLOUR, 0.9, 0.45);
// little mixing bowl right, flour heaped in it
poly(blobOutline([[806, 892], [962, 892], [932, 946], [836, 946]], 6),
     (x, y) => mix([214, 110, 86], [160, 72, 56], clamp01((y - 890) / 60)));
ellipse(884, 892, 78, 20, 0, [232, 142, 116], [204, 104, 82]);
ellipse(884, 884, 56, 17, 0, FLOUR, [238, 230, 212]);

// ground shadow under robot
puff(440, 952, 250, [120, 70, 40], 0.4, 0.16);

// ---------- robot: leaning LEFT as counterweight ----------
// braced legs: one planted, one kicked out for balance
capsule(408, 812, 372, 906, 30, TEAL_DK);
capsule(500, 812, 566, 894, 30, TEAL_DK);
ellipse(356, 922, 58, 24, -6, TEAL, TEAL_DK);       // left foot flat
ellipse(592, 908, 58, 24, 16, TEAL, TEAL_DK);       // right foot braced on toe
rrect(356, 934, 112, 16, 8, -6, INK, INK, 0.85);
rrect(592, 920, 112, 16, 8, 16, INK, INK, 0.85);

// body, tilted with the lean
rrect(448, 742, 252, 210, 74, -9, TEAL_LT, TEAL_DK);
// apron over the belly, also leaning
rrect(440, 762, 196, 188, 58, -9, APRON, [226, 210, 182]);
capsule(372, 676, 330, 620, 11, APRON);              // apron strap up-left
capsule(512, 668, 548, 612, 11, APRON);
// flour handprint slapped on the apron: palm + stubby fingers + thumb
ellipse(474, 798, 34, 30, -14, FLOUR, [240, 234, 218], 0.96);
for (let i = 0; i < 4; i++)
  capsule(448 + i * 17, 778, 442 + i * 19, 748 - (i === 1 || i === 2 ? 10 : 0), 8.5, FLOUR, 0.96);
capsule(442, 800, 416, 786, 9, FLOUR, 0.96);
puff(398, 716, 30, FLOUR, 0.8, 0.8);
puff(430, 858, 44, FLOUR, 0.65, 0.5);

// arms straining up to the tilted board
capsule(352, 690, 300, 520, 27, TEAL);               // left upper arm
capsule(300, 520, 316, 404, 24, TEAL);               // left forearm
ellipse(300, 520, 30, 30, 0, TEAL_DK, TEAL_DK);      // elbow joint
capsule(548, 676, 618, 560, 27, TEAL);               // right upper arm, stretched
capsule(618, 560, 646, 452, 24, TEAL);               // right forearm
ellipse(618, 560, 30, 30, 0, TEAL_DK, TEAL_DK);
// effort wobble marks by the elbows
capsule(238, 486, 262, 512, 6, INK, 0.55);
capsule(228, 536, 256, 548, 6, INK, 0.55);
capsule(676, 520, 700, 496, 6, INK, 0.55);

// head: big, tilted with the lean, hopeful face
rrect(424, 540, 330, 286, 96, -8, TEAL_LT, TEAL);
// ear caps + antenna with a flour-dusted bobble
ellipse(252, 552, 34, 52, -8, TEAL_DK, TEAL_DK);
ellipse(596, 506, 34, 52, -8, TEAL_DK, TEAL_DK);
capsule(336, 414, 272, 330, 9, TEAL_DK);
ellipse(266, 320, 24, 24, 0, [250, 170, 90], [226, 128, 62]);
ellipse(258, 312, 15, 11, -20, FLOUR, [240, 234, 218], 0.95);
// face screen
rrect(424, 548, 262, 214, 78, -8, [58, 76, 92], SCREEN);
// flour splat slapped across one corner of the face, clear of the eye
ellipse(314, 472, 38, 29, -18, FLOUR, [238, 230, 212], 0.96);
ellipse(348, 448, 24, 17, -18, FLOUR, [240, 234, 218], 0.94);
ellipse(294, 508, 20, 26, -10, FLOUR, [238, 230, 212], 0.92);
ellipse(374, 478, 11, 9, 0, FLOUR, FLOUR, 0.9);
// eyes: left round and hopeful, right squinting with pride/effort
puff(366, 532, 44, GLOW, 0.5);
ellipse(366, 532, 27, 34, -8, [255, 238, 190], GLOW);
ellipse(374, 520, 9, 12, -8, FLOUR, FLOUR);
capsule(450, 548, 482, 526, 12, GLOW);               // squint: proud ^ arc
capsule(482, 526, 514, 544, 12, GLOW);
// raised brow over the hopeful eye, effort brow over the squint
capsule(332, 484, 400, 470, 9, GLOW, 0.9);
capsule(452, 496, 514, 488, 9, GLOW, 0.75);
// proud open smile: shallow three-segment arc + tiny tongue
capsule(398, 612, 428, 630, 10, GLOW);
capsule(428, 630, 462, 630, 10, GLOW);
capsule(462, 630, 492, 610, 10, GLOW);
ellipse(446, 636, 15, 9, 0, [248, 150, 140], [238, 124, 116]);
// cheeks
puff(326, 598, 38, CHEEK, 0.9, 0.7);
puff(532, 574, 38, CHEEK, 0.9, 0.7);

// flour cloud bursting by the head: shaded cores so it reads on cream
for (const [cx, cy, r] of [[196, 430, 64], [254, 392, 50], [150, 480, 46],
    [228, 474, 42], [290, 434, 36]] as const) {
  puff(cx, cy + 8, r, [226, 206, 182], 0.55, 0.88);
  ellipse(cx, cy, r * 0.72, r * 0.62, 0, FLOUR, [242, 234, 216], 0.92);
}

// ---------- the board: tilted hard, loaf sliding right ----------
const board = blobOutline([[238, 344], [560, 396], [856, 450], [868, 502],
                           [560, 452], [248, 402]], 8);
poly(board, (x, y) => {
  const t = clamp01((y - (322 + (x - 238) * 0.17)) / 58);
  let c = mix([232, 182, 118], [176, 116, 66], t);
  if (t > 0.72) c = mix(c, WOOD_DK, 0.55);           // dark front edge band
  if (Math.abs(((y - x * 0.17) % 26)) < 2.2) c = mix(c, WOOD_DK, 0.4);
  return c;
});
// board handle with a hanging hole, sticking out of the high left end
ellipse(232, 372, 40, 26, 10, [206, 148, 92], WOOD_DK);
ellipse(216, 374, 11, 9, 10, [240, 214, 176], [240, 214, 176]);
// hands gripping the underside (drawn over board edge)
ellipse(322, 398, 34, 26, 10, TEAL, TEAL_DK);
capsule(300, 382, 296, 362, 10, TEAL);
capsule(326, 388, 326, 366, 10, TEAL);
ellipse(650, 452, 34, 26, 10, TEAL, TEAL_DK);
capsule(628, 436, 624, 416, 10, TEAL);
capsule(654, 442, 654, 420, 10, TEAL);
// flour dusting on the board
puff(420, 386, 90, FLOUR, 0.55, 0.22);
puff(700, 438, 80, FLOUR, 0.5, 0.22);

// ---------- THE LOAF: lopsided, sagging, drooping off the edge ----------
// Left end stands tall; the heavy right end slumps over the board's edge and
// hangs down like it is about to slide off entirely.
const loafCtrl: [number, number][] = [
  [316, 356], [330, 268], [420, 208], [524, 222], [606, 282],   // tall left dome, sagging middle
  [716, 300], [818, 350], [876, 438], [866, 540], [796, 592],   // heavy end slumped over the edge
  [728, 548], [712, 462], [612, 414], [470, 386], [368, 372],   // underside back along board
];
const loaf = blobOutline(loafCtrl, 16);
// dark outline pass, scaled a touch about the loaf's centre
const lc: [number, number] = [590, 400];
poly(loaf.map(([x, y]) => [lc[0] + (x - lc[0]) * 1.022, lc[1] + (y - lc[1]) * 1.03]),
     () => CRUST_DK);
poly(loaf, (x, y) => {
  const t = clamp01((y - 200) / 400);
  let c = mix(CRUST_HI, CRUST, clamp01(t * 1.6));
  if (t > 0.62) c = mix(c, CRUST_DK, clamp01((t - 0.62) * 1.8));
  const sheen = Math.hypot(x - 440, y - 258) / 300;
  c = mix(c, [252, 206, 138], clamp01(1 - sheen) * 0.55);
  return c;
});
// fold crease where the loaf bends over the board's edge + stretch shade
capsule(720, 442, 742, 518, 9, CRUST_DK, 0.3);
capsule(740, 436, 758, 502, 6, CRUST_DK, 0.22);
puff(800, 566, 66, CRUST_DK, 0.4, 0.7);
// scoring slashes following the droop: tapered pale lenses of crumb
const slash = (x1: number, y1: number, x2: number, y2: number, w: number) => {
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  const ang = Math.atan2(y2 - y1, x2 - x1), len = Math.hypot(x2 - x1, y2 - y1);
  const pts: [number, number][] = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10, off = Math.sin(t * Math.PI) * w;
    pts.push([x1 + (x2 - x1) * t - Math.sin(ang) * off,
              y1 + (y2 - y1) * t + Math.cos(ang) * off]);
  }
  for (let i = 10; i >= 0; i--) {
    const t = i / 10, off = Math.sin(t * Math.PI) * w * 0.55;
    pts.push([x1 + (x2 - x1) * t + Math.sin(ang) * off,
              y1 + (y2 - y1) * t - Math.cos(ang) * off]);
  }
  void mx; void my; void len;
  poly(pts, () => CRUMB);
  capsule(x1 + (x2 - x1) * 0.22, y1 + (y2 - y1) * 0.22,
          x1 + (x2 - x1) * 0.78, y1 + (y2 - y1) * 0.78, w * 0.34, [255, 242, 206]);
};
slash(388, 266, 490, 240, 20);
slash(516, 294, 622, 304, 19);
slash(664, 342, 756, 396, 18);                        // slash bends with the sag
slash(792, 452, 806, 542, 15);                        // slash on the hanging end
// flour dusting patches on the crust
puff(452, 228, 74, FLOUR, 0.5, 0.42);
puff(636, 306, 60, FLOUR, 0.45, 0.45);
puff(806, 420, 44, FLOUR, 0.4, 0.7);
puff(356, 316, 40, FLOUR, 0.45, 0.6);
// steam wisps off the hot loaf: soft stacked puffs, fading upward
for (const [sx, sy] of [[430, 176], [566, 196], [706, 248]] as const)
  for (let i = 0; i < 4; i++)
    puff(sx + Math.sin(i * 1.7) * 13, sy - i * 26, 17 + i * 5, FLOUR, 0.34 - i * 0.07, 0.9);
// crumbs falling from the drooping end, with little motion trails
for (const [cx, cy, r] of [[828, 640, 13], [786, 700, 10], [846, 742, 8],
                           [758, 790, 7]] as const) {
  capsule(cx, cy - r - 26, cx, cy - r - 6, 4, INK, 0.4);
  ellipse(cx, cy, r, r * 0.85, 20, CRUST_HI, CRUST_DK);
}
// airborne flour speckles, clustered around the pair (deterministic)
for (let i = 0; i < 150; i++) {
  const x = 150 + rnd() * 720, y = 170 + rnd() * 640, r = 1.4 + rnd() * 2.8;
  ellipse(x, y, r, r, 0, FLOUR, FLOUR, 0.3 + rnd() * 0.45);
}

// ---------- PNG encode (hand-written, zlib from stdlib) ----------
const crcTable = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (b: Buffer) => {
  let c = -1;
  for (const v of b) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}
const raw = Buffer.alloc(H * (1 + W * 4));
for (let y = 0; y < H; y++) {
  raw[y * (1 + W * 4)] = 0; // filter: none
  raw.set(buf.subarray(y * W * 4, (y + 1) * W * 4), y * (1 + W * 4) + 1);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "entry.png"), png);
console.log(`entry.png ${W}x${H} ${png.length} bytes -> ${outDir}`);
