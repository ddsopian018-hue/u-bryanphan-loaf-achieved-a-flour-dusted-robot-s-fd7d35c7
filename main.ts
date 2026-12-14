/* Loaf Achieved: a flour-dusted robot hoists its lopsided first sourdough.
   Pure Node, no dependencies: analytic SDF shapes rasterised into a pixel
   buffer with soft shading, then encoded as PNG by hand (zlib + CRC32). */
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const W = 1024, H = 1024;
const px = new Float32Array(W * H * 3);

/* ---------- colour helpers ---------- */
type Col = [number, number, number];
const C = (hex: string): Col => [
  parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16),
];
const mix = (a: Col, b: Col, t: number): Col => [
  a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t,
];
const clamp01 = (v: number) => v < 0 ? 0 : v > 1 ? 1 : v;

function blend(x: number, y: number, col: Col, a: number) {
  if (a <= 0) return;
  const i = (y * W + x) * 3;
  px[i] += (col[0] - px[i]) * a;
  px[i + 1] += (col[1] - px[i + 1]) * a;
  px[i + 2] += (col[2] - px[i + 2]) * a;
}

/* ---------- SDF primitives (signed distance, negative inside) ---------- */
type SDF = (x: number, y: number) => number;
const ell = (cx: number, cy: number, rx: number, ry: number, rot = 0): SDF => {
  const cs = Math.cos(rot), sn = Math.sin(rot);
  return (x, y) => {
    const dx = x - cx, dy = y - cy;
    const u = (dx * cs + dy * sn) / rx, v = (-dx * sn + dy * cs) / ry;
    const k = Math.sqrt(u * u + v * v);
    return (k - 1) * Math.min(rx, ry);
  };
};
const circ = (cx: number, cy: number, r: number): SDF => ell(cx, cy, r, r);
const rrect = (cx: number, cy: number, hw: number, hh: number, r: number, rot = 0): SDF => {
  const cs = Math.cos(rot), sn = Math.sin(rot);
  return (x, y) => {
    const dx = x - cx, dy = y - cy;
    const u = Math.abs(dx * cs + dy * sn) - (hw - r);
    const v = Math.abs(-dx * sn + dy * cs) - (hh - r);
    const ax = Math.max(u, 0), ay = Math.max(v, 0);
    return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(u, v), 0) - r;
  };
};
const capsule = (x1: number, y1: number, x2: number, y2: number, r: number): SDF => {
  const vx = x2 - x1, vy = y2 - y1, len2 = vx * vx + vy * vy;
  return (x, y) => {
    let t = ((x - x1) * vx + (y - y1) * vy) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = x - (x1 + vx * t), dy = y - (y1 + vy * t);
    return Math.sqrt(dx * dx + dy * dy) - r;
  };
};
const smin = (a: number, b: number, k: number) => {
  const h = clamp01(0.5 + 0.5 * (b - a) / k);
  return b * (1 - h) + a * h - k * h * (1 - h);
};
const union = (...fs: SDF[]): SDF => (x, y) => Math.min(...fs.map((f) => f(x, y)));
const blob = (k: number, ...fs: SDF[]): SDF => (x, y) => {
  let d = fs[0](x, y);
  for (let i = 1; i < fs.length; i++) d = smin(d, fs[i](x, y), k);
  return d;
};

