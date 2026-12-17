import { stripTypeScriptTypes } from "node:module"
import { type Node, parse } from "acorn"

/**
 * Reads `pullcast.config.ts` as data without running it. The server evaluates configs from pull requests,
 * so this walk is the security boundary: anything outside the allowlist below is rejected, and functions
 * are kept as markers for the GitHub Action, never called.
 */

export interface FunctionMarker {
  readonly kind: "function"
  readonly source: string
  readonly line: number
}

export interface PluginCall {
  readonly kind: "plugin"
  readonly name: string
  readonly options: ConfigValue
}

export type ConfigValue =
  string | number | boolean | null | ConfigValue[] | { [key: string]: ConfigValue } | FunctionMarker | PluginCall

export class ConfigError extends Error {
  readonly path: string
  readonly line: number

  constructor(message: string, path: string, line: number) {
    super(`${path ? `${path}: ` : ""}${message} (line ${line})`)
    this.path = path
    this.line = line
  }
}

const IMPORT_SOURCES = new Set(["pullcast", "pullcast/plugins"])
const PLUGIN_FACTORIES = new Set(["qr", "screenshot", "lighthouse", "bundleSize"])
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

export const LIMITS = { sourceBytes: 256 * 1024, depth: 32, arrayLength: 1000, nodes: 20_000 }

// acorn's Node type has no per-kind fields; this is the subset of ESTree the walk reads.
// biome-ignore lint/suspicious/noExplicitAny: ESTree nodes are read field by field after checking `type`.
type AnyNode = Node & Record<string, any>

export function evaluateConfig(source: string): ConfigValue {
  if (Buffer.byteLength(source) > LIMITS.sourceBytes) throw new ConfigError("config is larger than 256 KB", "", 1)
  let js: string
  try {
    js = stripTypeScriptTypes(source)
  } catch (error) {
    throw new ConfigError(`not valid TypeScript: ${(error as Error).message}`, "", 1)
  }
  let program: AnyNode
  try {
    program = parse(js, { ecmaVersion: "latest", sourceType: "module", locations: true }) as AnyNode
  } catch (error) {
    throw new ConfigError(`cannot parse: ${(error as Error).message}`, "", 1)
  }
  return new Walker(js).program(program)
}

class Walker {
  private readonly imports = new Set<string>()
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
    if (stmt.importKind === "type") return
    if (!IMPORT_SOURCES.has(stmt.source.value)) {
      this.fail(
        stmt,
        "",
        `import from "${stmt.source.value}" is not allowed, only from "pullcast" and "pullcast/plugins"`,
      )
    }
    for (const spec of stmt.specifiers as AnyNode[]) {
      if (spec.type !== "ImportSpecifier") this.fail(spec, "", "only named imports are allowed")
      this.imports.add(spec.local.name)
    }
  }

  private constDecl(stmt: AnyNode): void {
    if (stmt.kind !== "const") this.fail(stmt, "", "only const declarations are allowed")
    for (const decl of stmt.declarations as AnyNode[]) {
      if (decl.id.type !== "Identifier" || !decl.init) this.fail(decl, "", "only `const name = value` is allowed")
      this.consts.set(decl.id.name, this.value(decl.init, decl.id.name, 0))
    }
  }

  private value(node: AnyNode, path: string, depth: number): ConfigValue {
    this.nodes += 1
    if (this.nodes > LIMITS.nodes) this.fail(node, path, "config is too large")
    if (depth > LIMITS.depth) this.fail(node, path, "config is nested too deeply")

    switch (node.type) {
      case "Literal":
        if (node.regex || node.bigint !== undefined) this.fail(node, path, "regex and bigint literals are not allowed")
        return node.value as string | number | boolean | null
      case "TemplateLiteral":
        if (node.expressions.length > 0) {
          this.fail(node, path, "${} in a template string is not allowed, use {{placeholders}}")
        }
        return node.quasis[0].value.cooked as string
      case "UnaryExpression":
        if (node.operator === "-" && node.argument.type === "Literal" && typeof node.argument.value === "number") {
          return -node.argument.value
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
        return found
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return { kind: "function", source: this.js.slice(node.start, node.end), line: node.loc?.start.line ?? 1 }
      case "CallExpression":
        return this.call(node, path, depth)
      case "TSAsExpression":
      case "TSSatisfiesExpression":
        return this.value(node.expression, path, depth)
      default:
        return this.fail(node, path, `${node.type} is not allowed`)
    }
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
        ? { kind: "function", source: this.js.slice(prop.value.start, prop.value.end), line: prop.loc?.start.line ?? 1 }
        : this.value(prop.value, childPath, depth + 1)
    }
    return { ...out }
  }

  private call(node: AnyNode, path: string, depth: number): ConfigValue {
    const callee = node.callee
    if (callee.type !== "Identifier" || !this.imports.has(callee.name)) {
      return this.fail(node, path, "only definePreview() and plugin factories from pullcast may be called")
    }
    if (node.arguments.length > 1) this.fail(node, path, `${callee.name}() takes one argument`)
    const arg = node.arguments[0] as AnyNode | undefined
    if (arg?.type === "SpreadElement") this.fail(arg, path, "spread is not allowed")
    const options = arg ? this.value(arg, path, depth + 1) : null
    if (callee.name === "definePreview") return options
    if (PLUGIN_FACTORIES.has(callee.name)) return { kind: "plugin", name: callee.name, options }
    return this.fail(node, path, `${callee.name}() is not a known pullcast export`)
  }

  private fail(node: AnyNode, path: string, message: string): never {
    throw new ConfigError(message, path, node.loc?.start.line ?? 1)
  }
}
