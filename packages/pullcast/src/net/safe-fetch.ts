import { lookup as dnsLookup } from "node:dns/promises"
import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions, validateHeaderValue } from "node:http"
import { request as httpsRequest } from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"
import { isRefusedHeader } from "./headers.ts"

export type ResolvedAddress = { address: string; family: number }
export type Resolver = (host: string) => Promise<ResolvedAddress[]>
export type SafeFetchMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"

export type SafeFetchOptions = {
  url: string
  allowedHost: string
  allowedPort?: number
  method?: SafeFetchMethod
  headers?: Record<string, string>
  body?: string | Uint8Array
  allowedCidrs?: string[]
  resolve?: Resolver
  connectTimeoutMs?: number
  timeoutMs?: number
  maxBodyBytes?: number
  ca?: string | Buffer
  /** Cancels the request; it rejects with `aborted`. */
  signal?: AbortSignal
}

export type SafeFetchResponse = {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  address: string
}

export type SafeFetchErrorCode =
  | "bad_request"
  | "host_mismatch"
  | "forbidden_address"
  | "dns_failed"
  | "timeout"
  | "body_too_large"
  | "network"
  | "aborted"

export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode
  readonly status: number | undefined
  constructor(code: SafeFetchErrorCode, message: string, status?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "SafeFetchError"
    this.code = code
    this.status = status
  }
}

const METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const BODYLESS_METHODS = new Set<string>(["GET", "DELETE", "HEAD"])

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
const METADATA = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "168.63.129.16",
  "fd00:ec2::254",
  "fd20:ce::254",
])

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
  if (family !== 6) throw new SafeFetchError("dns_failed", "resolver returned a non-ip address")
  if (address.includes("%")) return "refuse"
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1)
  const g = ipv6Groups(canonical) as [number, number, number, number, number, number, number, number]
  const self: Candidate = { address: canonical, type: "ipv6" }
  const leadingZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
  if (leadingZero && g[5] === 0xffff) return [ipv4From(g[6], g[7])]
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return "refuse"
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return "refuse"
  if (g[0] === 0x2001 && g[1] === 0) return "refuse"
  if (g[0] === 0x2002) return [self, ipv4From(g[1], g[2])]
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return [self, ipv4From(g[6], g[7])]
  }
  return [self]
}

function buildAllowList(cidrs: string[]): BlockList {
  const list = new BlockList()
  for (const cidr of cidrs) {
    if (typeof cidr !== "string") throw new SafeFetchError("bad_request", `invalid allowed cidr: ${String(cidr)}`)
    const [network, prefixText = "", extra] = cidr.split("/")
    const prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : Number.NaN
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

function validateHeaders(headers: Record<string, string>, protocol: string): void {
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name)) throw new SafeFetchError("bad_request", `invalid header name: ${JSON.stringify(name)}`)
    if (isRefusedHeader(name)) throw new SafeFetchError("bad_request", `header not allowed: ${name}`)
    try {
      if (typeof value !== "string") throw new TypeError()
      validateHeaderValue(name, value)
    } catch {
      throw new SafeFetchError("bad_request", `invalid value for header ${name}`)
    }
    if (protocol === "http:" && name.toLowerCase() === "authorization" && /^\s*basic\s/i.test(value)) {
      throw new SafeFetchError("bad_request", "basic auth over plain http is not allowed")
    }
  }
}

const TIMED_OUT = Symbol("timed out")
const ABORTED = Symbol("aborted")

