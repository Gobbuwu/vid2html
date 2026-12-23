import { promisify } from 'node:util';
import { crc32, deflate, inflateSync } from 'node:zlib';

const compress = promisify(deflate);

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Lossless RGB24 to PNG. Every row uses the filter (none, left or up) that leaves the smallest bytes. */
export async function encodePng(rgb: Buffer, width: number, height: number): Promise<Buffer> {
  const stride = width * 3;
  if (rgb.length !== stride * height) throw new Error(`expected ${stride * height} bytes of RGB, got ${rgb.length}`);
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const sums = [0, 0, 0];
    for (let i = 0; i < stride; i++) {
      const v = rgb[row + i]!;
      const left = (v - (i >= 3 ? rgb[row + i - 3]! : 0)) & 255;
      const up = (v - (y > 0 ? rgb[row + i - stride]! : 0)) & 255;
      sums[0]! += v < 128 ? v : 256 - v;
      sums[1]! += left < 128 ? left : 256 - left;
      sums[2]! += up < 128 ? up : 256 - up;
    }
    const filter = sums.indexOf(Math.min(...sums));
    const out = y * (stride + 1);
    raw[out] = filter;
    if (filter === 0) rgb.copy(raw, out + 1, row, row + stride);
    else {
      const back = filter === 1 ? 3 : stride;
      const start = filter === 1 ? 3 : y > 0 ? 0 : stride; // bytes before this have no neighbor
      for (let i = 0; i < stride; i++) raw[out + 1 + i] = rgb[row + i]! - (i >= start ? rgb[row + i - back]! : 0);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', await compress(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/** Reads the files of encodePng(): 8-bit RGB, not interlaced, with the filters none, left and up. */
export function decodePng(file: Buffer): { rgb: Buffer; width: number; height: number } {
  if (file.length < 33 || file.toString('latin1', 1, 4) !== 'PNG' || file.readUInt32BE(24) !== 0x08020000) throw new Error('not a PNG file of Stage 1');
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const data: Buffer[] = [];
  for (let at = 8; at + 12 <= file.length;) {
    const length = file.readUInt32BE(at);
    if (file.toString('latin1', at + 4, at + 8) === 'IDAT') data.push(file.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const stride = width * 3;
  const raw = inflateSync(Buffer.concat(data), { maxOutputLength: (stride + 1) * height });
  if (raw.length !== (stride + 1) * height) throw new Error('the PNG file is cut off');
  const rgb = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1);
    const row = y * stride;
    const filter = raw[from]!;
    if (filter > 2) throw new Error(`PNG filter ${filter} is not one of encodePng()`);
    raw.copy(rgb, row, from + 1, from + 1 + stride);
    if (filter === 1) for (let i = 3; i < stride; i++) rgb[row + i] = rgb[row + i]! + rgb[row + i - 3]!;
    else if (filter === 2 && y > 0) for (let i = 0; i < stride; i++) rgb[row + i] = rgb[row + i]! + rgb[row + i - stride]!;
  }
  return { rgb, width, height };
}
