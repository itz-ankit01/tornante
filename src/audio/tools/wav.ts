/**
 * 16-bit PCM WAV encoding and decoding for the offline previews. Development tooling.
 */
import { Prng } from '../prng';

/**
 * Interleave float channels into a RIFF/WAVE file with 16-bit samples. TPDF dither keeps quiet
 * tails (forest ambience, reverb) free of quantisation distortion. Samples are clamped, never
 * wrapped; `clampedSamples` in the result says how many needed it.
 */
export function encodeWav16(channels: readonly Float32Array[], sampleRate: number, dither = true): { bytes: Uint8Array; clampedSamples: number } {
  const channelCount = channels.length;
  const frames = channelCount ? Math.min(...channels.map((c) => c.length)) : 0;
  const dataBytes = frames * channelCount * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channelCount * 2, true);
  view.setUint16(32, channelCount * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  const prng = new Prng(0x0d17e2);
  let clampedSamples = 0;
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channelCount; c++) {
      let v = channels[c]![i]! * 32767;
      if (dither) v += prng.next() - prng.next();
      v = Math.round(v);
      if (v > 32767) {
        v = 32767;
        clampedSamples++;
      } else if (v < -32768) {
        v = -32768;
        clampedSamples++;
      }
      view.setInt16(offset, v, true);
      offset += 2;
    }
  }
  return { bytes: new Uint8Array(buffer), clampedSamples };
}

/** Parse a 16-bit PCM WAV produced by `encodeWav16` (or any plain PCM16 file). */
export function decodeWav16(bytes: Uint8Array): { sampleRate: number; channels: Float32Array[] } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number): string => String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let offset = 12;
  let sampleRate = 0;
  let channelCount = 0;
  let bits = 0;
  while (offset + 8 <= view.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (view.getUint16(body, true) !== 1) throw new Error('only PCM WAV is supported');
      channelCount = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      if (bits !== 16 || channelCount < 1) throw new Error('only 16-bit WAV is supported');
      const frames = Math.floor(Math.min(size, view.byteLength - body) / (2 * channelCount));
      const channels: Float32Array[] = [];
      for (let c = 0; c < channelCount; c++) channels.push(new Float32Array(frames));
      let p = body;
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < channelCount; c++) {
          channels[c]![i] = view.getInt16(p, true) / 32768;
          p += 2;
        }
      }
      return { sampleRate, channels };
    }
    offset = body + size + (size & 1);
  }
  throw new Error('WAV has no data chunk');
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
