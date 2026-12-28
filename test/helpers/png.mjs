import { crc32, deflateSync } from 'node:zlib';

/** A PNG whose colour changes from top to bottom, with a round light in it. */
export function makePng(width, height, from, to) {
  const [a, b] = [from, to].map((color) => [1, 3, 5].map((start) => parseInt(color.slice(start, start + 2), 16)));
  const rows = Array.from({ length: height }, (_, y) => {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) {
      const light = Math.hypot(x - width * .68, y - height * .34) < Math.min(width, height) * .24 ? 70 : 0;
      for (let i = 0; i < 3; i++) row[1 + x * 3 + i] = Math.min(255, a[i] + (b[i] - a[i]) * y / height + light);
    }
    return row;
  });
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const result = Buffer.alloc(body.length + 8);
    result.writeUInt32BE(data.length);
    body.copy(result, 4);
    result.writeUInt32BE(crc32(body), body.length + 4);
    return result;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
