import assert from "node:assert/strict"
import { crc32, inflateSync } from "node:zlib"
import jsQRModule from "jsqr"

// jsqr is CommonJS: Node hands its `module.exports` function over as the default, while its types describe an ES module.
const jsQR = jsQRModule as unknown as typeof jsQRModule.default

/** Reads the 8-bit grayscale, unfiltered PNG `qrPng` writes, refusing anything else, and decodes its QR code. */
export function decodeQrPng(png: Uint8Array): string | undefined {
  const bytes = Buffer.from(png)
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  let width = 0
  let height = 0
  const idat: Buffer[] = []
  for (let at = 8; at < bytes.length; ) {
    const length = bytes.readUInt32BE(at)
    const type = bytes.toString("latin1", at + 4, at + 8)
    const body = bytes.subarray(at + 8, at + 8 + length)
    assert.equal(bytes.readUInt32BE(at + 8 + length), crc32(bytes.subarray(at + 4, at + 8 + length)), `${type} crc`)
    if (type === "IHDR") {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      assert.deepEqual([...body.subarray(8)], [8, 0, 0, 0, 0], "8-bit grayscale, no interlace")
    }
    if (type === "IDAT") idat.push(body)
    at += 12 + length
  }
  const raw = inflateSync(Buffer.concat(idat))
  const rgba = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (width + 1)], 0, "filter type none")
    for (let x = 0; x < width; x++) {
      const v = raw[y * (width + 1) + 1 + x]!
      rgba.set([v, v, v, 255], (y * width + x) * 4)
    }
  }
  // A phone camera needs dark modules on light and a light quiet zone of 4 modules (32 px here) around the code.
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (Math.min(x, y, width - 1 - x, height - 1 - y) < 32)
        assert.equal(raw[y * (width + 1) + 1 + x], 255, `quiet zone pixel ${x},${y}`)
  return jsQR(rgba, width, height, { inversionAttempts: "dontInvert" })?.data
}
