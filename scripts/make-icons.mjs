// Generate solid PNG icons without any image tooling: minimal PNG encoder
// (RGBA, filter 0) + anti-aliased disc renderer.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

function png(size, pixel) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y, size);
      raw.writeUInt8(r, row + 1 + x * 4);
      raw.writeUInt8(g, row + 2 + x * 4);
      raw.writeUInt8(b, row + 3 + x * 4);
      raw.writeUInt8(a, row + 4 + x * 4);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Coral disc with a darker ring — anti-aliased by 4x supersampling the edge.
const CORAL = [217, 119, 87];
const DARK = [30, 30, 30];
function disc(x, y, size) {
  const c = (size - 1) / 2;
  const rOuter = size * 0.46;
  const rInner = size * 0.34;
  let cover = 0, inner = 0;
  for (const dx of [0.25, 0.75]) {
    for (const dy of [0.25, 0.75]) {
      const d = Math.hypot(x + dx - 0.5 - c, y + dy - 0.5 - c);
      if (d <= rOuter) cover++;
      if (d <= rInner) inner++;
    }
  }
  if (!cover) return [0, 0, 0, 0];
  const col = inner ? CORAL : DARK;
  return [...col, Math.round((cover / 4) * 255)];
}

const OUT = {
  "com.tt.claude-sessions.sdPlugin/imgs/plugin/icon.png": 256,
  "com.tt.claude-sessions.sdPlugin/imgs/plugin/icon@2x.png": 512,
  "com.tt.claude-sessions.sdPlugin/imgs/actions/counter/icon.png": 20,
  "com.tt.claude-sessions.sdPlugin/imgs/actions/counter/icon@2x.png": 40,
  "com.tt.claude-sessions.sdPlugin/imgs/actions/counter/key.png": 72,
  "com.tt.claude-sessions.sdPlugin/imgs/actions/counter/key@2x.png": 144,
};
for (const [path, size] of Object.entries(OUT)) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, png(size, disc));
  console.log(`${path} (${size}x${size})`);
}
