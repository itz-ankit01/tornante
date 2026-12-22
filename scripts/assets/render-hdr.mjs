// Radiance .hdr (RGBE) reading and writing for the render lane's sky scripts. No dependencies.
//
//   readHdr(buffer, { rows })  → { width, height, data: Float32Array (RGBA, row 0 = top) }
//   writeHdr({ width, height, data }) → Buffer (run-length encoded)
//
// `rows` limits decoding to the first N scanlines (the sky half of an 8k file is 200 MB as floats).

/** @param {Buffer} buffer */
export function readHdr(buffer, options = {}) {
  let pos = 0;
  const readLine = () => {
    let end = pos;
    while (end < buffer.length && buffer[end] !== 0x0a) end++;
    const line = buffer.toString('latin1', pos, end);
    pos = end + 1;
    return line;
  };
  const magic = readLine();
  if (!magic.startsWith('#?')) throw new Error('not a Radiance HDR file');
  let format = '';
  for (;;) {
    const line = readLine();
    if (line === '') break;
    if (line.startsWith('FORMAT=')) format = line.slice(7).trim();
    if (pos >= buffer.length) throw new Error('HDR header has no end');
  }
  if (format !== '' && format !== '32-bit_rle_rgbe') throw new Error(`unsupported HDR format ${format}`);
  const size = /^-Y (\d+) \+X (\d+)$/.exec(readLine().trim());
  if (size === null) throw new Error('unsupported HDR orientation (expected -Y H +X W)');
  const height = Number(size[1]);
  const width = Number(size[2]);
  const rows = Math.min(height, options.rows ?? height);
  const data = new Float32Array(width * rows * 4);
  const scan = new Uint8Array(width * 4);

  for (let y = 0; y < rows; y++) {
    const rle = width >= 8 && width < 32768 && buffer[pos] === 2 && buffer[pos + 1] === 2 && (buffer[pos + 2] & 0x80) === 0;
    if (rle) {
      if (((buffer[pos + 2] << 8) | buffer[pos + 3]) !== width) throw new Error('HDR scanline width mismatch');
      pos += 4;
      for (let c = 0; c < 4; c++) {
        let x = 0;
        while (x < width) {
          let count = buffer[pos++];
          if (count > 128) {
            count -= 128;
            const value = buffer[pos++];
            for (let i = 0; i < count; i++) scan[(x++) * 4 + c] = value;
          } else {
            for (let i = 0; i < count; i++) scan[(x++) * 4 + c] = buffer[pos++];
          }
        }
      }
    } else {
      scan.set(buffer.subarray(pos, pos + width * 4));
      pos += width * 4;
    }
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const e = scan[x * 4 + 3];
      const o = row + x * 4;
      if (e === 0) {
        data[o] = data[o + 1] = data[o + 2] = 0;
      } else {
        const f = 2 ** (e - 136);
        data[o] = scan[x * 4] * f;
        data[o + 1] = scan[x * 4 + 1] * f;
        data[o + 2] = scan[x * 4 + 2] * f;
      }
      data[o + 3] = 1;
    }
  }
  return { width, height: rows, fullHeight: height, data };
}

function toRgbe(r, g, b, out, o) {
  const m = Math.max(r, g, b);
  if (!(m > 1e-32)) {
    out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
    return;
  }
  let e = Math.ceil(Math.log2(m));
  // mantissa in [0.5, 1): m / 2^e, stored × 256
  let scale = 256 / 2 ** e;
  if (m * scale >= 256) {
    e += 1;
    scale = 256 / 2 ** e;
  }
  out[o] = Math.min(255, Math.floor(r * scale));
  out[o + 1] = Math.min(255, Math.floor(g * scale));
  out[o + 2] = Math.min(255, Math.floor(b * scale));
  out[o + 3] = e + 128;
}

/** @param {{ width: number, height: number, data: Float32Array }} image RGBA floats, row 0 = top */
export function writeHdr(image) {
  const { width, height, data } = image;
  const header = Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`, 'latin1');
  const chunks = [header];
  const scan = new Uint8Array(width * 4);
  const useRle = width >= 8 && width < 32768;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      toRgbe(Math.max(0, data[o]), Math.max(0, data[o + 1]), Math.max(0, data[o + 2]), scan, x * 4);
    }
    if (!useRle) {
      chunks.push(Buffer.from(scan));
      continue;
    }
    const out = [2, 2, (width >> 8) & 0xff, width & 0xff];
    for (let c = 0; c < 4; c++) {
      let x = 0;
      while (x < width) {
        // find a run of at least 4 equal bytes
        let runStart = x;
        let runLength = 0;
        while (runStart < width) {
          runLength = 1;
          while (runStart + runLength < width && runLength < 127 && scan[(runStart + runLength) * 4 + c] === scan[runStart * 4 + c]) runLength++;
          if (runLength >= 4) break;
          runStart += runLength;
        }
        // literals up to the run
        while (x < runStart) {
          const n = Math.min(128, runStart - x);
          out.push(n);
          for (let i = 0; i < n; i++) out.push(scan[(x + i) * 4 + c]);
          x += n;
        }
        if (runStart < width && runLength >= 4) {
          out.push(128 + runLength, scan[runStart * 4 + c]);
          x = runStart + runLength;
        }
      }
    }
    chunks.push(Buffer.from(out));
  }
  return Buffer.concat(chunks);
}

/** Box-filtered copy at 1/factor of the size (factor must divide both dimensions). */
export function downsample(image, factor) {
  const width = Math.floor(image.width / factor);
  const height = Math.floor(image.height / factor);
  const out = new Float32Array(width * height * 4);
  const inv = 1 / (factor * factor);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < factor; dy++) {
        const row = ((y * factor + dy) * image.width + x * factor) * 4;
        for (let dx = 0; dx < factor; dx++) {
          r += image.data[row + dx * 4];
          g += image.data[row + dx * 4 + 1];
          b += image.data[row + dx * 4 + 2];
        }
      }
      const o = (y * width + x) * 4;
      out[o] = r * inv;
      out[o + 1] = g * inv;
      out[o + 2] = b * inv;
      out[o + 3] = 1;
    }
  }
  return { width, height, data: out };
}
