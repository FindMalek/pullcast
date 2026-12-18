import { stripTypeScriptTypes } from "node:module"
import { Worker } from "node:worker_threads"
import { type Node, parse } from "acorn"

/**
 * Reads `pullcast.config.ts` as data without running it. The server evaluates configs from pull requests,
 * so this walk is the security boundary: anything outside the allowlist below is rejected, and functions
 * are kept as markers for the GitHub Action, never called. It runs in a worker with a hard timeout because
 * type stripping and parsing can be driven into stack overflows, wasm traps and quadratic time by input.
 */

export class FunctionMarker {
  readonly source: string
  readonly line: number

  constructor(source: string, line: number) {
    this.source = source
    this.line = line
    Object.freeze(this)
  }
}

export class PluginCall {
  readonly name: string
  readonly options: ConfigValue

  constructor(name: string, options: ConfigValue) {
    this.name = name
    this.options = options
    Object.freeze(this)
  }
}

export type ConfigValue =
  string | number | boolean | null | ConfigValue[] | { [key: string]: ConfigValue } | FunctionMarker | PluginCall

export class ConfigError extends Error {
  readonly reason: string
  readonly path: string
  readonly line: number

  constructor(reason: string, path: string, line: number, options?: ErrorOptions) {
    super(`${path ? `${path}: ` : ""}${reason} (line ${line})`, options)
    this.reason = reason
    this.path = path
    this.line = line
  }
}

const IMPORT_SOURCES = new Set(["pullcast", "pullcast/plugins"])
const PLUGIN_FACTORIES = new Set(["qr", "screenshot", "lighthouse", "bundleSize"])
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

export const LIMITS = { sourceBytes: 256 * 1024, depth: 32, bracketDepth: 64, arrayLength: 1000, nodes: 20_000 }

// acorn's Node type has no per-kind fields; this is the subset of ESTree the walk reads.
// biome-ignore lint/suspicious/noExplicitAny: ESTree nodes are read field by field after checking `type`.
type AnyNode = Node & Record<string, any>

export async function evaluateConfig(source: string, options: { timeoutMs?: number } = {}): Promise<ConfigValue> {
  checkSize(source)
  const reply = await runInWorker(source, options.timeoutMs ?? 2000)
  if ("error" in reply) throw new ConfigError(reply.error.reason, reply.error.path, reply.error.line)
  return decode(reply.value)
}

export function evaluateConfigSync(source: string): ConfigValue {
  checkSize(source)
  checkNesting(source)
  let js: string
  try {
    js = stripTypeScriptTypes(source)
  } catch (error) {
    throw new ConfigError(`not valid TypeScript: ${(error as Error).message.split("\n")[0]}`, "", 1, { cause: error })
  }
  let program: AnyNode
  try {
    program = parse(js, { ecmaVersion: "latest", sourceType: "module", locations: true }) as AnyNode
  } catch (error) {
    throw new ConfigError(`cannot parse: ${(error as Error).message}`, "", 1)
  }
  return new Walker(js).program(program)
}

function checkSize(source: string): void {
  if (Buffer.byteLength(source) > LIMITS.sourceBytes) throw new ConfigError("config is larger than 256 KB", "", 1)
}

function checkNesting(source: string): void {
  let depth = 0
  let line = 1
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i)
    if (c === 10) line += 1
    else if (c === 40 || c === 91 || c === 123) {
      depth += 1
      if (depth > LIMITS.bracketDepth) throw new ConfigError("brackets are nested too deeply", "", line)
    } else if ((c === 41 || c === 93 || c === 125) && depth > 0) depth -= 1
  }
}

class Walker {
  private readonly imports = new Map<string, string>()
  private readonly consts = new Map<string, ConfigValue>()
  private readonly js: string
  private nodes = 0

  constructor(js: string) {
    this.js = js
  }

  program(program: AnyNode): ConfigValue {
    let result: ConfigValue | undefined
    for (const stmt of program.body as AnyNode[]) {
      if (stmt.type === "ImportDeclaration") this.importDecl(stmt)
      else if (stmt.type === "VariableDeclaration") this.constDecl(stmt)
      else if (stmt.type === "ExportDefaultDeclaration") {
        if (result !== undefined) this.fail(stmt, "", "more than one default export")
        result = this.value(stmt.declaration, "", 0)
      } else this.fail(stmt, "", `${stmt.type} is not allowed at the top level`)
    }
    if (result === undefined) throw new ConfigError("no default export", "", 1)
    return result
  }