/* Fill an SDF shape; colour may be a function of position for soft shading. */
function fill(d: SDF, col: Col | ((x: number, y: number) => Col),
              bbox: [number, number, number, number], alpha = 1) {
  const x0 = Math.max(0, Math.floor(bbox[0])), x1 = Math.min(W - 1, Math.ceil(bbox[2]));
  const y0 = Math.max(0, Math.floor(bbox[1])), y1 = Math.min(H - 1, Math.ceil(bbox[3]));
  const isFn = typeof col === "function";
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const a = clamp01(0.5 - d(x, y)) * alpha;
      if (a > 0) blend(x, y, isFn ? (col as (x: number, y: number) => Col)(x, y) : (col as Col), a);
    }
  }
}
/* Shape with a soft cartoon outline: expanded dark pass, then the fill. */
function outlined(d: SDF, col: Col | ((x: number, y: number) => Col),
                  bbox: [number, number, number, number], w = 6, line: Col = C("#5a3423")) {
  const pad: [number, number, number, number] =
    [bbox[0] - w - 2, bbox[1] - w - 2, bbox[2] + w + 2, bbox[3] + w + 2];
  fill((x, y) => d(x, y) - w, line, pad);
  fill(d, col, bbox);
}
/* Soft shadow / glow: alpha falls off with distance outside the shape. */
function soft(d: SDF, col: Col, bbox: [number, number, number, number], blur: number, alpha: number) {
  const x0 = Math.max(0, Math.floor(bbox[0])), x1 = Math.min(W - 1, Math.ceil(bbox[2]));
  const y0 = Math.max(0, Math.floor(bbox[1])), y1 = Math.min(H - 1, Math.ceil(bbox[3]));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const t = clamp01(1 - Math.max(d(x, y), 0) / blur);
      blend(x, y, col, alpha * t * t);
    }
  }
}
/* Vertical gradient colour function between two stops. */
const vgrad = (top: Col, bot: Col, yTop: number, yBot: number) =>
  (_x: number, y: number) => mix(top, bot, clamp01((y - yTop) / (yBot - yTop)));

/* Deterministic speckle source. */
let seed = 20261214;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

/* ================= background: warm uncluttered kitchen ================= */
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const t = y / H;
    let col = mix(C("#ffdfae"), C("#eda06a"), Math.pow(t, 1.25));
    /* morning light pool behind the hero */
    const dx = (x - 512) / 560, dy = (y - 430) / 520;
    const glow = Math.max(0, 1 - (dx * dx + dy * dy));
    col = mix(col, C("#fff3d2"), glow * glow * 0.75);
    const i = (y * W + x) * 3;
    px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2];
  }
}
/* arched window glow */
const arch = blob(30, ell(512, 330, 372, 300), rrect(512, 600, 372, 330, 40));
fill(arch, vgrad(C("#fff6da"), C("#ffd9a0"), 40, 900), [130, 20, 894, 940], 0.85);
fill((x, y) => arch(x, y) + 14, C("#e8a266"), [130, 20, 894, 940], 0.0);
soft((x, y) => Math.abs(arch(x, y)) - 5, C("#d98d54"), [120, 10, 904, 950], 26, 0.35);
/* window mullions, barely there */
fill(rrect(512, 330, 9, 300, 9), C("#eab078"), [495, 20, 530, 640], 0.18);
fill(rrect(512, 330, 372, 9, 9), C("#eab078"), [130, 313, 894, 348], 0.14);
/* hanging pans in the top corners, quiet silhouettes */
for (const [cx, cy, r] of [[112, 150, 58], [918, 138, 50]] as const) {
  fill(capsule(cx, 0, cx, cy - r + 8, 6), C("#b06a3e"), [cx - 12, 0, cx + 12, cy], 0.8);
  fill(circ(cx, cy, r), vgrad(C("#c97e4a"), C("#9c5527"), cy - r, cy + r),
    [cx - r, cy - r, cx + r, cy + r], 0.9);
  fill(circ(cx, cy, r * 0.68), C("#a55f30"), [cx - r, cy - r, cx + r, cy + r], 0.8);
  fill(ell(cx - r * 0.35, cy - r * 0.4, r * 0.3, r * 0.16, -0.6), C("#ffd9a8"),
    [cx - r, cy - r, cx + r, cy + r], 0.5);
}
/* little shelf jars, far sides only */
for (const sx of [70, 830]) {
  fill(rrect(sx + 62, 560, 78, 9, 9), C("#a55f30"), [sx - 20, 545, sx + 145, 575], 0.85);
  const jarCols = [C("#d96f4e"), C("#7fb069"), C("#e9c46a")];
  for (let j = 0; j < 3; j++) {
    const jx = sx + 18 + j * 46;
    fill(rrect(jx, 518, 17, 34, 8), jarCols[j], [jx - 20, 478, jx + 20, 556], 0.9);
    fill(rrect(jx, 486, 13, 7, 5), C("#8a4b2a"), [jx - 16, 476, jx + 16, 496], 0.9);
  }
}

