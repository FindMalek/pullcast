import { generateKeyPairSync } from "node:crypto"
import { createGitHubApp, type GitHubApp } from "../../src/github/index.ts"

export const keys = generateKeyPairSync("rsa", { modulusLength: 2048 })
export const privateKey = keys.privateKey.export({ type: "pkcs1", format: "pem" }).toString()

export interface Call {
  method: string
  url: string
  authorization: string
  body: unknown
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> }
type Route = (call: Call) => Reply | undefined

export const T0 = Date.UTC(2026, 11, 18, 12)

export function fakeGitHub(routes: Route[], start = T0) {
  const calls: Call[] = []
  const sleeps: number[] = []
  const clock = { now: start }
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      authorization: headers.get("authorization") ?? "",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    if (call.url.endsWith("/access_tokens")) {
      return Response.json(
        { token: `tok-${calls.length}`, expires_at: new Date(clock.now + 60 * 60 * 1000).toISOString() },
        { status: 201 },
      )
    }
    for (const route of routes) {
      const reply = route(call)
      if (reply) {
        return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
          status: reply.status ?? 200,
          headers: reply.headers ?? {},
        })
      }
    }
    return Response.json({ message: "Not Found" }, { status: 404 })
  }) as typeof globalThis.fetch
  const app: GitHubApp = createGitHubApp({
    appId: 4242,
    privateKey,
    fetch,
    now: () => clock.now,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock.now += ms
    },
  })
  const apiCalls = () => calls.filter((call) => !call.url.endsWith("/access_tokens"))
  return { app, client: app.installation(7), calls, apiCalls, sleeps, clock }
}

export const repo = { owner: "acme", repo: "shop" }