  private importDecl(stmt: AnyNode): void {
    if (!IMPORT_SOURCES.has(stmt.source.value)) {
      this.fail(
        stmt,
        "",
        `import from "${stmt.source.value}" is not allowed, only from "pullcast" and "pullcast/plugins"`,
      )
    }
    for (const spec of stmt.specifiers as AnyNode[]) {
      if (spec.type !== "ImportSpecifier") this.fail(spec, "", "only named imports are allowed")
      this.imports.set(spec.local.name, spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value)
    }
  }

  private constDecl(stmt: AnyNode): void {
    if (stmt.kind !== "const") this.fail(stmt, "", "only const declarations are allowed")
    for (const decl of stmt.declarations as AnyNode[]) {
      if (decl.id.type !== "Identifier" || !decl.init) this.fail(decl, "", "only `const name = value` is allowed")
      this.consts.set(decl.id.name, this.value(decl.init, decl.id.name, 0))
    }
  }

  private count(node: AnyNode, path: string, depth: number): void {
    this.nodes += 1
    if (this.nodes > LIMITS.nodes) this.fail(node, path, "config is too large")
    if (depth > LIMITS.depth) this.fail(node, path, "config is nested too deeply")
  }

  private value(node: AnyNode, path: string, depth: number): ConfigValue {
    this.count(node, path, depth)
    switch (node.type) {
      case "Literal":
        if (node.regex || node.bigint !== undefined) this.fail(node, path, "regex and bigint literals are not allowed")
        return this.finite(node, path, node.value as string | number | boolean | null)
      case "TemplateLiteral":
        if (node.expressions.length > 0) {
          this.fail(node, path, "${} in a template string is not allowed, use {{placeholders}}")
        }
        return node.quasis[0].value.cooked as string
      case "UnaryExpression":
        if (node.operator === "-" && node.argument.type === "Literal" && typeof node.argument.value === "number") {
          return this.finite(node, path, -node.argument.value)
        }
        return this.fail(node, path, `operator ${node.operator} is not allowed`)
      case "ArrayExpression": {
        if (node.elements.length > LIMITS.arrayLength) this.fail(node, path, "array is too long")
        return (node.elements as (AnyNode | null)[]).map((el, i) => {
          if (!el) return this.fail(node, path, "arrays cannot have holes")
          if (el.type === "SpreadElement") return this.fail(el, path, "spread is not allowed")
          return this.value(el, `${path}[${i}]`, depth + 1)
        })
      }
      case "ObjectExpression":
        return this.object(node, path, depth)
      case "Identifier": {
        if (node.name === "undefined") return null
        const found = this.consts.get(node.name)
        if (found === undefined) return this.fail(node, path, `unknown name ${node.name}`)
        return this.copy(found, node, path, depth, true)
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return new FunctionMarker(this.js.slice(node.start, node.end), node.loc?.start.line ?? 1)
      case "CallExpression":
        return this.call(node, path, depth)
      default:
        return this.fail(node, path, `${node.type} is not allowed`)
    }
  }

  private finite<T>(node: AnyNode, path: string, value: T): T {
    if (typeof value === "number" && !Number.isFinite(value)) this.fail(node, path, "numbers must be finite")
    return value
  }

  // A const is copied and charged in full at every use, so aliasing cannot grow the output past the limits.
  private copy(value: ConfigValue, node: AnyNode, path: string, depth: number, counted = false): ConfigValue {
    if (!counted) this.count(node, path, depth)
    if (Array.isArray(value)) return value.map((el, i) => this.copy(el, node, `${path}[${i}]`, depth + 1))
    if (value instanceof FunctionMarker) return new FunctionMarker(value.source, value.line)
    if (value instanceof PluginCall) return new PluginCall(value.name, this.copy(value.options, node, path, depth + 1))
    if (value === null || typeof value !== "object") return value
    const out: Record<string, ConfigValue> = Object.create(null)
    for (const [key, child] of Object.entries(value)) {
      out[key] = this.copy(child, node, path ? `${path}.${key}` : key, depth + 1)
    }
    return out
  }

  private object(node: AnyNode, path: string, depth: number): ConfigValue {
    const out: Record<string, ConfigValue> = Object.create(null)
    for (const prop of node.properties as AnyNode[]) {
      if (prop.type === "SpreadElement") this.fail(prop, path, "spread is not allowed")
      if (prop.computed) this.fail(prop, path, "computed keys are not allowed")
      if (prop.kind !== "init") this.fail(prop, path, "getters and setters are not allowed")
      const key: unknown = prop.key.type === "Identifier" ? prop.key.name : prop.key.value
      if (typeof key !== "string") this.fail(prop, path, "keys must be names or strings")
      if (FORBIDDEN_KEYS.has(key as string)) this.fail(prop, path, `key ${key} is not allowed`)
      if (Object.hasOwn(out, key as string)) this.fail(prop, path, `duplicate key ${key}`)
      const childPath = path ? `${path}.${key}` : (key as string)
      out[key as string] = prop.method
        ? new FunctionMarker(this.js.slice(prop.value.start, prop.value.end), prop.loc?.start.line ?? 1)
        : this.value(prop.value, childPath, depth + 1)
    }
    return out
  }

  private call(node: AnyNode, path: string, depth: number): ConfigValue {
    const callee = node.callee
    const name = callee.type === "Identifier" ? this.imports.get(callee.name) : undefined
    if (name === undefined) {
      return this.fail(node, path, "only definePreview() and plugin factories from pullcast may be called")
    }
    if (node.arguments.length > 1) this.fail(node, path, `${name}() takes one argument`)
    const arg = node.arguments[0] as AnyNode | undefined
    if (arg?.type === "SpreadElement") this.fail(arg, path, "spread is not allowed")
    const options = arg ? this.value(arg, path, depth + 1) : null
    if (name === "definePreview") return options
    if (PLUGIN_FACTORIES.has(name)) return new PluginCall(name, options)
    return this.fail(node, path, `${name}() is not a known pullcast export`)
  }

  private fail(node: AnyNode, path: string, message: string): never {
    throw new ConfigError(message, path, node.loc?.start.line ?? 1)
  }
}

// Every object and array is tagged on the wire, so a config can never spell a marker the main thread trusts.
export type Wire =
  | string
  | number
  | boolean
  | null
  | ["a", Wire[]]
  | ["o", [string, Wire][]]
  | ["f", string, number]
  | ["p", string, Wire]

export type WorkerReply = { value: Wire } | { error: { reason: string; path: string; line: number } }

export function encode(value: ConfigValue): Wire {
  if (Array.isArray(value)) return ["a", value.map(encode)]
  if (value instanceof FunctionMarker) return ["f", value.source, value.line]
  if (value instanceof PluginCall) return ["p", value.name, encode(value.options)]
  if (value === null || typeof value !== "object") return value
  return ["o", Object.entries(value).map(([key, child]) => [key, encode(child)])]
}

function decode(wire: Wire): ConfigValue {
  if (!Array.isArray(wire)) return wire
  switch (wire[0]) {
    case "a":
      return wire[1].map(decode)
    case "f":
      return new FunctionMarker(wire[1], wire[2])
    case "p":
      return new PluginCall(wire[1], decode(wire[2]))
    case "o": {
      const out: Record<string, ConfigValue> = Object.create(null)
      for (const [key, child] of wire[1]) out[key] = decode(child)
      return out
    }
  }
}

const WORKER_URL = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url)
const RESOURCE_LIMITS = { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
let idle: Worker | undefined

function spawn(): Worker {
  const worker = new Worker(WORKER_URL, { resourceLimits: RESOURCE_LIMITS })
  worker.unref()
  worker.once("exit", () => {
    if (idle === worker) idle = undefined
  })
  return worker
}

function runInWorker(source: string, timeoutMs: number): Promise<WorkerReply> {
  const worker = idle ?? spawn()
  idle = undefined
  return new Promise((resolve, reject) => {
    const settle = (recycle: boolean) => {
      clearTimeout(timer)
      worker.off("message", onMessage).off("error", onError).off("exit", onExit)
      if (recycle || idle) void worker.terminate()
      else idle = worker
    }
    const onMessage = (message: { reply: WorkerReply; recycle: boolean }) => {
      settle(message.recycle)
      resolve(message.reply)
    }
    const onError = (error: Error) => {
      settle(true)
      reject(new ConfigError(`config could not be evaluated: ${error.message}`, "", 1))
    }
    const onExit = (code: number) => {
      settle(true)
      reject(new ConfigError(`config could not be evaluated: worker exited with code ${code}`, "", 1))
    }
    const timer = setTimeout(() => {
      settle(true)
      reject(new ConfigError(`config took longer than ${timeoutMs} ms to evaluate`, "", 1))
    }, timeoutMs)
    worker.on("message", onMessage).on("error", onError).on("exit", onExit)
    worker.postMessage(source)
  })
}
