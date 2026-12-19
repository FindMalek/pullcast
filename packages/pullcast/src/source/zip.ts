import { crc32, deflateRawSync } from "node:zlib"
import { SourceError } from "./errors.ts"

export interface ZipEntry {
  path: string
  data: Buffer
  mode: number
}

const UTF8_NAMES = 0x0800
const MADE_BY_UNIX = (3 << 8) | 20
// 1980-01-01 00:00, so the same tree always zips to the same bytes.
const DOS_DATE = (0 << 9) | (1 << 5) | 1

/** A plain zip (no zip64): deflate when it saves bytes, else stored; unix modes kept so scripts stay executable. */
export function writeZip(entries: Iterable<ZipEntry>, maxBytes: number): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  let count = 0
  const push = (buffer: Buffer) => {
    offset += buffer.length
    if (offset > maxBytes) throw new SourceError(`source zip is over ${maxBytes} bytes`)
    parts.push(buffer)
  }

  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8")
    const crc = crc32(entry.data)
    const deflated = deflateRawSync(entry.data)
    const stored = deflated.length >= entry.data.length
    const body = stored ? entry.data : deflated
    const method = stored ? 0 : 8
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
