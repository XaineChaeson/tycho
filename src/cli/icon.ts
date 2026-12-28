import { crc32, deflateSync } from 'node:zlib'

// Raster copy of favicon.svg for desktop launchers that require PNG icons.
function chunk(kind: string, data: Buffer) {
  const bytes = Buffer.alloc(12 + data.length)
  bytes.writeUInt32BE(data.length)
  bytes.write(kind, 4)
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}
export function icon(size: number) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6
  const stride = size * 4 + 1, rgba = Buffer.alloc(stride * size)
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
    const x = (col + 0.5) * 100 / size, y = (row + 0.5) * 100 / size
    if (Math.hypot(Math.max(0, Math.abs(x - 50) - 29), Math.max(0, Math.abs(y - 50) - 29)) > 21) continue
    const stem = Math.hypot(x - 50, Math.max(0, 33 - y, y - 74)) <= 4.5
    const bar = Math.hypot(Math.max(0, 24 - x, x - 76), y - 33) <= 4.5
    const dot = Math.hypot(x - 74, y - 60) <= 7
    rgba.writeUInt32BE(stem || bar ? 0xffffffff : dot ? 0xbdcafdff : 0x2c4eceff, row * stride + col * 4 + 1)
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rgba)), chunk('IEND', Buffer.alloc(0))])
}
