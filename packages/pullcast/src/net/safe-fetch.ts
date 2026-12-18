import { lookup as dnsLookup } from "node:dns/promises"
import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions } from "node:http"
import { request as httpsRequest } from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"

export type ResolvedAddress = { address: string; family: number }
export type Resolver = (host: string) => Promise<ResolvedAddress[]>
export type SafeFetchMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"

export type SafeFetchOptions = {
  url: string
  allowedHost: string
  method?: SafeFetchMethod
  headers?: Record<string, string>
  body?: string | Uint8Array
  allowedCidrs?: string[]
  resolve?: Resolver
  connectTimeoutMs?: number
  timeoutMs?: number
  maxBodyBytes?: number
}

export type SafeFetchResponse = {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  address: string
}

export type SafeFetchErrorCode =
  "bad_request" | "host_mismatch" | "forbidden_address" | "dns_failed" | "timeout" | "body_too_large" | "network"

export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode
  readonly status: number | undefined
  constructor(code: SafeFetchErrorCode, message: string, status?: number) {
    super(message)
    this.name = "SafeFetchError"
    this.code = code
    this.status = status
  }
}

const METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const HEADER_VALUE_FORBIDDEN = /[\r\n\0]/
const RESERVED_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "upgrade"])

const FORBIDDEN_RANGES: Array<[string, number, "ipv4" | "ipv6"]> = [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"],
  ["::", 96, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["fec0::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
]
const METADATA = new Set(["169.254.169.254", "fd00:ec2::254"])

const forbidden = new BlockList()
for (const [network, prefix, type] of FORBIDDEN_RANGES) forbidden.addSubnet(network, prefix, type)

type Candidate = { address: string; type: "ipv4" | "ipv6" }

function ipv6Groups(canonical: string): number[] {
  const [head = "", tail] = canonical.split("::")
  const left = head ? head.split(":") : []
  const right = tail ? tail.split(":") : []
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill("0")
  return [...left, ...fill, ...right].map((group) => Number.parseInt(group, 16))
}

function ipv4From(hi: number, lo: number): Candidate {
  return { address: `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, type: "ipv4" }
}

function candidatesFor(address: string): Candidate[] | "refuse" {
  const family = isIP(address)
  if (family === 4) return [{ address, type: "ipv4" }]
  if (family !== 6) throw new SafeFetchError("dns_failed", `resolver returned a non-ip address: ${address}`)
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1)
  const g = ipv6Groups(canonical) as [number, number, number, number, number, number, number, number]
  const self: Candidate = { address: canonical, type: "ipv6" }
  const leadingZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
  if (leadingZero && g[5] === 0xffff) return [ipv4From(g[6], g[7])]
  if (g[0] === 0x2001 && g[1] === 0) return "refuse"
  if (g[0] === 0x2002) return [self, ipv4From(g[1], g[2])]
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return [self, ipv4From(g[6], g[7])]
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) {
    return [self, ipv4From(g[6], g[7]), ipv4From(g[3], ((g[4] & 255) << 8) | (g[5] >> 8))]
  }
  return [self]
}

function buildAllowList(cidrs: string[]): BlockList {
  const list = new BlockList()
  for (const cidr of cidrs) {
    const [network, prefixText, extra] = cidr.split("/")
    const prefix = Number(prefixText)
    const type = network ? isIP(network) : 0
    const max = type === 4 ? 32 : 128
    if (!network || type === 0 || extra !== undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw new SafeFetchError("bad_request", `invalid allowed cidr: ${cidr}`)
    }
    list.addSubnet(network, prefix, type === 4 ? "ipv4" : "ipv6")
  }
  return list
}

export function isForbiddenAddress(address: string, allowedCidrs: string[] = []): boolean {
  const candidates = candidatesFor(address)
  if (candidates === "refuse") return true
  const allowed = buildAllowList(allowedCidrs)
  return candidates.some(
    (c) => METADATA.has(c.address) || (forbidden.check(c.address, c.type) && !allowed.check(c.address, c.type)),
  )
}

const defaultResolver: Resolver = (host) => dnsLookup(host, { all: true })

function validateHeaders(headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name)) throw new SafeFetchError("bad_request", `invalid header name: ${JSON.stringify(name)}`)
    if (RESERVED_HEADERS.has(name.toLowerCase())) throw new SafeFetchError("bad_request", `header not allowed: ${name}`)
    if (typeof value !== "string" || HEADER_VALUE_FORBIDDEN.test(value)) {
      throw new SafeFetchError("bad_request", `invalid value for header ${name}`)
    }
  }
}

export async function safeFetch(options: SafeFetchOptions): Promise<SafeFetchResponse> {
  const method = options.method ?? "GET"
  if (!METHODS.has(method)) throw new SafeFetchError("bad_request", `method not allowed: ${method}`)
  let url: URL
  try {
    url = new URL(options.url)
  } catch {
    throw new SafeFetchError("bad_request", "invalid url")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SafeFetchError("bad_request", `protocol not allowed: ${url.protocol}`)
  }
  if (url.username || url.password) throw new SafeFetchError("bad_request", "credentials in url are not allowed")
  const host = url.hostname.toLowerCase()
  const bareHost = host.startsWith("[") ? host.slice(1, -1) : host
  if (!options.allowedHost || host !== options.allowedHost.toLowerCase()) {
    throw new SafeFetchError("host_mismatch", `host ${host} is not the allowed host`)
  }
  const headers = options.headers ?? {}
  validateHeaders(headers)
  const allowedCidrs = options.allowedCidrs ?? []
  buildAllowList(allowedCidrs)

  let addresses: ResolvedAddress[]
  try {
    addresses = await (options.resolve ?? defaultResolver)(bareHost)
  } catch (error) {
    throw new SafeFetchError("dns_failed", `could not resolve ${bareHost}: ${(error as Error).message}`)
  }
  if (addresses.length === 0) throw new SafeFetchError("dns_failed", `no addresses for ${bareHost}`)
  for (const { address } of addresses) {
    if (isForbiddenAddress(address, allowedCidrs)) {
      throw new SafeFetchError("forbidden_address", `${bareHost} resolves to a forbidden address ${address}`)
    }
  }
  const pinned = addresses[0] as ResolvedAddress
  const pinnedFamily = isIP(pinned.address)

  const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) {
      ;(callback as unknown as (err: null, addresses: ResolvedAddress[]) => void)(null, [
        { address: pinned.address, family: pinnedFamily },
      ])
    } else {
      callback(null, pinned.address, pinnedFamily)
    }
  }

  return send({
    url,
    method,
    headers,
    body: options.body,
    lookup,
    servername: isIP(bareHost) ? undefined : bareHost,
    address: pinned.address,
    connectTimeoutMs: options.connectTimeoutMs ?? 5_000,
    timeoutMs: options.timeoutMs ?? 30_000,
    maxBodyBytes: options.maxBodyBytes ?? 1024 * 1024,
  })
}

type SendInput = {
  url: URL
  method: SafeFetchMethod
  headers: Record<string, string>
  body: string | Uint8Array | undefined
  lookup: LookupFunction
  servername: string | undefined
  address: string
  connectTimeoutMs: number
  timeoutMs: number
  maxBodyBytes: number
}

function send(input: SendInput): Promise<SafeFetchResponse> {
  return new Promise((resolve, reject) => {
    const requestOptions: RequestOptions & { servername?: string } = {
      protocol: input.url.protocol,
      host: input.url.hostname,
      port: input.url.port || undefined,
      path: `${input.url.pathname}${input.url.search}`,
      method: input.method,
      headers: input.headers,
      lookup: input.lookup,
      agent: false,
    }
    if (input.servername) requestOptions.servername = input.servername
    const req = (input.url.protocol === "https:" ? httpsRequest : httpRequest)(requestOptions)

    let settled = false
    const fail = (error: SafeFetchError) => {
      if (settled) return
      settled = true
      clearTimeout(totalTimer)
      clearTimeout(connectTimer)
      req.destroy()
      reject(error)
    }
    const totalTimer = setTimeout(
      () => fail(new SafeFetchError("timeout", `request timed out after ${input.timeoutMs} ms`)),
      input.timeoutMs,
    )
    let connectTimer: NodeJS.Timeout | undefined
    req.on("socket", (socket) => {
      if (!socket.connecting) return
      connectTimer = setTimeout(
        () => fail(new SafeFetchError("timeout", `connect timed out after ${input.connectTimeoutMs} ms`)),
        input.connectTimeoutMs,
      )
      socket.once("connect", () => clearTimeout(connectTimer))
    })
    req.on("error", (error) => fail(new SafeFetchError("network", error.message)))
    req.on("response", (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > input.maxBodyBytes) {
          res.destroy()
          fail(
            new SafeFetchError("body_too_large", `response body exceeds ${input.maxBodyBytes} bytes`, res.statusCode),
          )
          return
        }
        chunks.push(chunk)
      })
      res.on("error", (error) => fail(new SafeFetchError("network", error.message)))
      res.on("end", () => {
        if (settled) return
        settled = true
        clearTimeout(totalTimer)
        clearTimeout(connectTimer)
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          address: input.address,
        })
      })
    })
    req.end(input.body)
  })
}

export type ProbeResult = { state: "ready"; status: number } | { state: "unhealthy"; status?: number; error?: string }

export type ProbeHealthOptions = {
  url: string
  allowedHost: string
  intervalMs?: number
  timeoutMs?: number
  requestTimeoutMs?: number
  basicAuth?: { username: string; password: string }
  isNewContainer?: () => Promise<boolean>
  allowedCidrs?: string[]
  resolve?: Resolver
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export async function probeHealth(options: ProbeHealthOptions): Promise<ProbeResult> {
  const intervalMs = options.intervalMs ?? 3_000
  const timeoutMs = options.timeoutMs ?? 120_000
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? defaultSleep
  const headers: Record<string, string> = {}
  if (options.basicAuth) {
    const { username, password } = options.basicAuth
    headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
  }
  const deadline = now() + timeoutMs
  let status: number | undefined
  let error: string | undefined = "new container never appeared"

  while (true) {
    if (!options.isNewContainer || (await options.isNewContainer())) {
      try {
        const res = await safeFetch({
          url: options.url,
          allowedHost: options.allowedHost,
          method: "GET",
          headers,
          allowedCidrs: options.allowedCidrs,
          resolve: options.resolve,
          timeoutMs: options.requestTimeoutMs ?? 10_000,
          maxBodyBytes: 64 * 1024,
        })
        if (res.status >= 200 && res.status < 400) return { state: "ready", status: res.status }
        status = res.status
        error = undefined
      } catch (caught) {
        const capped = caught instanceof SafeFetchError ? caught.status : undefined
        if (capped !== undefined && capped >= 200 && capped < 400) return { state: "ready", status: capped }
        if (caught instanceof SafeFetchError && (caught.code === "host_mismatch" || caught.code === "bad_request")) {
          return { state: "unhealthy", error: caught.message }
        }
        status = capped
        error = (caught as Error).message
      }
    }
    if (now() + intervalMs > deadline) {
      return status === undefined ? { state: "unhealthy", error } : { state: "unhealthy", status }
    }
    await sleep(intervalMs)
  }
}
