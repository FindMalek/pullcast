import assert from "node:assert/strict"
import { test } from "node:test"
import { qrPng } from "../../src/action/qr.ts"
import { decodeQrPng } from "./qr-decode.ts"

test("the QR png decodes back to the url it encodes", () => {
  for (const url of [
    "https://web-shop-pr42.preview.example.com",
    `https://${"a".repeat(63)}.${"b".repeat(63)}.preview.example.com/?q=ünï`,
  ])
    assert.equal(decodeQrPng(qrPng(url)), url)
})

test("the QR code uses error correction level M", () => {
  // 41 modules at L, 45 at M, 49 at Q with the border, 8 px each.
  const png = qrPng("https://shop-frontend-pr1234.preview.example.com/some/longer/path?x=1")
  assert.equal(png.readUInt32BE(16), 45 * 8)
})
