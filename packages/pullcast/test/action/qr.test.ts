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