/* counter */
fill(rrect(512, 952, 560, 90, 26), vgrad(C("#b06a3e"), C("#7c3f20"), 862, 1024), [0, 856, 1024, 1024]);
fill(ell(512, 884, 560, 34), vgrad(C("#cf8a52"), C("#a55f30"), 850, 918), [0, 846, 1024, 922]);
for (let i = 0; i < 5; i++) {
  const y = 934 + i * 20;
  fill(capsule(30, y, 994, y + (i % 2 ? 4 : -3), 3), C("#6e371c"), [0, y - 8, 1024, y + 10], 0.35);
}

/* ================= arms (behind board, in front of kitchen) ================= */
const teal = vgrad(C("#8fd0c2"), C("#4d9a94"), 380, 900);
const armLine = C("#3d5a52");
function arm(sx: number, sy: number, ex: number, ey: number, hx: number, hy: number) {
  const upper = capsule(sx, sy, ex, ey, 34);
  const fore = capsule(ex, ey, hx, hy, 30);
  outlined(union(upper, fore), teal,
    [Math.min(sx, ex, hx) - 45, Math.min(sy, ey, hy) - 45,
     Math.max(sx, ex, hx) + 45, Math.max(sy, ey, hy) + 45], 6, armLine);
  outlined(circ(ex, ey, 33), C("#57a89e"), [ex - 43, ey - 43, ex + 43, ey + 43], 6, armLine);
  fill(circ(ex, ey, 14), C("#e07856"), [ex - 17, ey - 17, ex + 17, ey + 17]);
  fill(circ(ex, ey, 6), C("#ffd9a8"), [ex - 8, ey - 8, ex + 8, ey + 8]);
  /* segmented robot rings along the forearm */
  for (const t of [0.32, 0.58, 0.82]) {
    const rx = ex + (hx - ex) * t, ry = ey + (hy - ey) * t;
    fill(circ(rx, ry, 30), C("#3d7a72"), [rx - 34, ry - 34, rx + 34, ry + 34], 0.35);
    fill(circ(rx, ry, 24), C("#8fd0c2"), [rx - 28, ry - 28, rx + 28, ry + 28], 0.35);
  }
}
arm(392, 712, 262, 566, 338, 402);
arm(632, 712, 768, 580, 700, 428);

/* ================= the lopsided loaf on its board ================= */
soft(ell(512, 420, 330, 40), C("#8a4b2a"), [160, 360, 870, 480], 60, 0.3);
const loaf = blob(46,
  ell(352, 288, 128, 92, -0.12),     /* small left shoulder */
  ell(478, 252, 178, 122, 0.05),     /* main dome */
  ell(648, 282, 168, 132, 0.22),     /* heavy right mass */
  ell(742, 352, 104, 116, 0.35),     /* sagging toward the edge */
  ell(420, 206, 84, 62, -0.3),       /* hopeful little peak */
);
const crust = (x: number, y: number) => {
  const t = clamp01((y - 130) / 330);
  const side = clamp01((x - 300) / 560);
  return mix(mix(C("#f0b45e"), C("#c97a2e"), t), C("#9c551f"), side * side * 0.55);
};
outlined(loaf, crust, [205, 105, 865, 490], 7, C("#6e371c"));
/* toasted blotches + flour dusting on the crust */
for (let i = 0; i < 30; i++) {
  const x = 300 + rnd() * 500, y = 160 + rnd() * 240;
  if (loaf(x, y) < -26) {
    fill(ell(x, y, 12 + rnd() * 30, 8 + rnd() * 16, rnd() * 3),
      rnd() > 0.45 ? C("#a55f24") : C("#f7cd82"), [x - 46, y - 30, x + 46, y + 30], 0.17);
  }
}
for (let i = 0; i < 22; i++) {
  const x = 320 + rnd() * 460, y = 150 + rnd() * 150;
  if (loaf(x, y) < -18) {
    fill(ell(x, y, 14 + rnd() * 34, 7 + rnd() * 12, rnd() * 3), C("#fff6e6"),
      [x - 52, y - 24, x + 52, y + 24], 0.3);
  }
}
/* score slashes: pale, uneven, one sliding downhill */
const slash = (cx: number, cy: number, len: number, rot: number) => {
  const d = ell(cx, cy, len, 13, rot);
  fill((x, y) => d(x, y) - 5, C("#8a4b1e"), [cx - len - 14, cy - 44, cx + len + 14, cy + 44], 0.55);
  fill(d, vgrad(C("#fff0c8"), C("#f2cf8e"), cy - 20, cy + 22),
    [cx - len - 8, cy - 36, cx + len + 8, cy + 36]);
};
slash(402, 238, 66, -0.62);
slash(540, 216, 78, -0.55);
slash(682, 262, 62, -0.3);
/* a bubble bump that clearly should not be there */
outlined(circ(614, 176, 25), crust, [580, 142, 648, 210], 6, C("#6e371c"));
fill(ell(605, 166, 10, 6, -0.6), C("#ffe9bb"), [590, 154, 620, 178], 0.8);
/* crust highlight */
fill(ell(452, 196, 130, 44, -0.18), C("#ffe3ac"), [310, 140, 600, 260], 0.4);

