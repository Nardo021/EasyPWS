import { crc32, deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");
const background = [15, 28, 24, 255];
const accent = [62, 207, 142, 255];
const ink = [232, 242, 237, 255];

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

function png(width, height, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    pixels.copy(raw, row + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function blend(distance, radius) {
  const edge = Math.max(0, Math.min(1, radius - distance));
  return edge >= 1 ? 1 : edge;
}

function paint(size, inset) {
  const pixels = Buffer.alloc(size * size * 4);
  const left = size * inset;
  const span = size * (1 - inset * 2);
  const points = [
    [0.12, 0.74],
    [0.36, 0.46],
    [0.58, 0.58],
    [0.86, 0.24],
  ].map(([x, y]) => [left + x * span, left + y * span]);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let [r, g, b, a] = background;
      const baseline = left + span * 0.8;
      if (Math.abs(y - baseline) < Math.max(1, size / 128)) {
        [r, g, b, a] = ink;
        a = 90;
      }
      for (let index = 0; index < points.length - 1; index += 1) {
        const [x1, y1] = points[index];
        const [x2, y2] = points[index + 1];
        const dx = x2 - x1;
        const dy = y2 - y1;
        const length = Math.hypot(dx, dy) || 1;
        const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (length * length)));
        const distance = Math.hypot(x - (x1 + dx * t), y - (y1 + dy * t));
        const cover = blend(distance, Math.max(2, size / 42));
        if (cover > 0) {
          r = Math.round(r + (accent[0] - r) * cover);
          g = Math.round(g + (accent[1] - g) * cover);
          b = Math.round(b + (accent[2] - b) * cover);
          a = 255;
        }
      }
      const [lx, ly] = points[points.length - 1];
      const dot = blend(Math.hypot(x - lx, y - ly), Math.max(3, size / 28));
      if (dot > 0) {
        r = Math.round(r + (accent[0] - r) * dot);
        g = Math.round(g + (accent[1] - g) * dot);
        b = Math.round(b + (accent[2] - b) * dot);
        a = 255;
      }
      const offset = (y * size + x) * 4;
      pixels[offset] = r;
      pixels[offset + 1] = g;
      pixels[offset + 2] = b;
      pixels[offset + 3] = a;
    }
  }
  return png(size, size, pixels);
}

mkdirSync(root, { recursive: true });
writeFileSync(resolve(root, "icon-192.png"), paint(192, 0.16));
writeFileSync(resolve(root, "icon-512.png"), paint(512, 0.16));
writeFileSync(resolve(root, "icon-maskable-512.png"), paint(512, 0.22));
writeFileSync(resolve(root, "apple-touch-icon.png"), paint(180, 0.16));
