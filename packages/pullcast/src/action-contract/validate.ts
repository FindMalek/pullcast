import {
  ACTION_CONTRACT_VERSION,
  type ActionAppResult,
  ActionContractError,
  type ActionField,
  type ActionImage,
  type ActionPluginItem,
  type ActionPluginOutput,
  type ActionResultsRequest,
  IMAGE_CONTENT_TYPES,
  type ImageContentType,
  LIMITS,
} from "./types.ts"

const SHA_RE = /^[0-9a-f]{40}$/
const REPO_FULL_NAME_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const PLUGIN_NAME_RE = /^[a-z][a-z0-9-]*$/
const PATH_RE = /^\/(?!\/)[\x21-\x5b\x5d-\x7e]*$/
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

const UNSAFE_TEXT_RE = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|<!--/u

const IMAGE_MAGIC: Record<ImageContentType, (bytes: Buffer) => boolean> = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/webp": (b) =>
    b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
}

interface Budget {
  bytes: number
  images: number
}

function fail(path: string, message: string): never {
  throw new ActionContractError("invalid_request", `${path}: ${message}`)
}

function plainObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, "expected an object")
  return value as Record<string, unknown>
}

function record(value: unknown, path: string, required: string[], optional: string[] = []): Record<string, unknown> {
  const obj = plainObject(value, path)
  for (const key of Object.keys(obj)) {
    if (!required.includes(key) && !optional.includes(key))
      fail(path, `unknown key ${JSON.stringify(key.slice(0, 40))}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) fail(path, `missing ${key}`)
  }
  return obj
}

function list(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(path, "expected an array")
  if (value.length > max) fail(path, `at most ${max} entries`)
  return value
}

function text(value: unknown, path: string, max: number, pattern?: RegExp): string {
  if (typeof value !== "string") fail(path, "expected a string")
  if (value.length === 0) fail(path, "must not be empty")
  if (value.length > max) fail(path, `at most ${max} characters`)
  if (pattern && !pattern.test(value)) fail(path, "has an invalid format")
  return value
}

function freeText(value: unknown, path: string, max: number): string {
  const out = text(value, path, max)
  if (!out.isWellFormed()) fail(path, "has a lone surrogate")
  if (UNSAFE_TEXT_RE.test(out)) fail(path, "has control, bidi or comment characters")
  return out
}

function positiveInt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) fail(path, "expected a positive integer")
  return value
}

function field(value: unknown, path: string): ActionField {
  const obj = record(value, path, ["label", "value"], ["secret"])
  const out: ActionField = {
    label: freeText(obj.label, `${path}.label`, LIMITS.fieldLabel),
    value: freeText(obj.value, `${path}.value`, LIMITS.fieldValue),
  }
  if (obj.secret !== undefined) {
    if (typeof obj.secret !== "boolean") fail(`${path}.secret`, "expected a boolean")
    out.secret = obj.secret
  }
  return out
}

function image(value: unknown, path: string, budget: Budget): ActionImage {
  const obj = record(value, path, ["contentType", "base64"])
  budget.images += 1
  if (budget.images > LIMITS.imagesPerRequest) fail(path, `at most ${LIMITS.imagesPerRequest} images per request`)
  const contentType = obj.contentType
  if (!IMAGE_CONTENT_TYPES.includes(contentType as ImageContentType)) {
    fail(`${path}.contentType`, `expected one of ${IMAGE_CONTENT_TYPES.join(", ")}`)
  }
  const encoded = obj.base64
  if (typeof encoded !== "string" || encoded.length === 0) fail(`${path}.base64`, "expected standard padded base64")
  if (encoded.length > Math.ceil(LIMITS.imageBytes / 3) * 4) {
    fail(`${path}.base64`, `image over ${LIMITS.imageBytes} bytes`)
  }
  if (encoded.length % 4 !== 0 || !BASE64_RE.test(encoded)) fail(`${path}.base64`, "expected standard padded base64")
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.length > LIMITS.imageBytes) fail(`${path}.base64`, `image over ${LIMITS.imageBytes} bytes`)
  budget.bytes += bytes.length
  if (budget.bytes > LIMITS.imageBytesTotal) fail(path, `images over ${LIMITS.imageBytesTotal} bytes in total`)
  if (!IMAGE_MAGIC[contentType as ImageContentType](bytes)) fail(`${path}.base64`, `bytes are not ${contentType}`)
  return { contentType: contentType as ImageContentType, base64: encoded }
}

function pluginItem(value: unknown, path: string, budget: Budget): ActionPluginItem {
  const obj = record(value, path, ["label"], ["path", "text", "image"])
  const out: ActionPluginItem = { label: freeText(obj.label, `${path}.label`, LIMITS.itemLabel) }
  if (obj.path !== undefined) out.path = text(obj.path, `${path}.path`, LIMITS.itemPath, PATH_RE)
  if (obj.text !== undefined) out.text = freeText(obj.text, `${path}.text`, LIMITS.itemText)
  if (obj.image !== undefined) out.image = image(obj.image, `${path}.image`, budget)
  return out
}

function plugin(value: unknown, path: string, budget: Budget): ActionPluginOutput {
  const obj = record(value, path, ["plugin", "items"])
  return {
    plugin: text(obj.plugin, `${path}.plugin`, LIMITS.pluginName, PLUGIN_NAME_RE),
    items: list(obj.items, `${path}.items`, LIMITS.itemsPerPlugin).map((item, i) =>
      pluginItem(item, `${path}.items[${i}]`, budget),
    ),
  }
}

function app(value: unknown, path: string, budget: Budget): ActionAppResult {
  const obj = record(value, path, ["fields", "plugins"])
  return {
    fields: list(obj.fields, `${path}.fields`, LIMITS.fieldsPerApp).map((f, i) => field(f, `${path}.fields[${i}]`)),
    plugins: list(obj.plugins, `${path}.plugins`, LIMITS.pluginsPerApp).map((p, i) =>
      plugin(p, `${path}.plugins[${i}]`, budget),
    ),
  }
}

export function parseActionResultsRequest(body: unknown): ActionResultsRequest {
  const obj = record(body, "body", ["version", "repo", "pr", "sha", "apps"])
  if (obj.version !== ACTION_CONTRACT_VERSION) fail("body.version", `expected ${ACTION_CONTRACT_VERSION}`)
  const repo = record(obj.repo, "body.repo", ["id", "fullName"])
  const apps = plainObject(obj.apps, "body.apps")
  const names = Object.keys(apps)
  if (names.length === 0) fail("body.apps", "needs at least one app")
  if (names.length > LIMITS.apps) fail("body.apps", `at most ${LIMITS.apps} apps`)
  const budget: Budget = { bytes: 0, images: 0 }
  const parsedApps: Record<string, ActionAppResult> = Object.create(null)
  for (const name of names) {
    text(name, `body.apps[${JSON.stringify(name.slice(0, 40))}]`, LIMITS.appName, APP_NAME_RE)
    parsedApps[name] = app(apps[name], `body.apps.${name}`, budget)
  }
  return {
    version: ACTION_CONTRACT_VERSION,
    repo: {
      id: positiveInt(repo.id, "body.repo.id"),
      fullName: text(repo.fullName, "body.repo.fullName", LIMITS.repoFullName, REPO_FULL_NAME_RE),
    },
    pr: positiveInt(obj.pr, "body.pr"),
    sha: text(obj.sha, "body.sha", 40, SHA_RE),
    apps: parsedApps,
  }
}

export function parseActionResultsJson(raw: string): ActionResultsRequest {
  if (Buffer.byteLength(raw, "utf8") > LIMITS.bodyBytes) {
    throw new ActionContractError("payload_too_large", `body over ${LIMITS.bodyBytes} bytes`)
  }
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    throw new ActionContractError("invalid_request", "body is not valid JSON")
  }
  return parseActionResultsRequest(body)
}

export function checkContentLength(header: string | null | undefined): void {
  if (header === null || header === undefined) return
  if (!/^\d{1,15}$/.test(header)) throw new ActionContractError("invalid_request", "bad Content-Length")
  if (Number(header) > LIMITS.bodyBytes) {
    throw new ActionContractError("payload_too_large", `body over ${LIMITS.bodyBytes} bytes`)
  }
}