/* board, tilted so the loaf is visibly winning the argument */
const board = rrect(512, 392, 330, 24, 24, 0.055);
outlined(board, vgrad(C("#cf8a52"), C("#9c5a2c"), 362, 428), [172, 336, 852, 452], 6, C("#6e371c"));
for (const gy of [-9, 3, 13]) {
  fill(capsule(226, 392 + gy - 16, 800, 392 + gy + 16, 3), C("#8a4b2a"),
    [210, 350, 816, 440], 0.4);
}
fill(circ(196, 376, 13), C("#7c3f20"), [178, 358, 214, 394]); /* board handle hole end */

/* the sag: a lobe of loaf drooping over the board's front edge */
const sag = blob(34, ell(772, 420, 84, 102, 0.3), ell(738, 498, 46, 58, 0.15));
outlined(sag, crust, [668, 300, 872, 572], 7, C("#6e371c"));
fill(ell(748, 384, 34, 52, 0.3), C("#f7cd82"), [700, 322, 800, 446], 0.45);
fill(ell(730, 520, 16, 10, 0), C("#fff0c8"), [708, 504, 754, 538], 0.7);
/* crumbs escaping on the low side */
for (const [x, y, r] of [[862, 520, 13], [838, 586, 10], [884, 640, 8], [812, 660, 7]] as const) {
  outlined(circ(x, y, r), C("#c97a2e"), [x - r - 8, y - r - 8, x + r + 8, y + r + 8], 4, C("#6e371c"));
}
for (const [x, y] of [[846, 492], [872, 578]] as const) {
  fill(capsule(x, y, x + 26, y + 40, 4), C("#a55f30"), [x - 8, y - 8, x + 36, y + 50], 0.5);
}
/* steam curls */
for (const sx of [408, 548, 672]) {
  for (let i = 0; i < 16; i++) {
    const t = i / 15;
    const x = sx + Math.sin(t * 5.2 + sx) * 22 * t;
    const y = 168 - t * 118;
    fill(circ(x, y, 7 + t * 15), C("#ffffff"), [x - 26, y - 26, x + 26, y + 26], 0.16 * (1 - t * 0.5));
  }
}
/* proud sparkles */
function sparkle(cx: number, cy: number, s: number) {
  const star: SDF = (x, y) => {
    const dx = Math.abs(x - cx) / s, dy = Math.abs(y - cy) / s;
    return (Math.pow(dx, 0.62) + Math.pow(dy, 0.62) - 1) * s * 0.45;
  };
  fill(star, C("#ffcf5e"), [cx - s, cy - s, cx + s, cy + s], 0.95);
}
sparkle(226, 188, 42); sparkle(820, 196, 50); sparkle(876, 336, 34); sparkle(182, 318, 28);
sparkle(300, 96, 26); sparkle(716, 92, 30);

