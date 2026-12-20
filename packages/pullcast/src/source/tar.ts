import { SourceError } from "./errors.ts"

export type TarEntryType = "file" | "dir" | "symlink" | "hardlink" | "other"

export interface TarEntry {
  /** The raw path from the archive, not yet checked. */
  path: string
  type: TarEntryType
  mode: number
  linkname: string
  /** File contents; empty for every other type. */
  data: Buffer
}

export interface TarLimits {
  /** Uncompressed bytes the whole stream may hold, headers included. */
  maxBytes: number
  maxEntries: number
}

const BLOCK = 512
const MAX_META_BYTES = 1024 * 1024

const EMPTY = Buffer.alloc(0)

/** Pulls exact byte counts out of a chunk stream into buffers of their own, enforcing the uncompressed byte cap. */
class Reader {
  private readonly iterator: AsyncIterator<Uint8Array>
  private chunk: Buffer = EMPTY
  private offset = 0
  private consumed = 0
  private readonly maxBytes: number

  constructor(source: AsyncIterable<Uint8Array>, maxBytes: number) {
    this.iterator = source[Symbol.asyncIterator]()
    this.maxBytes = maxBytes
  }

  private async fill(): Promise<boolean> {
    while (this.offset >= this.chunk.length) {
      const next = await this.iterator.next()
      if (next.done) return false
      this.chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength)
      this.offset = 0
    }
    return true
  }

  private claim(n: number): void {
    if (this.consumed + n > this.maxBytes) {
      throw new SourceError(`repo archive is over ${this.maxBytes} bytes uncompressed`)
    }
  }

  /** `n` bytes copied into one new buffer, or fewer only when the stream ended. */
  async read(n: number): Promise<Buffer> {
    this.claim(n)
    // allocUnsafe slices small sizes out of a shared 64 KiB pool, and a kept file body would pin its whole slab.
    // Reads of 512 B or less (headers, tiny bodies) stay pooled; anything larger gets memory of its own.
    const out = n >= 513 ? Buffer.allocUnsafeSlow(n) : Buffer.allocUnsafe(n)
    let filled = 0
    while (filled < n && (await this.fill())) {
      const take = Math.min(n - filled, this.chunk.length - this.offset)
      this.chunk.copy(out, filled, this.offset, this.offset + take)
      this.offset += take
      filled += take
    }
    this.consumed += filled
    return filled === n ? out : out.subarray(0, filled)
  }

  async skip(n: number): Promise<void> {
    this.claim(n)
    let left = n
    while (left > 0 && (await this.fill())) {
      const take = Math.min(left, this.chunk.length - this.offset)
      this.offset += take
      left -= take
    }
    this.consumed += n - left
    if (left > 0) throw new SourceError("repo archive is truncated inside an entry")
  }
}

const isZero = (block: Buffer): boolean => block.every((byte) => byte === 0)

function text(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length)
  const end = field.indexOf(0)
  return field.subarray(0, end < 0 ? length : end).toString("utf8")
}

function octal(block: Buffer, start: number, length: number): number {
  const field = block.subarray(start, start + length)
  if (field[0]! & 0x80) {
    // base-256: any size this large is over the cap anyway
    let value = 0
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i]!
    return field[0] === 0x80 ? value : Number.POSITIVE_INFINITY
  }
  const digits = text(block, start, length).trim()
  if (digits === "") return 0
  if (!/^[0-7]+$/.test(digits)) throw new SourceError("repo archive has a corrupt header")
  return Number.parseInt(digits, 8)
}

function checksumOk(block: Buffer): boolean {
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!
  return sum === octal(block, 148, 8)
}

function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>()
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space < 0) break
    const length = Number(data.subarray(offset, space).toString("ascii"))
    if (!Number.isSafeInteger(length) || length <= space - offset || offset + length > data.length) {
      throw new SourceError("repo archive has a corrupt pax header")
    }
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8")
    const eq = record.indexOf("=")
    if (eq > 0) records.set(record.slice(0, eq), record.slice(eq + 1))
    offset += length
  }
  return records
}

const TYPES: Record<string, TarEntryType> = {
  "0": "file",
  "": "file",
  "7": "file",
  "1": "hardlink",
  "2": "symlink",
  "5": "dir",
}

/** Reads ustar, pax and GNU long-name archives as a stream; every byte counts towards the caps. */
export async function* readTar(source: AsyncIterable<Uint8Array>, limits: TarLimits): AsyncGenerator<TarEntry> {
  const reader = new Reader(source, limits.maxBytes)
  let entries = 0
  let pax = new Map<string, string>()
  let longName: string | undefined
  let longLink: string | undefined

  for (;;) {
    const block = await reader.read(BLOCK)
    if (block.length < BLOCK) throw new SourceError("repo archive is truncated")
    if (isZero(block)) {
      const next = await reader.read(BLOCK)
      if (next.length < BLOCK) throw new SourceError("repo archive is truncated")
      if (isZero(next)) return
      throw new SourceError("repo archive has a stray zero block")
    }
    if (!checksumOk(block)) throw new SourceError("repo archive has a corrupt header")

    const flag = text(block, 156, 1)
    if (flag === "x" || flag === "g" || flag === "L" || flag === "K") {
      const size = octal(block, 124, 12)
      if (size > MAX_META_BYTES) throw new SourceError("repo archive has an oversized header")
      const padded = Math.ceil(size / BLOCK) * BLOCK
      const data = await reader.read(padded)
      if (data.length < padded) throw new SourceError("repo archive is truncated")
      const body = data.subarray(0, size)
      if (flag === "x") pax = paxRecords(body)
      else if (flag === "L") longName = text(body, 0, body.length)
      else if (flag === "K") longLink = text(body, 0, body.length)
      continue
    }

    const type = TYPES[flag] ?? "other"
    if (type !== "dir" && ++entries > limits.maxEntries) {
      throw new SourceError(`repo archive has over ${limits.maxEntries} entries`)
    }
    const prefix = text(block, 345, 155)
    const name = text(block, 0, 100)
    const path = pax.get("path") ?? longName ?? (prefix ? `${prefix}/${name}` : name)
    const linkname = pax.get("linkpath") ?? longLink ?? text(block, 157, 100)
    const paxSize = type === "file" ? pax.get("size") : undefined
    if (paxSize !== undefined && !/^\d{1,16}$/.test(paxSize))
      throw new SourceError("repo archive has a corrupt pax header")
    const fileSize = paxSize === undefined ? octal(block, 124, 12) : Number(paxSize)
    if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > limits.maxBytes) {
      throw new SourceError(`repo archive declares an entry of ${fileSize} bytes, over the ${limits.maxBytes} byte cap`)
    }
    const fileSpan = Math.ceil(fileSize / BLOCK) * BLOCK
    pax = new Map()
    longName = undefined
    longLink = undefined

    if (type === "file") {
      const data = await reader.read(fileSize)
      if (data.length < fileSize) throw new SourceError("repo archive is truncated inside an entry")
      await reader.skip(fileSpan - fileSize)
      yield { path, type, mode: octal(block, 100, 8), linkname, data }
    } else {
      await reader.skip(fileSpan)
      yield { path, type, mode: octal(block, 100, 8), linkname, data: Buffer.alloc(0) }
    }
  }
}
