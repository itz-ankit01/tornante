/**
 * Minimal PNG reader for the look harness (Node only): 8-bit RGB or RGBA, not interlaced, which
 * is what Chrome writes for a screenshot. capture.mjs uses it to spot black, white or flat
 * captures without an image library. Erasable TypeScript only (Node runs it by type stripping).
 */
import { inflateSync } from 'node:zlib';

export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  /** RGBA, 8 bits per channel, row by row from the top */
  readonly data: Uint8Array;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u32(bytes: Uint8Array, at: number): number {
  return (((bytes[at] ?? 0) << 24) | ((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)) >>> 0;
}

/** Width and height from the IHDR chunk, without decoding the pixels. */
export function pngSize(file: Uint8Array): { width: number; height: number } {
  for (let i = 0; i < SIGNATURE.length; i++) if (file[i] !== SIGNATURE[i]) throw new Error('not a PNG file');
  if (String.fromCharCode(file[12] ?? 0, file[13] ?? 0, file[14] ?? 0, file[15] ?? 0) !== 'IHDR') throw new Error('PNG: missing IHDR');
  return { width: u32(file, 16), height: u32(file, 20) };
}

export function decodePng(file: Uint8Array): DecodedPng {
  const { width, height } = pngSize(file);
  const bitDepth = file[24] ?? 0;
  const colorType = file[25] ?? 0;
  const interlace = file[28] ?? 0;
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error(`PNG: unsupported format (bit depth ${bitDepth}, colour type ${colorType}, interlace ${interlace})`);
  }
  const channels = colorType === 6 ? 4 : 3;

  const parts: Uint8Array[] = [];
  let total = 0;
  for (let at = 8; at + 8 <= file.length; ) {
    const length = u32(file, at);
    const type = String.fromCharCode(file[at + 4] ?? 0, file[at + 5] ?? 0, file[at + 6] ?? 0, file[at + 7] ?? 0);
    if (type === 'IDAT') {
      const part = file.subarray(at + 8, at + 8 + length);
      parts.push(part);
      total += part.length;
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  const packed = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    packed.set(part, offset);
    offset += part.length;
  }
  const raw: Uint8Array = inflateSync(packed);
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) throw new Error('PNG: pixel data is truncated');

  // undo the per-row filters in place (PNG specification, section 9)
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[src + x] ?? 0;
      const a = x >= channels ? (pixels[dst + x - channels] ?? 0) : 0;
      const b = y > 0 ? (pixels[up + x] ?? 0) : 0;
      const c = x >= channels && y > 0 ? (pixels[up + x - channels] ?? 0) : 0;
      let predicted = 0;
      if (filter === 1) predicted = a;
      else if (filter === 2) predicted = b;
      else if (filter === 3) predicted = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`PNG: unknown row filter ${filter}`);
      pixels[dst + x] = (value + predicted) & 0xff;
    }
  }
  if (channels === 4) return { width, height, data: pixels };

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < pixels.length; i += 3, j += 4) {
    rgba[j] = pixels[i] ?? 0;
    rgba[j + 1] = pixels[i + 1] ?? 0;
    rgba[j + 2] = pixels[i + 2] ?? 0;
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

/** Every `step`-th pixel of every `step`-th row (cheap input for image statistics). */
export function subsample(image: DecodedPng, step: number): DecodedPng {
  const s = Math.max(1, Math.floor(step));
  const width = Math.ceil(image.width / s);
  const height = Math.ceil(image.height / s);
  const data = new Uint8Array(width * height * 4);
  let j = 0;
  for (let y = 0; y < image.height; y += s) {
    for (let x = 0; x < image.width; x += s) {
      const i = (y * image.width + x) * 4;
      data[j++] = image.data[i] ?? 0;
      data[j++] = image.data[i + 1] ?? 0;
      data[j++] = image.data[i + 2] ?? 0;
      data[j++] = image.data[i + 3] ?? 0;
    }
  }
  return { width, height, data };
}