/* mitten hands gripping the board */
function hand(hx: number, hy: number, flip: number) {
  outlined(ell(hx, hy, 42, 34, flip * 0.3), C("#e07856"),
    [hx - 54, hy - 46, hx + 54, hy + 46], 6, armLine);
  for (let f = 0; f < 3; f++) {
    const fx = hx + flip * (f - 1) * 24;
    outlined(capsule(fx, hy - 26, fx + flip * 6, hy - 52, 11), C("#e07856"),
      [fx - 20, hy - 70, fx + 20, hy - 12], 5, armLine);
  }
  fill(ell(hx - 12, hy - 12, 16, 9, -0.5), C("#ffb08a"), [hx - 32, hy - 26, hx + 8, hy + 2], 0.8);
}
hand(338, 402, 1);
hand(700, 434, -1);

/* ================= robot body ================= */
soft(ell(512, 900, 240, 34), C("#5f2f16"), [250, 850, 780, 950], 44, 0.45);
/* legs and shoes, planted wide with effort */
for (const lx of [442, 584]) {
  outlined(capsule(lx, 828, lx + (lx < 512 ? -34 : 34), 884, 27), C("#4d9a94"),
    [lx - 72, 792, lx + 72, 920], 6, armLine);
}
for (const [fx, flip] of [[398, -1], [630, 1]] as const) {
  outlined(ell(fx, 898, 66, 27, flip * 0.04), vgrad(C("#ef8a63"), C("#c9552f"), 868, 926),
    [fx - 78, 862, fx + 78, 934], 6, C("#6e371c"));
  fill(ell(fx - 22, 886, 26, 9, -0.15), C("#ffd0b0"), [fx - 54, 872, fx + 10, 902], 0.8);
  fill(ell(fx + flip * 30, 892, 24, 12, 0), C("#ffffff"), [fx - 2, 874, fx + 62, 912], 0.75);
}
/* torso */
const torso = blob(40, ell(512, 748, 168, 140), rrect(512, 812, 152, 92, 60));
outlined(torso, teal, [332, 596, 692, 916], 7, armLine);
fill(ell(438, 700, 52, 86, 0.35), C("#c8ece2"), [374, 602, 502, 800], 0.5);
/* apron: cream, flour-dusted, with a pocket; short enough to show the shoes */
const apron = blob(30, rrect(512, 766, 128, 104, 46), ell(512, 856, 132, 40));
outlined(apron, vgrad(C("#fff8ec"), C("#f3dfc2"), 656, 900),
  [368, 648, 656, 908], 6, C("#8a6a4a"));
const pocket = rrect(512, 820, 56, 42, 14);
outlined(pocket, C("#f7e8ce"), [446, 768, 578, 872], 5, C("#8a6a4a"));
/* wheat stalk embroidered on the pocket */
fill(capsule(512, 850, 512, 800, 4), C("#c98a2e"), [502, 792, 522, 858]);
for (let i = 0; i < 3; i++) {
  const y = 808 + i * 14;
  fill(ell(498, y, 13, 6, -0.7), C("#e0a83e"), [480, y - 14, 516, y + 14]);
  fill(ell(526, y, 13, 6, 0.7), C("#e0a83e"), [508, y - 14, 544, y + 14]);
}
/* flour all over the apron */
for (let i = 0; i < 26; i++) {
  const x = 408 + rnd() * 208, y = 692 + rnd() * 180;
  if (apron(x, y) < -14) {
    fill(ell(x, y, 10 + rnd() * 30, 7 + rnd() * 16, rnd() * 3), C("#ffffff"),
      [x - 44, y - 28, x + 44, y + 28], 0.55);
  }
}
fill(ell(446, 752, 46, 30, 0.4), C("#ffffff"), [392, 712, 502, 794], 0.85);
fill(ell(596, 762, 36, 24, -0.3), C("#ffffff"), [552, 730, 640, 796], 0.8);
/* coral collar band over the apron top, with a glowing heart light */
outlined(ell(512, 704, 116, 27),
  vgrad(C("#f08a63"), C("#d95f3d"), 672, 734), [388, 668, 636, 740], 6, C("#6e371c"));
