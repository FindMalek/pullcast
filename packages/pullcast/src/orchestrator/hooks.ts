import { MAX_VALUE_LENGTH } from "../comment/escape.ts"
import type { CommentField } from "../comment/index.ts"
import type { FieldConfig, HookConfig } from "../config/schema.ts"
import { renderHookUrl, renderTemplate, type TemplateContext, templateHooks } from "../config/template.ts"
import type { ProbeHealthOptions, SafeFetchOptions, SafeFetchResponse } from "../net/safe-fetch.ts"

export const HOOK_TIMEOUT_MS = 30_000
export const HOOK_MAX_BYTES = 16 * 1024

export type HookResult = { ok: true; response: Record<string, unknown> } | { ok: false; detail: string }

export interface HookDeps {
  fetch: (request: SafeFetchOptions) => Promise<SafeFetchResponse>
  secret: (name: string) => string | undefined
  /** The operator's network settings for previews, shared with the health probe. */
  network?: Pick<ProbeHealthOptions, "allowedCidrs" | "resolve" | "ca">
  signal?: AbortSignal
}

/**
 * The answer's top-level values, each flattened to the text a template would fill in, with any secret header value
 * it echoes replaced by `[secret]`.
 */
function redactedJson(body: Buffer, secrets: readonly string[]): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(body.toString("utf8"))
  } catch {
    return {}
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const redact = (text: string) => secrets.reduce((out, secret) => out.replaceAll(secret, "[secret]"), text)
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === null) continue
    // Nested strings first, since JSON escaping could hide a secret with a quote or backslash in it.
    const text =
      typeof item === "string"
        ? item
        : JSON.stringify(item, (_k, v: unknown) => (typeof v === "string" ? redact(v) : v))
    out[key] = redact(text)
  }
  return out
}

/** Sends a hook to the app's own preview host; a JSON object answer becomes `{{hooks.<name>.*}}`. */
export async function runHook(
  name: string,
  hook: HookConfig,
  ctx: TemplateContext,
  deps: HookDeps,
): Promise<HookResult> {
  try {
    const headers: Record<string, string> = {}
    const secrets: string[] = []
    for (const [header, value] of Object.entries(hook.headers)) {
      if (value.kind === "plain") {
        headers[header] = renderTemplate(value.template, ctx)
        continue
      }
      const secret = deps.secret(value.name)
      if (secret === undefined) return { ok: false, detail: `${name}: secret ${value.name} is not set` }
      headers[header] = secret
      if (secret.length >= 4) secrets.push(secret)
    }
    const url = renderHookUrl(hook.path, ctx)
    const { allowedCidrs, resolve, ca } = deps.network ?? {}
    const response = await deps.fetch({
      url: url.href,
      allowedHost: url.hostname,
      method: hook.method,
      headers,
      timeoutMs: HOOK_TIMEOUT_MS,
      maxBodyBytes: HOOK_MAX_BYTES,
      ...(allowedCidrs ? { allowedCidrs } : {}),
      ...(resolve ? { resolve } : {}),
      ...(ca ? { ca } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    })
    if (response.status < 200 || response.status > 299) {
      return { ok: false, detail: `${name} answered ${response.status}` }
    }
    // Longest first, so a secret that contains another isn't left half shown.
    secrets.sort((a, b) => b.length - a.length)
    return { ok: true, response: redactedJson(response.body, secrets) }
  } catch (error) {
    return { ok: false, detail: `${name} failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * Static fields with their templates filled and clipped to what the comment shows; a secret one keeps only its label,
 * so its value is never stored. A field that reads a hook without a response in `ctx` is left out.
 */
export function renderFields(
  fields: readonly FieldConfig[] | undefined,
  ctx: TemplateContext,
  onError: (label: string, error: unknown) => void,
): CommentField[] {
  const out: CommentField[] = []
  for (const field of fields ?? []) {
    if (field.kind !== "static") continue
    if (templateHooks(field.value).some((hook) => !ctx.hooks || !Object.hasOwn(ctx.hooks, hook))) continue
    if (field.secret) {
      out.push({ label: field.label, value: "", secret: true })
      continue
    }
    try {
      const value = Array.from(renderTemplate(field.value, ctx)).slice(0, MAX_VALUE_LENGTH).join("")
      out.push({ label: field.label, value })
    } catch (error) {
      onError(field.label, error)
    }
  }
  return out
}
