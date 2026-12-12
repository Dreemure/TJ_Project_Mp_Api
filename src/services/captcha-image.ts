/**
 * 图形验证码的纯绘制部分（无 IO，便于单测/本地预览）。
 *
 * 用 Node 自带的 zlib 手写 RGB PNG：不引 canvas/sharp 这类原生依赖。
 */
import { randomInt } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const WIDTH = 120;
const HEIGHT = 40;
const CODE_LENGTH = 4;

/** 5×7 点阵数字，每行一个 5 位掩码（最高位在左）。 */
const GLYPHS: number[][] = [
  [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
  [0b11111, 0b00010, 0b00100, 0b00010, 0b00001, 0b10001, 0b01110],
  [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) {
    c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(width: number, height: number, rgb: Buffer): Buffer {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter: none
    rgb.copy(raw, y * stride + 1, y * width * 3, (y + 1) * width * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 生成 4 位数字验证码文本（0-9，含等概率）。 */
export function randomCaptchaCode(): string {
  return Array.from({ length: CODE_LENGTH }, () => String(randomInt(0, 10))).join('');
}

/** 把 4 位数字画成带噪点的 PNG。 */
export function renderCaptchaImage(code: string): Buffer {
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 3);
  const fill = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) return;
    const i = (y * WIDTH + x) * 3;
    pixels[i] = r;
    pixels[i + 1] = g;
    pixels[i + 2] = b;
  };
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) fill(x, y, 245, 247, 250);
  }

  const scale = 4;
  const glyphWidth = 5 * scale;
  const gap = 8;
  const startX = Math.floor((WIDTH - (CODE_LENGTH * glyphWidth + (CODE_LENGTH - 1) * gap)) / 2);
  for (let i = 0; i < code.length; i++) {
    const glyph = GLYPHS[Number(code[i])] ?? GLYPHS[0]!;
    const color: [number, number, number] = [randomInt(40, 110), randomInt(40, 110), randomInt(40, 110)];
    const baseX = startX + i * (glyphWidth + gap);
    const baseY = Math.floor((HEIGHT - 7 * scale) / 2) + randomInt(-2, 3);
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row] ?? 0;
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) === 0) continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            fill(baseX + col * scale + dx, baseY + row * scale + dy, color[0], color[1], color[2]);
          }
        }
      }
    }
  }

  for (let n = 0; n < 40; n++) {
    fill(randomInt(0, WIDTH), randomInt(0, HEIGHT), randomInt(160, 220), randomInt(160, 220), randomInt(160, 220));
  }
  for (let n = 0; n < 2; n++) {
    const x1 = randomInt(0, WIDTH);
    const y1 = randomInt(0, HEIGHT);
    const x2 = randomInt(0, WIDTH);
    const y2 = randomInt(0, HEIGHT);
    const color: [number, number, number] = [randomInt(120, 200), randomInt(120, 200), randomInt(120, 200)];
    const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1), 1);
    for (let s = 0; s <= steps; s++) {
      fill(
        Math.round(x1 + ((x2 - x1) * s) / steps),
        Math.round(y1 + ((y2 - y1) * s) / steps),
        color[0],
        color[1],
        color[2]
      );
    }
  }
  return encodePng(WIDTH, HEIGHT, pixels);
}