fill(ell(448, 694, 34, 9, -0.15), C("#ffb08a"), [408, 678, 490, 712], 0.8);
soft(circ(512, 704, 20), C("#ffcf5e"), [478, 670, 546, 738], 26, 0.65);
fill(blob(10, circ(503, 698, 9), circ(521, 698, 9), ell(512, 710, 11, 12)),
  C("#ffe9a8"), [488, 682, 536, 728]);

/* ================= head ================= */
/* ear knobs */
for (const ex of [318, 706]) {
  outlined(circ(ex, 566, 40), vgrad(C("#f08a63"), C("#c9552f"), 520, 614),
    [ex - 52, 514, ex + 52, 618], 6, C("#6e371c"));
  fill(circ(ex, 566, 17), C("#ffd9a8"), [ex - 20, 543, ex + 20, 589]);
}
const head = blob(36, ell(512, 548, 192, 162), rrect(512, 592, 172, 116, 70));
outlined(head, vgrad(C("#9fd8cb"), C("#57a89e"), 380, 716), [308, 374, 716, 722], 7, armLine);
fill(ell(420, 472, 74, 40, -0.5), C("#d8f2ea"), [336, 420, 508, 528], 0.65);
/* flour cap dumped on top of the head, dripping */
const flourCap = blob(26,
  ell(448, 420, 118, 52, -0.14), ell(540, 404, 84, 46, 0.1),
  ell(382, 462, 30, 52, 0.2), ell(636, 448, 24, 40, -0.15), ell(486, 452, 26, 38, 0));
