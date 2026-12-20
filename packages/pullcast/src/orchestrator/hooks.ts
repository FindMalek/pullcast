import type { CommentField } from "../comment/index.ts"
import type { FieldConfig, HookConfig } from "../config/schema.ts"
import { renderHookUrl, renderTemplate, type TemplateContext } from "../config/template.ts"
import type { ProbeHealthOptions, SafeFetchOptions, SafeFetchResponse } from "../net/safe-fetch.ts"

export const HOOK_TIMEOUT_MS = 30_000
export const HOOK_MAX_BYTES = 16 * 1024

export type HookResult = { ok: true; response: Record<string, unknown> } | { ok: false; detail: string }

export interface HookDeps {
  fetch: (request: SafeFetchOptions) => Promise<SafeFetchResponse>
  secret: (name: string) => string | undefined
  /** The operator's network settings for previews, shared with the health probe. */
  network?: Pick<ProbeHealthOptions, "allowedCidrs" | "resolve" | "ca">
}

function jsonObject(body: Buffer): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body.toString("utf8"))
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {}
  return {}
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
    for (const [header, value] of Object.entries(hook.headers)) {
      if (value.kind === "plain") {
        headers[header] = renderTemplate(value.template, ctx)
        continue
      }
      const secret = deps.secret(value.name)
      if (secret === undefined) return { ok: false, detail: `${name}: secret ${value.name} is not set` }
      headers[header] = secret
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
    })
    if (response.status < 200 || response.status > 299) {
      return { ok: false, detail: `${name} answered ${response.status}` }
    }
    return { ok: true, response: jsonObject(response.body) }
  } catch (error) {
    return { ok: false, detail: `${name} failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Static fields with their templates filled; a secret one keeps only its label, so its value is never stored. */
export function renderFields(
  fields: readonly FieldConfig[] | undefined,
  ctx: TemplateContext,
  onError: (label: string, error: unknown) => void,
): CommentField[] {
  const out: CommentField[] = []
  for (const field of fields ?? []) {
    if (field.kind !== "static") continue
    if (field.secret) {
      out.push({ label: field.label, value: "", secret: true })
      continue
    }
    try {
      out.push({ label: field.label, value: renderTemplate(field.value, ctx) })
    } catch (error) {
      onError(field.label, error)
    }
  }
  return out
}
