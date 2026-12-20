import { crc32, gzipSync, inflateRawSync } from "node:zlib"

export interface TarSpec {
  path: string
  type?: string
  data?: string | Buffer
  mode?: number
  linkname?: string
  /** Overrides the size field, for lying headers. */
  size?: string
  /** The ustar prefix field, which `git archive` fills for paths over 100 bytes. */
  prefix?: string
}

function header(spec: TarSpec, size: number): Buffer {
  const block = Buffer.alloc(512)
  block.write(spec.path, 0, 100, "utf8")
  block.write(`${(spec.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100, "ascii")
  block.write("0000000\0", 108, "ascii")
  block.write("0000000\0", 116, "ascii")
  block.write(spec.size ?? `${size.toString(8).padStart(11, "0")}\0`, 124, "ascii")
  block.write("00000000000\0", 136, "ascii")
  block.write("        ", 148, "ascii")
  block.write(spec.type ?? "0", 156, "ascii")
  block.write(spec.linkname ?? "", 157, 100, "utf8")
  block.write("ustar\0", 257, "ascii")
  block.write("00", 263, "ascii")
  block.write(spec.prefix ?? "", 345, 155, "utf8")
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii")
  return block
}

const pad = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])

/** A tar as GitHub serves it: pax global header with the commit, then `<top>/...` entries. */
export function tar(entries: TarSpec[], options: { end?: boolean } = {}): Buffer {
  const comment = Buffer.from("52 comment=0123456789012345678901234567890123456789\n")
  const parts = [header({ path: "pax_global_header", type: "g" }, comment.length), pad(comment)]
  for (const spec of entries) {
    const data = typeof spec.data === "string" ? Buffer.from(spec.data) : (spec.data ?? Buffer.alloc(0))
    parts.push(header(spec, data.length), pad(data))
  }
  if (options.end !== false) parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

export const tgz = (entries: TarSpec[]) => gzipSync(tar(entries))

/** One pax extended-header record, its length prefix counting itself. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  let length = Buffer.byteLength(body) + 1
  while (Buffer.byteLength(`${length}${body}`) !== length) length++
  return `${length}${body}`
}

export async function* chunks(buffer: Buffer, size = 7919): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < buffer.length; i += size) yield buffer.subarray(i, i + size)
}

export interface UnzippedEntry {
  data: Buffer
  mode: number
  method: number
}

/** Reads the central directory back, checking each local header points at matching data with a matching CRC. */
export function unzip(zip: Uint8Array): Map<string, UnzippedEntry> {
  const buf = Buffer.from(zip)
  const end = buf.length - 22
  if (buf.readUInt32LE(end) !== 0x06054b50) throw new Error("no end of central directory")
  const count = buf.readUInt16LE(end + 10)
  let at = buf.readUInt32LE(end + 16)
  const out = new Map<string, UnzippedEntry>()
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("bad central header")
    const method = buf.readUInt16LE(at + 10)
    const compressed = buf.readUInt32LE(at + 20)
    const nameLength = buf.readUInt16LE(at + 28)
    const mode = buf.readUInt32LE(at + 38) >>> 16
    const local = buf.readUInt32LE(at + 42)
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString("utf8")
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const raw = buf.subarray(dataAt, dataAt + compressed)
    if (out.has(name)) throw new Error(`duplicate zip entry ${name}`)
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw)
    if (crc32(data) !== buf.readUInt32LE(at + 16)) throw new Error(`crc mismatch for ${name}`)
    out.set(name, { data, mode: mode & 0o777, method })
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32)
  }
  return out
}
