/**
 * 生成应用图标（无第三方依赖）：
 *  - assets/icon.png  256x256（窗口 / 托盘）
 *  - build/icon.png   （electron-builder 资源）
 *  - build/icon.ico   含 256x256 PNG 的 ICO（Windows 安装包用）
 *
 * 图形：深蓝渐变圆角方块 + 白色聊天气泡（圆 + 左下小尾巴）
 */
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SIZE = 256;
const outDir = (n) => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", n);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const smooth = (edge0, edge1, x) => {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

// ── 场函数 ──────────────────────────────────────────────────────────────
function roundRectAlpha(x, y, cx, cy, half, r) {
  const dx = Math.max(Math.abs(x - cx) - (half - r), 0);
  const dy = Math.max(Math.abs(y - cy) - (half - r), 0);
  const d = Math.hypot(dx, dy) - r;
  return smooth(0.6, -0.6, -d); // 1px 抗锯齿
}
function circleAlpha(x, y, cx, cy, r) {
  return smooth(0.8, -0.8, -(Math.hypot(x - cx, y - cy) - r));
}
const TAIL = [
  [78, 150],
  [142, 172],
  [102, 200],
];
function triAlpha(x, y, a, b, c) {
  const s1 = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
  const s2 = (c[0] - b[0]) * (y - b[1]) - (c[1] - b[1]) * (x - b[0]);
  const s3 = (a[0] - c[0]) * (y - c[1]) - (a[1] - c[1]) * (x - c[0]);
  const inside = (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0);
  if (!inside) return 0;
  const d = Math.min(Math.abs(s1) / Math.hypot(b[0] - a[0], b[1] - a[1]), Math.abs(s2) / Math.hypot(c[0] - b[0], c[1] - b[1]), Math.abs(s3) / Math.hypot(a[0] - c[0], a[1] - c[1]));
  return smooth(0.8, -0.8, -d);
}

// ── 绘制 ────────────────────────────────────────────────────────────────
const px = Buffer.alloc(SIZE * SIZE * 4);
const top = [0x4d, 0x6b, 0xfe]; // DeepSeek 蓝
const bottom = [0x2f, 0x3f, 0xd8];
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const bg = roundRectAlpha(x, y, 128, 128, 108, 54);
    const t = y / SIZE;
    let [r, g, b] = [0, 0, 0];
    if (bg > 0.003) {
      r = top[0] + (bottom[0] - top[0]) * t;
      g = top[1] + (bottom[1] - top[1]) * t;
      b = top[2] + (bottom[2] - top[2]) * t;
    }
    const w = Math.max(circleAlpha(x, y, 128, 104, 54), triAlpha(x, y, ...TAIL));
    const a = Math.min(1, bg + w);
    if (a > 0.003) {
      // 白色字形叠加在背景上
      const fa = clamp01(Math.min(w, bg));
      r = r + (255 - r) * fa;
      g = g + (255 - g) * fa;
      b = b + (255 - b) * fa;
    }
    const i = (y * SIZE + x) * 4;
    px[i] = Math.round(r);
    px[i + 1] = Math.round(g);
    px[i + 2] = Math.round(b);
    px[i + 3] = Math.round(clamp01(a) * 255);
  }
}

// ── PNG 编码 ────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
const png = encodePng(px, SIZE);

// ── ICO 封装（256x256 单入口，直接内嵌 PNG） ─────────────────────────────
function encodeIco(pngBuf) {
  const header = Buffer.alloc(6 + 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // count
  header[6] = 0; // width 256 -> 0
  header[7] = 0; // height 256 -> 0
  header[8] = 0; // palette
  header[9] = 0; // reserved
  header.writeUInt16LE(1, 10); // planes
  header.writeUInt16LE(32, 12); // bpp
  header.writeUInt32LE(pngBuf.length, 14); // bytes
  header.writeUInt32LE(22, 18); // offset
  return Buffer.concat([header, pngBuf]);
}

mkdirSync(outDir("assets"), { recursive: true });
mkdirSync(outDir("build"), { recursive: true });
writeFileSync(outDir("assets/icon.png"), png);
writeFileSync(outDir("build/icon.png"), png);
writeFileSync(outDir("build/icon.ico"), encodeIco(png));
console.log("icons written: assets/icon.png, build/icon.png, build/icon.ico");