import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

/**
 * In-memory Coolify v4 REST API (`/api/v1`), modelled on the v4.7.12 source since no live box was available:
 * Laravel 422s that reject unknown fields, a 409 on a domain another resource uses, deployments that record the
 * app's `git_commit_sha` when queued, one running deployment per app and `concurrent_builds` per server, a duplicate
 * deploy of the same commit answered with the existing deployment, logs as a JSON string only for `read:sensitive`
 * tokens, and a delete that soft-deletes at once and cancels the app's active deployments.
 */

const NAME = /^[\p{L}\p{M}\p{N}\s\-_.@/&()#,:+]+$/u
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_.]*$/
const DIR = /^\/([a-zA-Z0-9._\-/~@+]*)?$/
const FILE = /^\/[a-zA-Z0-9._\-/~@+]+$/
const COMMIT = /^[a-zA-Z0-9][a-zA-Z0-9._\-/]*$/
const PORTS = /^(\d+)(,\d+)*$/
const BUILD_PACKS = ["nixpacks", "railpack", "static", "dockerfile", "dockercompose"]

const SETTING_FIELDS = [
  "is_git_submodules_enabled",
  "is_git_lfs_enabled",
  "is_git_shallow_clone_enabled",
  "is_auto_cancel_queued_deployments_enabled",
  "is_auto_cancel_building_deployments_enabled",
  "disable_build_cache",
  "inject_build_args_to_dockerfile",
  "include_source_commit_in_build",
]
const COMMON_FIELDS = [
  "name",
  "description",
  "is_static",
  "is_spa",
  "is_auto_deploy_enabled",
  "is_force_https_enabled",
  "is_preview_deployments_enabled",
  "domains",
  "git_repository",
  "git_branch",
  "git_commit_sha",
  "build_pack",
  "install_command",
  "build_command",
  "start_command",
  "ports_exposes",
  "base_directory",
  "publish_directory",
  "health_check_enabled",
  "health_check_path",
  "health_check_port",
  "limits_memory",
  "dockerfile_location",
  "instant_deploy",
  "is_http_basic_auth_enabled",
  "http_basic_auth_username",
  "http_basic_auth_password",
  "force_domain_override",
  "github_app_uuid",
  ...SETTING_FIELDS,
]
const CREATE_FIELDS = [
  ...COMMON_FIELDS,
  "project_uuid",
  "environment_name",
  "environment_uuid",
  "server_uuid",
  "destination_uuid",
  "type",
  "autogenerate_domain",
  "tags",
]

interface Env {
  uuid: string
  key: string
  value: string | null
  is_preview: boolean
  is_literal: boolean
  is_multiline: boolean
  is_runtime: boolean
  is_buildtime: boolean
}

/** `EnvironmentVariable::withoutEdgeLineBreaks`: single-line values lose edge line breaks, multi-line ones are kept. */
function withoutEdgeLineBreaks(value: string | null): string | null {
  if (value === null) return null
  const trimmed = value.replace(/^[\r\n]+|[\r\n]+$/g, "")
  return trimmed.includes("\n") ? value : trimmed
}
export interface FakeApp {
  id: number
  uuid: string
  name: string
  fqdn: string | null
  deleted: boolean
  fields: Record<string, unknown>
  envs: Env[]
  container?: string
}

export interface FakeDeployment {
  id: number
  deployment_uuid: string
  application_id: string
  server_id: number
  status: "queued" | "in_progress" | "finished" | "failed" | "cancelled-by-user"
  commit: string
  logs: { output: string; type: "stdout" | "stderr"; hidden: boolean; timestamp: string }[]
}

export interface Call {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
}

class Fail extends Error {
  readonly status: number
  readonly body: Record<string, unknown>

  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.message))
    this.status = status
    this.body = body
  }
}

const invalid = (errors: Record<string, string[]>) => new Fail(422, { message: "Validation failed.", errors })

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789"
/** `new_public_id()`: 24 random lowercase letters and digits. */
const publicId = (): string => Array.from({ length: 24 }, () => ID_CHARS[Math.floor(Math.random() * 36)]).join("")