fill(flourCap, vgrad(C("#ffffff"), C("#f3e4cc"), 350, 520), [316, 344, 676, 530], 0.97);
for (let i = 0; i < 18; i++) {
  const x = 360 + rnd() * 300, y = 392 + rnd() * 70;
  fill(circ(x, y, 3 + rnd() * 7), C("#ffffff"), [x - 12, y - 12, x + 12, y + 12], 0.9);
}
/* face plate */
const face = ell(512, 566, 150, 124);
outlined(face, vgrad(C("#fff6e6"), C("#f7dfba"), 440, 692), [352, 432, 672, 700], 6, C("#8a6a4a"));
/* flour smears on the face */
fill(ell(420, 512, 58, 34, 0.5), C("#ffffff"), [352, 468, 488, 558], 0.62);
fill(ell(606, 622, 48, 28, -0.4), C("#ffffff"), [548, 586, 664, 660], 0.6);
fill(ell(560, 486, 40, 20, 0.2), C("#ffffff"), [512, 458, 610, 516], 0.55);
/* robot panel seam and rivets around the face plate */
for (let i = 0; i <= 22; i++) {
  const a = Math.PI * (0.08 + 0.84 * (i / 22));
  const x = 512 + Math.cos(a) * 172, y = 566 - Math.sin(a) * 146;
  if (y > 452) fill(circ(x, y, 4), C("#3d7a72"), [x - 7, y - 7, x + 7, y + 7], 0.55);
}
for (const [rx, ry] of [[352, 620], [672, 620], [368, 486], [656, 486]] as const) {
  outlined(circ(rx, ry, 11), C("#c8ece2"), [rx - 16, ry - 16, rx + 16, ry + 16], 4, armLine);
  fill(capsule(rx - 6, ry, rx + 6, ry, 3), C("#3d7a72"), [rx - 10, ry - 6, rx + 10, ry + 6]);
}
/* cheeks */
fill(ell(416, 612, 34, 20, 0), C("#f6a08a"), [376, 586, 456, 638], 0.75);
fill(ell(612, 612, 34, 20, 0), C("#f6a08a"), [572, 586, 652, 638], 0.75);
/* open eye, gazing up at the loaf */
soft(circ(452, 548, 40), C("#ffbf47"), [396, 492, 508, 604], 34, 0.55);
outlined(ell(452, 548, 31, 40), C("#3a2a20"), [413, 500, 491, 596], 5, C("#5a3423"));
fill(ell(452, 540, 21, 29), vgrad(C("#ffd97a"), C("#f59a2e"), 508, 572), [426, 506, 478, 574]);
fill(ell(452, 530, 11, 15), C("#4a2c14"), [437, 511, 467, 549]);
fill(circ(442, 520, 7), C("#ffffff"), [432, 510, 452, 530]);
fill(circ(462, 546, 4), C("#ffffff"), [455, 539, 469, 553], 0.9);
/* raised brow over the open eye */
for (let i = 0; i <= 10; i++) {
  const t = i / 10, x = 416 + t * 72, y = 492 - Math.sin(t * Math.PI) * 16;
  fill(circ(x, y, 7), C("#5a4632"), [x - 10, y - 10, x + 10, y + 10]);
}
/* squinting eye: a proud glowing crescent */
soft(ell(576, 548, 46, 26), C("#ffbf47"), [516, 508, 636, 588], 36, 0.6);
for (let i = 0; i <= 16; i++) {
  const t = i / 16, x = 538 + t * 78;
  const y = 556 - Math.sin(t * Math.PI) * 26;
  fill(circ(x, y, 13 - Math.abs(t - 0.5) * 8), C("#f59a2e"), [x - 16, y - 16, x + 16, y + 16]);
}
for (let i = 0; i <= 16; i++) {
  const t = i / 16, x = 540 + t * 74;
  const y = 552 - Math.sin(t * Math.PI) * 25;
  fill(circ(x, y, 6), C("#4a2c14"), [x - 9, y - 9, x + 9, y + 9]);
}
/* little proud nose bolt */
fill(circ(514, 586, 9), C("#e07856"), [502, 574, 526, 598]);
fill(circ(511, 583, 3), C("#ffd0b0"), [506, 578, 516, 588]);
/* open proud smile with tongue */
const mouth = ell(514, 632, 42, 30);
fill(mouth, C("#6e3226"), [466, 596, 562, 668]);
fill(ell(514, 614, 46, 26), C("#fff3dd"), [462, 582, 566, 644]);
fill(ell(514, 646, 24, 13), C("#f28b82"), [486, 628, 542, 662]);
for (let i = 0; i <= 12; i++) {
  const t = i / 12, x = 474 + t * 80;
  const y = 626 + Math.sin(t * Math.PI) * 26;
  fill(circ(x, y, 5), C("#6e3226"), [x - 8, y - 8, x + 8, y + 8]);
}
/* chin flour drip */
fill(ell(470, 682, 16, 24, 0.15), C("#ffffff"), [448, 652, 492, 712], 0.9);

/* flour cloud puffs around the shoulders */
for (const [x, y, r] of [[300, 700, 36], [252, 748, 27], [724, 706, 34], [776, 756, 26],
                         [330, 640, 24], [700, 640, 22]] as const) {
  soft(circ(x, y, r), C("#ffffff"), [x - r - 30, y - r - 30, x + r + 30, y + r + 30], 30, 0.3);
  fill(circ(x, y, r * 0.72), C("#ffffff"), [x - r, y - r, x + r, y + r], 0.34);
}
/* flour motes in the air */
for (let i = 0; i < 90; i++) {
  const x = 120 + rnd() * 784, y = 120 + rnd() * 720;
  fill(circ(x, y, 2 + rnd() * 4), C("#ffffff"), [x - 8, y - 8, x + 8, y + 8], 0.5);
}