/** Races `work` against a timer and, when given, a signal; settles with `TIMED_OUT` or `ABORTED` when one wins. */
async function within<T>(
  work: () => Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T | typeof TIMED_OUT | typeof ABORTED> {
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<typeof TIMED_OUT>((done) => {
    timer = setTimeout(done, Math.max(ms, 0), TIMED_OUT)
  })
  const aborted = new Promise<typeof ABORTED>((done) => {
    onAbort = () => done(ABORTED)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([Promise.resolve().then(work), timeout, aborted])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
}

const connectFailures = new WeakSet<SafeFetchError>()

export async function safeFetch(options: SafeFetchOptions): Promise<SafeFetchResponse> {
  try {
    return await fetchPinned(options)
  } catch (error) {
    if (error instanceof SafeFetchError) throw error
    throw new SafeFetchError("network", "unexpected error", undefined, error)
  }
}

async function fetchPinned(options: SafeFetchOptions): Promise<SafeFetchResponse> {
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
  const defaultPort = url.protocol === "https:" ? 443 : 80
  const allowedPort = options.allowedPort ?? defaultPort
  if (!Number.isInteger(allowedPort) || allowedPort < 1 || allowedPort > 65_535) {
    throw new SafeFetchError("bad_request", `invalid allowed port: ${allowedPort}`)
  }
  const port = url.port ? Number(url.port) : defaultPort
  if (port !== allowedPort) throw new SafeFetchError("host_mismatch", `port ${port} is not the allowed port`)
  const headers = options.headers ?? {}
  validateHeaders(headers, url.protocol)
  const body = options.body
  if (body !== undefined) {
    if (typeof body !== "string" && !(body instanceof Uint8Array)) {
      throw new SafeFetchError("bad_request", "body must be a string or bytes")
    }
    if (BODYLESS_METHODS.has(method)) throw new SafeFetchError("bad_request", `${method} must not have a body`)
  }
  const allowedCidrs = options.allowedCidrs ?? []
  buildAllowList(allowedCidrs)

  const aborted = () => new SafeFetchError("aborted", "request aborted")
  if (options.signal?.aborted) throw aborted()
  const timeoutMs = options.timeoutMs ?? 30_000
  const deadline = Date.now() + timeoutMs
  const timedOut = () => new SafeFetchError("timeout", `request timed out after ${timeoutMs} ms`)
  let resolved: ResolvedAddress[] | typeof TIMED_OUT | typeof ABORTED
  try {
    resolved = await within(() => (options.resolve ?? defaultResolver)(bareHost), timeoutMs, options.signal)
  } catch (error) {
    throw new SafeFetchError("dns_failed", `could not resolve ${bareHost}`, undefined, error)
  }
  if (resolved === TIMED_OUT) throw timedOut()
  if (resolved === ABORTED || options.signal?.aborted) throw aborted()
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new SafeFetchError("dns_failed", `no addresses for ${bareHost}`)
  }
  const addresses = [...new Set(resolved.map((entry) => entry?.address))]
  for (const address of addresses) {
    if (isForbiddenAddress(address, allowedCidrs)) {
      throw new SafeFetchError("forbidden_address", `${bareHost} resolves to a forbidden address`)
    }
  }

  let lastError: SafeFetchError | undefined
  for (const address of addresses) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw timedOut()
    try {
      return await send({
        url,
        method,
        headers,
        body,
        servername: isIP(bareHost) ? undefined : bareHost,
        address,
        connectTimeoutMs: options.connectTimeoutMs ?? 5_000,
        timeoutMs: remaining,
        totalTimeoutMs: timeoutMs,
        maxBodyBytes: options.maxBodyBytes ?? 1024 * 1024,
        ca: options.ca,
        signal: options.signal,
      })
    } catch (error) {
      if (!(error instanceof SafeFetchError) || !connectFailures.has(error)) throw error
      lastError = error
    }
  }
  throw lastError as SafeFetchError
}

type SendInput = {
  url: URL
  method: SafeFetchMethod
  headers: Record<string, string>
  body: string | Uint8Array | undefined
  servername: string | undefined
  address: string
  connectTimeoutMs: number
  timeoutMs: number
  totalTimeoutMs: number
  maxBodyBytes: number
  ca: string | Buffer | undefined
  signal: AbortSignal | undefined
}

function networkError(error: NodeJS.ErrnoException): SafeFetchError {
  return new SafeFetchError("network", `connection failed: ${error.code ?? "error"}`, undefined, error)
}

function send(input: SendInput): Promise<SafeFetchResponse> {
  const family = isIP(input.address)
  const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) {
      ;(callback as unknown as (err: null, addresses: ResolvedAddress[]) => void)(null, [
        { address: input.address, family },
      ])
    } else {
      callback(null, input.address, family)
    }
  }
  return new Promise((resolve, reject) => {
    const requestOptions: RequestOptions & { servername?: string; ca?: string | Buffer } = {
      protocol: input.url.protocol,
      host: input.url.hostname,
      port: input.url.port || undefined,
      path: `${input.url.pathname}${input.url.search}`,
      method: input.method,
      headers: input.headers,
      lookup,
      agent: false,
    }
    if (input.servername) requestOptions.servername = input.servername
    if (input.ca !== undefined) requestOptions.ca = input.ca
    const req = (input.url.protocol === "https:" ? httpsRequest : httpRequest)(requestOptions)

    let settled = false
    let connected = false
    const onAbort = () => fail(new SafeFetchError("aborted", "request aborted"))
    const fail = (error: SafeFetchError, beforeConnect = false) => {
      if (settled) return
      if (beforeConnect && !connected) connectFailures.add(error)
      settled = true
      clearTimeout(totalTimer)
      clearTimeout(connectTimer)
      input.signal?.removeEventListener("abort", onAbort)
      req.destroy()
      reject(error)
    }
    input.signal?.addEventListener("abort", onAbort, { once: true })
    const totalTimer = setTimeout(
      () => fail(new SafeFetchError("timeout", `request timed out after ${input.totalTimeoutMs} ms`)),
      input.timeoutMs,
    )
    let connectTimer: NodeJS.Timeout | undefined
    req.on("socket", (socket) => {
      if (!socket.connecting) return
      connectTimer = setTimeout(
        () => fail(new SafeFetchError("timeout", `connect timed out after ${input.connectTimeoutMs} ms`), true),
        input.connectTimeoutMs,
      )
      socket.once("connect", () => {
        connected = true
        clearTimeout(connectTimer)
      })
    })
    req.on("error", (error) => fail(networkError(error), true))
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
      res.on("error", (error) => fail(networkError(error)))
      res.on("end", () => {
        if (settled) return
        settled = true
        clearTimeout(totalTimer)
        clearTimeout(connectTimer)
        input.signal?.removeEventListener("abort", onAbort)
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
  allowedPort?: number
  intervalMs?: number
  timeoutMs?: number
  requestTimeoutMs?: number
  basicAuth?: { username: string; password: string }
  isNewContainer?: () => Promise<boolean>
  allowedCidrs?: string[]
  resolve?: Resolver
  ca?: string | Buffer
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const TERMINAL_CODES = new Set<SafeFetchErrorCode>(["host_mismatch", "bad_request", "forbidden_address"])

async function checkNew(check: (() => Promise<boolean>) | undefined, ms: number): Promise<boolean | string> {
  if (!check) return true
  try {
    const result = await within(check, ms)
    return result === TIMED_OUT ? "new container check timed out" : result === true
  } catch (caught) {
    const reason = String((caught as Error)?.message ?? caught)
      .replace(/\s+/g, " ")
      .trim()
    return `new container check failed: ${reason.length > 200 ? `${reason.slice(0, 200)}…` : reason}`
  }
}

export async function probeHealth(options: ProbeHealthOptions): Promise<ProbeResult> {
  const intervalMs = options.intervalMs ?? 3_000
  const timeoutMs = options.timeoutMs ?? 120_000
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000
  const minBudgetMs = Math.min(requestTimeoutMs, 1_000)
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
  let probed = false
  const unhealthy = (): ProbeResult =>
    status === undefined ? { state: "unhealthy", error } : { state: "unhealthy", status }

  for (let first = true; ; first = false) {
    if (!first && deadline - now() < minBudgetMs) return unhealthy()
    const isNew = await checkNew(options.isNewContainer, Math.min(requestTimeoutMs, deadline - now()))
    if (typeof isNew === "string") error = isNew
    const budgetMs = Math.min(requestTimeoutMs, deadline - now())
    if (isNew === true && budgetMs > 0 && (first || budgetMs >= minBudgetMs)) {
      try {
        const res = await safeFetch({
          url: options.url,
          allowedHost: options.allowedHost,
          allowedPort: options.allowedPort,
          method: "GET",
          headers,
          allowedCidrs: options.allowedCidrs,
          resolve: options.resolve,
          ca: options.ca,
          timeoutMs: budgetMs,
          maxBodyBytes: 64 * 1024,
        })
        if (res.status >= 200 && res.status < 400) return { state: "ready", status: res.status }
        status = res.status
        error = undefined
      } catch (caught) {
        const capped = caught instanceof SafeFetchError ? caught.status : undefined
        if (capped !== undefined && capped >= 200 && capped < 400) return { state: "ready", status: capped }
        if (caught instanceof SafeFetchError && TERMINAL_CODES.has(caught.code)) {
          return { state: "unhealthy", error: caught.message }
        }
        const clamped = caught instanceof SafeFetchError && caught.code === "timeout" && budgetMs < requestTimeoutMs
        if (!(clamped && probed)) {
          status = capped
          error = (caught as Error).message
        }
      }
      probed = true
    }
    if (now() + intervalMs > deadline) return unhealthy()
    await sleep(intervalMs)
  }
}