const hostOf = (url: string): string => new URL(url).hostname

export class FakeCoolify {
  readonly token = "1|fake-token"
  readonly projectUuid = "project0000000000000000"
  readonly serverUuid = "server00000000000000000"
  readonly environmentName = "previews"
  readonly githubAppUuid = "ghapp000000000000000000"
  readonly serverId = 1
  readonly apps = new Map<string, FakeApp>()
  readonly deployments: FakeDeployment[] = []
  readonly calls: Call[] = []
  readonly failingCommits = new Set<string>()
  concurrentBuilds = 2
  queueLimit = 25
  /** Without it Coolify hides `logs` from deployments. */
  sensitive = true
  loseNextCreate = false
  /** Hosts a service or the Coolify instance itself uses, which `GET /applications` does not show. */
  readonly reservedHosts = new Set<string>()
  private nextId = 1
  private server!: Server
  url = ""

  static async start(): Promise<FakeCoolify> {
    const fake = new FakeCoolify()
    fake.server = createServer((req, res) => void fake.handle(req, res))
    await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve))
    fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`
    return fake
  }

  close(): Promise<void> {
    this.server.closeAllConnections()
    return new Promise((resolve) => this.server.close(() => resolve()))
  }

  called(method: string, path: string): Call[] {
    return this.calls.filter((c) => c.method === method && c.path === path)
  }

  live(): FakeApp[] {
    return [...this.apps.values()].filter((a) => !a.deleted)
  }

  addForeignApp(name: string, host: string): FakeApp {
    const app = this.insertApp({ name, domains: `https://${host}` })
    return app
  }

  /** Finishes every running build, then starts what the queue allows. */
  step(): boolean {
    const running = this.deployments.filter((d) => d.status === "in_progress")
    for (const d of running) this.finish(d)
    this.startQueued()
    return running.length > 0 || this.deployments.some((d) => d.status === "in_progress")
  }

  drain(): void {
    while (this.deployments.some((d) => d.status === "queued" || d.status === "in_progress")) this.step()
  }

  untilBuilding(uuid: string): void {
    for (let i = 0; i < 100; i++) {
      const d = this.deployments.find((x) => x.deployment_uuid === uuid)
      if (d?.status !== "queued") return
      this.step()
    }
  }

  private log(d: FakeDeployment, output: string, type: "stdout" | "stderr" = "stdout", hidden = false): void {
    d.logs.push({ output, type, hidden, timestamp: new Date().toISOString() })
  }

  private finish(d: FakeDeployment): void {
    const app = [...this.apps.values()].find((a) => String(a.id) === d.application_id)!
    if (this.failingCommits.has(d.commit)) {
      this.log(d, "#8 ERROR: process did not complete successfully: exit code: 1", "stderr")
      this.log(d, "Deployment failed. Removing the new version of your application.", "stderr")
      d.status = "failed"
      return
    }
    this.log(d, "docker build --network host -f /artifacts/x/Dockerfile .", "stdout", true)
    this.log(d, `Building docker image completed.\nRolling update started.`)
    this.log(d, "New container started.")
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)
    app.container = `${app.uuid}-${stamp}`
    d.status = "finished"
  }

  private queueable(d: FakeDeployment): boolean {
    const busy = this.deployments.filter((x) => x.status === "in_progress")
    return !busy.some((x) => x.application_id === d.application_id) && busy.length < this.concurrentBuilds
  }

  private startQueued(): void {
    for (const d of this.deployments.filter((x) => x.status === "queued")) {
      if (!this.queueable(d)) continue
      d.status = "in_progress"
      this.log(d, `Starting deployment of commit ${d.commit}.`)
    }
  }

  private insertApp(body: Record<string, unknown>): FakeApp {
    const app: FakeApp = {
      id: this.nextId++,
      uuid: publicId(),
      name: String(body.name),
      fqdn: typeof body.domains === "string" ? body.domains : null,
      deleted: false,
      fields: { ...body },
      envs: [],
    }
    this.apps.set(app.uuid, app)
    return app
  }

  private app(uuid: string): FakeApp {
    const app = this.apps.get(uuid)
    if (!app || app.deleted) throw new Fail(404, { message: "Application not found." })
    return app
  }

  private view(app: FakeApp): Record<string, unknown> {
    return {
      ...app.fields,
      id: app.id,
      uuid: app.uuid,
      name: app.name,
      fqdn: app.fqdn,
      status: app.container ? "running:unknown" : "exited:unhealthy",
      http_basic_auth_password: undefined,
    }
  }

  private deploymentView(d: FakeDeployment): Record<string, unknown> {
    const { logs, ...rest } = d
    return this.sensitive ? { ...rest, logs: JSON.stringify(logs) } : rest
  }

  private validateApp(body: Record<string, unknown>, allowed: string[], self?: FakeApp): void {
    const extra = Object.keys(body).filter((k) => !allowed.includes(k))
    if (extra.length) throw invalid(Object.fromEntries(extra.map((k) => [k, ["This field is not allowed."]])))
    const errors: Record<string, string[]> = {}
    if ("name" in body) {
      const name = body.name
      if (typeof name !== "string" || name.length < 3 || name.length > 255 || !NAME.test(name)) {
        errors.name = ["The name must be 3 to 255 characters of letters, numbers, spaces and -_.@/&()#,:+."]
      }
    }
    if ("ports_exposes" in body && !PORTS.test(String(body.ports_exposes))) errors.ports_exposes = ["Invalid ports."]
    if ("build_pack" in body && !BUILD_PACKS.includes(String(body.build_pack))) errors.build_pack = ["Invalid."]
    if ("base_directory" in body && !DIR.test(String(body.base_directory))) errors.base_directory = ["Invalid path."]
    if ("dockerfile_location" in body && !FILE.test(String(body.dockerfile_location))) {
      errors.dockerfile_location = ["Invalid path."]
    }
    if ("git_commit_sha" in body && !COMMIT.test(String(body.git_commit_sha))) errors.git_commit_sha = ["Invalid."]
    if ("limits_memory" in body && typeof body.limits_memory !== "string") errors.limits_memory = ["Must be a string."]
    if (typeof body.http_basic_auth_password === "string" && Buffer.byteLength(body.http_basic_auth_password) > 72) {
      errors.http_basic_auth_password = ["The password may not be greater than 72 characters."]
    }
    if ("github_app_uuid" in body && body.github_app_uuid !== this.githubAppUuid) {
      throw new Fail(404, { message: "Github App not found." })
    }
    if (Object.keys(errors).length) throw invalid(errors)
    if (typeof body.domains === "string" && body.domains) {
      const hosts = body.domains.split(",").map((u) => {
        try {
          return hostOf(u.trim())
        } catch {
          throw invalid({ domains: [`Invalid URL: ${u}`] })
        }
      })
      const conflicts = this.live()
        .filter((a) => a !== self && a.fqdn)
        .flatMap((a) =>
          a
            .fqdn!.split(",")
            .filter((u) => hosts.includes(hostOf(u.trim())))
            .map((u) => ({
              domain: hostOf(u.trim()),
              resource_name: a.name,
              resource_uuid: a.uuid,
              resource_type: "application",
            })),
        )
      for (const host of hosts.filter((h) => this.reservedHosts.has(h))) {
        conflicts.push({
          domain: host,
          resource_name: "Coolify Instance",
          resource_uuid: "",
          resource_type: "instance",
        })
      }
      if (conflicts.length && body.force_domain_override !== true) {
        throw new Fail(409, {
          message: "Domain conflicts detected. Use force_domain_override=true to proceed.",
          conflicts,
        })
      }
    }
  }

  private route(method: string, path: string, query: URLSearchParams, body: unknown, res: ServerResponse): unknown {
    const b = (body ?? {}) as Record<string, unknown>
    if (method === "GET" && path === "/api/v1/applications") return this.live().map((a) => this.view(a))
    if (method === "POST" && path === "/api/v1/applications/private-github-app") {
      this.validateApp(b, CREATE_FIELDS)
      const missing = ["project_uuid", "server_uuid", "github_app_uuid", "git_repository", "git_branch", "build_pack"]
        .filter((k) => !(k in b))
        .concat(!("environment_name" in b) && !("environment_uuid" in b) ? ["environment_name"] : [])
      if (missing.length) throw invalid(Object.fromEntries(missing.map((k) => [k, [`The ${k} field is required.`]])))
      if (b.project_uuid !== this.projectUuid) throw new Fail(404, { message: "Project not found." })
      if (b.server_uuid !== this.serverUuid) throw new Fail(404, { message: "Server not found." })
      if (b.environment_name !== this.environmentName) throw new Fail(404, { message: "Environment not found." })
      const fields = Object.fromEntries(
        Object.entries(b).filter(([k]) => !["project_uuid", "server_uuid", "environment_name", "type"].includes(k)),
      )
      const app = this.insertApp(fields)
      if (this.loseNextCreate) {
        this.loseNextCreate = false
        res.socket?.destroy()
        return undefined
      }
      res.statusCode = 201
      return { uuid: app.uuid, domains: app.fqdn }
    }
    let m = path.match(/^\/api\/v1\/applications\/([^/]+)$/)
    if (m) {
      const app = this.app(m[1]!)
      if (method === "GET") return this.view(app)
      if (method === "PATCH") {
        this.validateApp(b, COMMON_FIELDS, app)
        const { force_domain_override: _, ...fields } = b
        Object.assign(app.fields, fields)
        if (typeof b.name === "string") app.name = b.name
        if ("domains" in b) app.fqdn = typeof b.domains === "string" ? b.domains : null
        return { uuid: app.uuid }
      }
      if (method === "DELETE") {
        app.deleted = true
        for (const d of this.deployments) {
          if (d.application_id === String(app.id) && (d.status === "queued" || d.status === "in_progress")) {
            d.status = "cancelled-by-user"
            this.log(d, "Deployment cancelled: the application was deleted.", "stderr")
          }
        }
        this.startQueued()
        return { message: "Application deletion request queued." }
      }
    }
    m = path.match(/^\/api\/v1\/applications\/([^/]+)\/envs(\/bulk|\/([^/]+))?$/)
    if (m) {
      const app = this.app(m[1]!)
      if (method === "GET" && !m[2]) {
        return app.envs.map((e) => ({ ...e, value: this.sensitive ? e.value : undefined }))
      }
      if (method === "PATCH" && m[2] === "/bulk") {
        if (!Array.isArray(b.data) || b.data.length === 0) throw new Fail(400, { message: "Bulk data is required." })
        const out: Env[] = []
        for (const item of b.data as Record<string, unknown>[]) {
          if (typeof item.key !== "string" || !ENV_KEY.test(item.key)) throw invalid({ key: ["Invalid key."] })
          if (item.value !== null && item.value !== undefined && typeof item.value !== "string") {
            throw invalid({ value: ["The value field must be a string."] })
          }
          const preview = item.is_preview === true
          let env = app.envs.find((e) => e.key === item.key && e.is_preview === preview)
          if (!env) {
            env = {
              uuid: publicId(),
              key: item.key,
              value: null,
              is_preview: preview,
              is_literal: false,
              is_multiline: false,
              is_runtime: true,
              is_buildtime: true,
            }
            app.envs.push(env)
          }
          if ("value" in item) env.value = withoutEdgeLineBreaks((item.value as string | null) ?? null)
          for (const flag of ["is_literal", "is_multiline", "is_runtime", "is_buildtime"] as const) {
            if (typeof item[flag] === "boolean") env[flag] = item[flag] as boolean
          }
          out.push(env)
        }
        res.statusCode = 201
        return out
      }
      if (method === "DELETE" && m[3]) {
        const index = app.envs.findIndex((e) => e.uuid === m![3])
        if (index < 0) throw new Fail(404, { message: "Environment variable not found." })
        app.envs.splice(index, 1)
        return { message: "Environment variable deleted." }
      }
    }
    if (method === "POST" && path === "/api/v1/deploy") {
      const uuid = query.get("uuid") ?? (b.uuid as string | undefined)
      const app = uuid ? this.apps.get(uuid) : undefined
      if (!app || app.deleted) throw new Fail(404, { message: "No resources found." })
      const commit = String(app.fields.git_commit_sha ?? "HEAD")
      const queued = this.deployments.filter((d) => d.status === "queued").length
      if (queued >= this.queueLimit) {
        res.setHeader("retry-after", "60")
        throw new Fail(429, { message: "Deployment queue is full. Please wait for existing deployments to complete." })
      }
      const existing = this.deployments.find(
        (d) =>
          d.application_id === String(app.id) &&
          d.commit === commit &&
          (d.status === "queued" || d.status === "in_progress"),
      )
      if (existing && query.get("force") !== "true") {
        return {
          deployments: [
            {
              message: "Deployment already queued for this commit.",
              resource_uuid: app.uuid,
              deployment_uuid: existing.deployment_uuid,
            },
          ],
        }
      }
      const d: FakeDeployment = {
        id: this.nextId++,
        deployment_uuid: publicId(),
        application_id: String(app.id),
        server_id: this.serverId,
        status: "queued",
        commit,
        logs: [],
      }
      this.deployments.push(d)
      this.log(d, `Deployment of ${app.name} queued.`)
      if (this.queueable(d)) {
        d.status = "in_progress"
        this.log(d, `Starting deployment of commit ${commit}.`)
      }
      return {
        deployments: [
          {
            message: `Application ${app.name} deployment queued.`,
            resource_uuid: app.uuid,
            deployment_uuid: d.deployment_uuid,
          },
        ],
      }
    }
    if (method === "GET" && path === "/api/v1/deployments") {
      return this.deployments
        .filter((d) => d.status === "queued" || d.status === "in_progress")
        .map((d) => this.deploymentView(d))
    }
    m = path.match(/^\/api\/v1\/deployments\/applications\/([^/]+)$/)
    if (m && method === "GET") {
      const app = this.app(m[1]!)
      const skip = Number(query.get("skip") ?? 0)
      const take = Number(query.get("take") ?? 10)
      const all = this.deployments.filter((d) => d.application_id === String(app.id)).reverse()
      return { count: all.length, deployments: all.slice(skip, skip + take).map((d) => this.deploymentView(d)) }
    }
    m = path.match(/^\/api\/v1\/deployments\/([^/]+)(\/cancel)?$/)
    if (m) {
      const d = this.deployments.find((x) => x.deployment_uuid === m![1])
      const app = d && [...this.apps.values()].find((a) => String(a.id) === d.application_id)
      if (!d || (!m[2] && (!app || app.deleted))) throw new Fail(404, { message: "Deployment not found." })
      if (method === "GET" && !m[2]) return this.deploymentView(d)
      if (method === "POST" && m[2]) {
        if (d.status !== "queued" && d.status !== "in_progress") {
          throw new Fail(400, { message: `Deployment cannot be cancelled. Current status: ${d.status}` })
        }
        d.status = "cancelled-by-user"
        this.log(d, "Deployment cancelled by user via API.", "stderr")
        this.startQueued()
        return { message: "Deployment cancelled successfully.", deployment_uuid: d.deployment_uuid, status: d.status }
      }
    }
    throw new Fail(404, { message: "Not found." })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake")
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString("utf8")
    let body: unknown
    try {
      body = text ? JSON.parse(text) : undefined
    } catch {
      body = text
    }
    this.calls.push({ method: req.method ?? "", path: url.pathname, query: Object.fromEntries(url.searchParams), body })
    res.setHeader("content-type", "application/json")
    try {
      if (req.headers.authorization !== `Bearer ${this.token}`) throw new Fail(401, { message: "Unauthenticated." })
      const out = this.route(req.method ?? "", url.pathname, url.searchParams, body, res)
      if (res.destroyed) return
      res.end(JSON.stringify(out ?? {}))
    } catch (error) {
      if (!(error instanceof Fail)) throw error
      res.statusCode = error.status
      res.end(JSON.stringify(error.body))
    }
  }
}
