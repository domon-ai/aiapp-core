import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

import { parseTauriBrandProfile } from './tauri-brand-contract.mjs';

export const DOMON_ICON_FILENAMES = Object.freeze([
  '32x32.png',
  '128x128.png',
  '128x128@2x.png',
  'icon.png',
  'icon.ico',
  'icon.icns',
  'icon.svg',
]);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function parseHexRgb(hex) {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - r;
}

function sdHalfPill(nx, ny, leftX, arcX, radius) {
  const halfW = (arcX - leftX) * 0.5;
  const midX = (arcX + leftX) * 0.5;
  const rect = sdRoundedBox(nx - midX, ny, halfW, radius, 0);
  const circle = Math.hypot(nx - arcX, ny) - radius;
  return Math.max(Math.min(rect, circle), leftX - nx);
}

function sdDomonD(nx, ny) {
  const outer = sdHalfPill(nx, ny, -0.34, -0.04, 0.44);
  const inner = sdHalfPill(nx, ny, -0.13, -0.04, 0.23);
  return Math.max(outer, -inner);
}

function blendOver(dst, srcRgb, srcAlpha) {
  const a = clamp01(srcAlpha);
  if (a <= 0) return dst;
  const outA = a + dst[3] * (1 - a);
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (srcRgb[0] * a + dst[0] * dst[3] * (1 - a)) / outA,
    (srcRgb[1] * a + dst[1] * dst[3] * (1 - a)) / outA,
    (srcRgb[2] * a + dst[2] * dst[3] * (1 - a)) / outA,
    outA,
  ];
}

function renderBrandRgbaPng(size, theme) {
  const navy = parseHexRgb(theme.primary);
  const deepNavy = [
    Math.max(0, navy[0] - 6),
    Math.max(0, navy[1] - 8),
    Math.max(0, navy[2] - 10),
  ];
  const gooseLight = parseHexRgb(theme.backgroundLight);
  const gooseAccent = parseHexRgb(theme.accent);
  const linkAccent = parseHexRgb(theme.link);

  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);
  const aa = 2.2 / size;

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    const ny = ((y + 0.5) / size) * 2 - 1;

    for (let x = 0; x < size; x += 1) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const badgeSd = sdRoundedBox(nx, ny, 0.88, 0.88, 0.26);
      const badgeAlpha = 1 - smoothstep(-aa, aa, badgeSd);

      let px = [0, 0, 0, 0];
      if (badgeAlpha > 0) {
        const gradT = clamp01((ny + 1) * 0.5);
        const bgRgb = [
          navy[0] * (1 - gradT) + deepNavy[0] * gradT,
          navy[1] * (1 - gradT) + deepNavy[1] * gradT,
          navy[2] * (1 - gradT) + deepNavy[2] * gradT,
        ];
        px = blendOver(px, bgRgb, badgeAlpha);

        const borderSd = Math.abs(sdRoundedBox(nx, ny, 0.80, 0.80, 0.21)) - 0.018;
        const borderAlpha = (1 - smoothstep(-aa, aa, borderSd)) * 0.55 * badgeAlpha;
        px = blendOver(px, gooseAccent, borderAlpha);

        const glyphSd = sdDomonD(nx, ny);
        const glyphAlpha = (1 - smoothstep(-aa, aa, glyphSd)) * badgeAlpha;
        px = blendOver(px, gooseLight, glyphAlpha);

        const dotSd = Math.hypot(nx - 0.45, ny + 0.45) - 0.085;
        const dotAlpha = (1 - smoothstep(-aa, aa, dotSd)) * badgeAlpha;
        px = blendOver(px, linkAccent, dotAlpha);
      }

      const idx = rowOffset + 1 + x * 4;
      raw[idx] = Math.round(px[0]);
      raw[idx + 1] = Math.round(px[1]);
      raw[idx + 2] = Math.round(px[2]);
      raw[idx + 3] = Math.round(px[3] * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirBuffers = [];
  let offset = 6 + entries.length * 16;
  for (const entry of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = entry.size >= 256 ? 0 : entry.size;
    dir[1] = entry.size >= 256 ? 0 : entry.size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(entry.png.length, 8);
    dir.writeUInt32LE(offset, 12);
    offset += entry.png.length;
    dirBuffers.push(dir);
  }

  return Buffer.concat([header, ...dirBuffers, ...entries.map((entry) => entry.png)]);
}

function encodeIcns(entries) {
  const chunks = entries.map((entry) => {
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.write(entry.ostype, 0, 4, 'ascii');
    chunkHeader.writeUInt32BE(8 + entry.png.length, 4);
    return Buffer.concat([chunkHeader, entry.png]);
  });
  const totalLen = 8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 4, 'ascii');
  fileHeader.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHeader, ...chunks]);
}

export function renderBrandSvg(profile) {
  const parsed = parseTauriBrandProfile(profile, 'renderBrandSvg.profile');
  const { primary, backgroundLight, accent, link } = parsed.theme;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="${parsed.displayName}">`,
    `  <rect x="30" y="30" width="452" height="452" rx="96" fill="${primary}" />`,
    `  <rect x="52" y="52" width="408" height="408" rx="76" fill="none" stroke="${accent}" stroke-opacity="0.55" stroke-width="10" />`,
    `  <path d="M168 144h74c68 0 118 46 118 112s-50 112-118 112h-74V144zm56 54v116h18c38 0 62-23 62-58s-24-58-62-58h-18z" fill="${backgroundLight}" />`,
    `  <circle cx="372" cy="140" r="22" fill="${link}" />`,
    `</svg>`,
    '',
  ].join('\n');
}

export function buildBrandIconBuffers(profile) {
  const parsed = parseTauriBrandProfile(profile, 'buildBrandIconBuffers.profile');
  const png32 = renderBrandRgbaPng(32, parsed.theme);
  const png128 = renderBrandRgbaPng(128, parsed.theme);
  const png256 = renderBrandRgbaPng(256, parsed.theme);
  const png512 = renderBrandRgbaPng(512, parsed.theme);
  const ico = encodeIco([
    { size: 32, png: png32 },
    { size: 128, png: png128 },
    { size: 256, png: png256 },
  ]);
  const icns = encodeIcns([
    { ostype: 'icp5', png: png32 },
    { ostype: 'ic07', png: png128 },
    { ostype: 'ic08', png: png256 },
    { ostype: 'ic09', png: png512 },
  ]);
  const svg = Buffer.from(renderBrandSvg(parsed), 'utf8');

  return {
    '32x32.png': png32,
    '128x128.png': png128,
    '128x128@2x.png': png256,
    'icon.png': png512,
    'icon.ico': ico,
    'icon.icns': icns,
    'icon.svg': svg,
  };
}

export function generateBrandIconSet(profile, outDir) {
  const buffers = buildBrandIconBuffers(profile);
  mkdirSync(outDir, { recursive: true });
  const files = [];
  for (const [name, buf] of Object.entries(buffers)) {
    writeFileSync(path.join(outDir, name), buf);
    files.push(name);
  }
  return { outDir, files };
}

export function verifyBrandIconSet(profile, iconsDir) {
  const expected = buildBrandIconBuffers(profile);
  const mismatches = [];
  for (const [name, expectedBuf] of Object.entries(expected)) {
    const filePath = path.join(iconsDir, name);
    if (!existsSync(filePath)) {
      mismatches.push({ file: name, reason: 'missing' });
      continue;
    }
    const actualBuf = readFileSync(filePath);
    if (!actualBuf.equals(expectedBuf)) {
      mismatches.push({ file: name, reason: 'content-mismatch' });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}