/* ================= props on the counter ================= */
/* tipped flour sack, spilling */
soft(ell(168, 902, 130, 26), C("#5f2f16"), [28, 862, 312, 942], 36, 0.4);
fill(ell(196, 902, 128, 24), C("#ffffff"), [60, 872, 328, 932], 0.9);
const sack = blob(24, rrect(158, 812, 76, 88, 30, 0.16), ell(196, 742, 58, 34, 0.3));
outlined(sack, vgrad(C("#f3e2c2"), C("#d9b988"), 700, 910), [66, 694, 262, 916], 6, C("#8a6a4a"));
fill(ell(206, 738, 52, 26, 0.3), C("#ffffff"), [146, 704, 266, 776]);
outlined(rrect(150, 820, 46, 52, 12, 0.16), C("#fff8ec"), [96, 760, 206, 882], 5, C("#8a6a4a"));
fill(capsule(150, 852, 150, 800, 4), C("#c98a2e"), [140, 792, 160, 860]);
for (let i = 0; i < 3; i++) {
  const y = 806 + i * 14;
  fill(ell(136, y, 12, 6, -0.7), C("#e0a83e"), [118, y - 14, 154, y + 14]);
  fill(ell(164, y, 12, 6, 0.7), C("#e0a83e"), [146, y - 14, 182, y + 14]);
}
for (let i = 0; i < 14; i++) {
  const x = 96 + rnd() * 190, y = 884 + rnd() * 26;
  fill(circ(x, y, 3 + rnd() * 6), C("#ffffff"), [x - 10, y - 10, x + 10, y + 10], 0.9);
}
/* mixing bowl with a spoon, right side */
soft(ell(862, 904, 104, 22), C("#5f2f16"), [746, 868, 980, 942], 34, 0.4);
fill(capsule(902, 838, 958, 748, 11), C("#b06a3e"), [884, 730, 976, 856]);
outlined(ell(962, 738, 22, 30, 0.55), C("#cf8a52"), [930, 698, 994, 778], 5, C("#6e371c"));
const bowl = blob(20, ell(862, 856, 96, 52), rrect(862, 830, 96, 26, 12));
outlined(bowl, vgrad(C("#e07856"), C("#b84a2c"), 800, 912), [756, 794, 968, 918], 6, C("#6e371c"));
fill(ell(862, 824, 88, 22), C("#8a3a22"), [768, 796, 956, 852]);
fill(ell(862, 820, 76, 18), C("#ffffff"), [780, 796, 944, 846], 0.95);
fill(ell(830, 862, 40, 14, -0.2), C("#ffb08a"), [784, 842, 878, 884], 0.6);

/* gentle vignette to keep the eye centre-frame */
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const dx = (x - 512) / 720, dy = (y - 512) / 720;
    const v = Math.max(0, dx * dx + dy * dy - 0.55);
    const i = (y * W + x) * 3, f = 1 - Math.min(0.22, v * 0.3);
    px[i] *= f; px[i + 1] *= f; px[i + 2] *= f;
  }
}

/* ================= PNG encoder (CRC32 + zlib, adaptive filters) ================= */
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
const raw = Buffer.alloc(H * (1 + W * 3));
for (let y = 0; y < H; y++) {
  const rowOff = y * (1 + W * 3);
  let bestType = 0, bestScore = Infinity, bestRow: Buffer | null = null;
  for (let type = 0; type <= 4; type++) {
    const row = Buffer.alloc(W * 3);
    let score = 0;
    for (let x = 0; x < W * 3; x++) {
      const cur = Math.round(Math.max(0, Math.min(255, px[y * W * 3 + x])));
      const left = x >= 3 ? Math.round(Math.max(0, Math.min(255, px[y * W * 3 + x - 3]))) : 0;
      const up = y > 0 ? Math.round(Math.max(0, Math.min(255, px[(y - 1) * W * 3 + x]))) : 0;
      const upLeft = y > 0 && x >= 3
        ? Math.round(Math.max(0, Math.min(255, px[(y - 1) * W * 3 + x - 3]))) : 0;
      let pred = 0;
      if (type === 1) pred = left;
      else if (type === 2) pred = up;
      else if (type === 3) pred = (left + up) >> 1;
      else if (type === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      const v = (cur - pred) & 0xff;
      row[x] = v;
      score += v < 128 ? v : 256 - v;
    }
    if (score < bestScore) { bestScore = score; bestType = type; bestRow = row; }
  }
  raw[rowOff] = bestType;
  bestRow!.copy(raw, rowOff + 1);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8;  /* bit depth */
ihdr[9] = 2;  /* truecolour RGB */
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "entry.png"), png);
console.log(`entry.png ${W}x${H} ${png.length} bytes -> ${join(outDir, "entry.png")}`);
