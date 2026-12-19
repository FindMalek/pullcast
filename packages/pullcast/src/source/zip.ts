import { setImmediate as yieldToLoop } from "node:timers/promises"
import zlib from "node:zlib"
import { SourceError } from "./errors.ts"

const deflate = (data: Buffer, options: zlib.ZlibOptions): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    zlib.deflateRaw(data, options, (error, out) => (error ? reject(error) : resolve(out))),
  )

export interface ZipEntry {
  path: string
  data: Buffer
  mode: number
}

const UTF8_NAMES = 0x0800
const MADE_BY_UNIX = (3 << 8) | 20
// 1980-01-01 00:00, so the same tree always zips to the same bytes.
const DOS_DATE = (0 << 9) | (1 << 5) | 1
/** Deflating a few hundred bytes saves little and costs a zlib state each, so such files are stored. */
const STORE_BELOW = 512
const CRC_SLICE = 4 * 1024 * 1024

interface Packed {
  body: Buffer
  method: number
  crc: number
}

/** CRC in slices and deflate on the thread pool, so a big file never holds the event loop. */
async function pack(data: Buffer): Promise<Packed> {
  let crc = 0
  for (let at = 0; at < data.length; at += CRC_SLICE) {
    if (at > 0) await yieldToLoop()
    crc = zlib.crc32(data.subarray(at, at + CRC_SLICE), crc)
  }
  if (data.length < STORE_BELOW) return { body: data, method: 0, crc }
  const windowBits = Math.min(15, Math.max(9, Math.ceil(Math.log2(data.length))))
  // zlib hands back a slice of its output chunk, so a small chunk keeps each retained body close to its real size.
  const chunkSize = data.length > 1024 * 1024 ? 1024 * 1024 : Math.max(256, 2 ** Math.floor(Math.log2(data.length / 4)))
  const deflated = await deflate(data, { windowBits, chunkSize })
  return deflated.length < data.length ? { body: deflated, method: 8, crc } : { body: data, method: 0, crc }
}

/**
 * A plain zip (no zip64): deflate when it saves bytes, else stored; unix modes kept so scripts stay executable.
 * Entries sharing one `data` buffer (symlink copies) are compressed once.
 */
export async function writeZip(entries: Iterable<ZipEntry>, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  let count = 0
  const packed = new Map<Buffer, Packed>()
  const push = (buffer: Buffer) => {
    offset += buffer.length
    if (offset > maxBytes) throw new SourceError(`source zip is over ${maxBytes} bytes`)
    parts.push(buffer)
  }

  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8")
    if (name.length > 0xffff) throw new SourceError(`source zip entry name is over ${0xffff} bytes`)
    let known = packed.get(entry.data)
    if (!known) {
      known = await pack(entry.data)
      packed.set(entry.data, known)
    }
    await yieldToLoop()
    signal?.throwIfAborted()
    const { body, method, crc } = known
    const start = offset

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(UTF8_NAMES, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    push(local)
    push(name)
    push(body)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(MADE_BY_UNIX, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(UTF8_NAMES, 8)
    header.writeUInt16LE(method, 10)
    header.writeUInt16LE(0, 12)
    header.writeUInt16LE(DOS_DATE, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(body.length, 20)
    header.writeUInt32LE(entry.data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(((0o100000 | (entry.mode & 0o777)) << 16) >>> 0, 38)
    header.writeUInt32LE(start, 42)
    central.push(header, name)
    count++
  }

  const centralStart = offset
  for (const buffer of central) push(buffer)
  if (count > 0xffff) throw new SourceError(`source zip has over ${0xffff} files`)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(offset - centralStart, 12)
  end.writeUInt32LE(centralStart, 16)
  push(end)
  return Buffer.concat(parts, offset)
}
