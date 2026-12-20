import { crc32, deflateSync } from "node:zlib"
import { encode } from "uqr"

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** Pixels per module, and the 4-module quiet zone the QR spec asks for so phone cameras find the code. */
const SCALE = 8
const QUIET = 4

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length, 0)
  head.write(type, 4, "latin1")
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0)
  return Buffer.concat([head, body, crc])
}

/**
 * A black-on-white PNG of `text` as a QR code. `uqr` (no dependencies) builds the module matrix; the PNG is written
 * here as unfiltered 8-bit grayscale, since the results contract takes png, jpeg or webp but not svg.
 */
export function qrPng(text: string): Buffer {
  const { data, size } = encode(text, { ecc: "M", border: QUIET })
  const width = size * SCALE
  const stride = width + 1
  const raw = Buffer.alloc(stride * width, 0xff)
  for (let y = 0; y < width; y++) {
    raw[y * stride] = 0
    const row = data[Math.floor(y / SCALE)]!
    for (let x = 0; x < width; x++) if (row[Math.floor(x / SCALE)]) raw[y * stride + 1 + x] = 0
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(width, 4)
  header[8] = 8
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}
