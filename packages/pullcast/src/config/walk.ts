import { stripTypeScriptTypes } from "node:module"
import { type Node, parse } from "acorn"

/**
 * The allowlist walk behind `evaluateConfig`. It only runs inside the config worker: anything outside the
 * allowlist below is rejected, and functions are kept as markers for the GitHub Action, never called.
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
    const clipped = { reason: clip(reason), path: clip(path) }
    super(`${clipped.path ? `${clipped.path}: ` : ""}${clipped.reason} (line ${line})`, options)
    this.reason = clipped.reason
    this.path = clipped.path
    this.line = line
  }
}

function clip(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}...` : text
}

const IMPORT_SOURCES = new Set(["pullcast", "pullcast/plugins"])
const PLUGIN_FACTORIES = new Set(["qr", "screenshot", "lighthouse", "bundleSize"])
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

export const LIMITS = {
  sourceBytes: 256 * 1024,
  outputChars: 1024 * 1024,
  wireChars: 8 * 1024 * 1024,
  depth: 32,
  arrayLength: 1000,
  nodes: 20_000,
}

// acorn's Node type has no per-kind fields; this is the subset of ESTree the walk reads.
// biome-ignore lint/suspicious/noExplicitAny: ESTree nodes are read field by field after checking `type`.
type AnyNode = Node & Record<string, any>

export function evaluateConfigSync(source: string): ConfigValue {
  checkSize(source)
  let js: string
  try {
    js = stripTypeScriptTypes(source)
  } catch (error) {
    const message = (error as Error).message.split("\n")[0] ?? ""
    const reason = /Maximum call stack|memory access out of bounds/.test(message)
      ? "config is nested too deeply"
      : `not valid TypeScript: ${message}`
    throw new ConfigError(reason, "", 1, { cause: error })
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

class Walker {
  private readonly imports = new Map<string, string>()
  private readonly consts = new Map<string, ConfigValue>()
  private readonly js: string
  private nodes = 0
  private chars = 0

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

  private charge(node: AnyNode, path: string, chars: number): void {
    this.chars += chars
    if (this.chars > LIMITS.outputChars) this.fail(node, path, "config is too large")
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
        return this.scalar(node, path, node.value as string | number | boolean | null)
      case "TemplateLiteral":
        if (node.expressions.length > 0) {
          this.fail(node, path, "${} in a template string is not allowed, use {{placeholders}}")
        }
        return this.scalar(node, path, node.quasis[0].value.cooked as string)
      case "UnaryExpression":
        if (node.operator === "-" && node.argument.type === "Literal" && typeof node.argument.value === "number") {
          return this.scalar(node, path, -node.argument.value)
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
        return this.marker(node, path, node)
      case "CallExpression":
        return this.call(node, path, depth)
      default:
        return this.fail(node, path, `${node.type} is not allowed`)
    }
  }

  private scalar<T>(node: AnyNode, path: string, value: T): T {
    if (typeof value === "number" && !Number.isFinite(value)) this.fail(node, path, "numbers must be finite")
    if (typeof value === "string") this.charge(node, path, value.length)
    return value
  }

  private marker(node: AnyNode, path: string, fn: AnyNode): FunctionMarker {
    const source = this.js.slice(fn.start, fn.end)
    this.charge(node, path, source.length)
    return new FunctionMarker(source, node.loc?.start.line ?? 1)
  }

  // A const is copied and charged in full at every use, so aliasing cannot grow the output past the limits.
  private copy(value: ConfigValue, node: AnyNode, path: string, depth: number, counted = false): ConfigValue {
    if (!counted) this.count(node, path, depth)
    if (Array.isArray(value)) return value.map((el, i) => this.copy(el, node, `${path}[${i}]`, depth + 1))
    if (value instanceof FunctionMarker) {
      this.charge(node, path, value.source.length)
      return new FunctionMarker(value.source, value.line)
    }
    if (value instanceof PluginCall) return new PluginCall(value.name, this.copy(value.options, node, path, depth + 1))
    if (typeof value === "string") this.charge(node, path, value.length)
    if (value === null || typeof value !== "object") return value
    const out: Record<string, ConfigValue> = Object.create(null)
    for (const [key, child] of Object.entries(value)) {
      this.charge(node, path, key.length)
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
      this.charge(prop, path, (key as string).length)
      const childPath = path ? `${path}.${key}` : (key as string)
      out[key as string] = prop.method
        ? this.marker(prop, childPath, prop.value)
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
