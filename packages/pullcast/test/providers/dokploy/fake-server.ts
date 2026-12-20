import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { Readable } from "node:stream"

/**
 * In-memory Dokploy v0.31 REST API, modelled on what the spike observed on the-keep: one build at a time, a server-wide
 * queue visible through `deployment.queueList`, a deployment row created only when a job starts, `appName` suffixed at
 * random, symlink zips refused with a 500, a log socket that never closes on its own, and an app deleted mid-build
 * whose build still finishes into an orphan service.
 */

export const FAIL_MARKER = "pullcast-fake:fail"
export const SYMLINK_MARKER = "pullcast-fake:symlink"

interface App {
  applicationId: string
  name: string
  appName: string
  environmentId: string
  serverId?: string
  settings: Record<string, unknown>
  code?: Uint8Array
  /** Scaled to 0 by `application.stop`; the next finished build's service update scales it back up. */
  stopped?: boolean
}

interface Domain {
  domainId: string
  host: string
  port: number | null
  https: boolean
  certificateType: string
  applicationId?: string
  composeId?: string
}

interface Job {
  id: string
  state: "waiting" | "active"
  timestamp: number
  data: { applicationId: string; serverId: string | null }
  code?: Uint8Array
}

interface Row {
  deploymentId: string
  applicationId: string
  status: "running" | "done" | "error" | "cancelled"
  createdAt: string
  logPath: string
  errorMessage: string | null
}

export interface Call {
  procedure: string
  method: string
  query: Record<string, string>
  body: unknown
}

class Fail extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const required = (body: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) if (!(key in body)) throw new Fail(400, `${key}: Required`)
}

function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  const head =
    len < 126
      ? Buffer.from([0x80 | opcode, len])
      : len < 65536
        ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff])
        : Buffer.concat([
            Buffer.from([0x80 | opcode, 127]),
            Buffer.from(new BigUint64Array([BigInt(len)]).buffer).reverse(),
          ])
  return Buffer.concat([head, payload])
}

export class FakeDokploy {
  readonly apiKey = "fake-key"
  readonly projectId = "proj-pullcast"
  readonly environmentId = "env-pullcast"
  /** The name of Pullcast's project; `project.create` renames it, as if it were created then. */
  projectName = this.projectId
  readonly calls: Call[] = []
  readonly apps = new Map<string, App>()
  readonly domains: Domain[] = []
  readonly queue: Job[] = []
  readonly rows: Row[] = []
  readonly logs = new Map<string, string>()
  /** Swarm services created by builds that finished after their app was deleted. */
  readonly orphans: string[] = []
  /** Upload size Dokploy's body parser accepts before answering 413. */
  uploadLimit = Number.POSITIVE_INFINITY
  loseNextCreate = false
  /** How far Dokploy's clock is ahead of the test's. */
  clockSkewMs = 0
  /** Docker's status text for the app's container, as `docker ps` prints it. */
  containerStatus = "Up 5 seconds (healthy)"
  containerState = "running"
  /** Makes `application.delete` drop the row but leave the Swarm service running, as a failed `docker service rm` does. */
  leaveServiceOnDelete = false
  /** Swarm services whose app row is gone. */
  readonly strayServices: string[] = []
  /** Log socket handshakes: the key and serverId each one carried. */
  readonly sockets: Array<{ apiKey: string | undefined; serverId: string | null }> = []
  url = ""
  private readonly server: Server
  private readonly tails = new Map<string, Set<Socket>>()
  private seq = 0
  private lastTick = 0

  private constructor() {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        const status = error instanceof Fail ? error.status : 500
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify({ message: error instanceof Error ? error.message : String(error) }))
      })
    })
    this.server.on("upgrade", (req, socket) => this.upgrade(req, socket as Socket))
    this.server.on("connection", (socket) => socket.unref())
    this.server.unref()
    const prod = { applicationId: "app-website", name: "website", appName: "website-abcdef" }
    this.apps.set(prod.applicationId, { ...prod, environmentId: "env-prod", settings: {} })
    this.domains.push(
      {
        domainId: "dom-website",
        host: "www.example.test",
        port: 3000,
        https: true,
        certificateType: "letsencrypt",
        applicationId: prod.applicationId,
      },
      {
        domainId: "dom-stack",
        host: "stack.example.test",
        port: 80,
        https: true,
        certificateType: "letsencrypt",
        composeId: "compose-stack",
      },
    )
  }

  static async start(): Promise<FakeDokploy> {
    const fake = new FakeDokploy()
    await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve))
    fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`
    return fake
  }

  close(): Promise<void> {
    for (const set of this.tails.values()) for (const socket of set) socket.destroy()
    this.server.closeAllConnections()
    return new Promise((resolve) => this.server.close(() => resolve()))
  }

  /** Open log sockets, to check the adapter closes the ones Dokploy never closes. */
  get openSockets(): number {
    let n = 0
    for (const set of this.tails.values()) n += set.size
    return n
  }

  called(procedure: string): Call[] {
    return this.calls.filter((c) => c.procedure === procedure)
  }

  appsOf(environmentId: string): App[] {
    return [...this.apps.values()].filter((a) => a.environmentId === environmentId)
  }

  domainOf(applicationId: string): Domain | undefined {
    return this.domains.find((d) => d.applicationId === applicationId)
  }

  /** An app outside Pullcast's project that serves `host`; returns its removal. */
  addForeignApp(host: string, name = "website-staging"): () => void {
    const applicationId = this.id("foreign")
    this.apps.set(applicationId, {
      applicationId,
      name,
      appName: "website-staging-abcdef",
      environmentId: "env-prod",
      settings: {},
    })
    const domain: Domain = {
      domainId: this.id("dom"),
      host,
      port: 3000,
      https: true,
      certificateType: "letsencrypt",
      applicationId,
    }
    this.domains.push(domain)
    return () => {
      this.apps.delete(applicationId)
      this.domains.splice(this.domains.indexOf(domain), 1)
    }
  }

  /** Moves the build queue one step, one build at a time. Returns false when nothing is left to do. */
  advance(): boolean {
    const active = this.queue.find((j) => j.state === "active")
    if (active) {
      this.queue.splice(this.queue.indexOf(active), 1)
      const row = this.rows.find((r) => r.applicationId === active.data.applicationId && r.status === "running")!
      const failed = new TextDecoder().decode(active.code).includes(FAIL_MARKER)
      row.status = failed ? "error" : "done"
      const built = this.apps.get(active.data.applicationId)
      if (built && !failed) built.stopped = false
      // Dokploy writes the failure to the log; errorMessage stays null unless writing the log itself fails.
      this.appendLog(row.logPath, failed ? "\x1b[31merror: build failed\x1b[0m\n" : "Docker Deployed: done\n")
      if (!this.apps.has(active.data.applicationId)) this.orphans.push(active.data.applicationId)
      return true
    }
    const next = this.queue.filter((j) => j.state === "waiting").sort((a, b) => a.timestamp - b.timestamp)[0]
    if (!next) return false
    next.state = "active"
    next.code = this.apps.get(next.data.applicationId)?.code
    const deploymentId = this.id("dep")
    const logPath = `/etc/dokploy/logs/${next.data.applicationId}/${deploymentId}.log`
    this.logs.set(logPath, "")
    this.rows.push({
      deploymentId,
      applicationId: next.data.applicationId,
      status: "running",
      createdAt: new Date(this.tick()).toISOString(),
      logPath,
      errorMessage: null,
    })
    this.appendLog(logPath, "Initializing deployment\nBuilding ")
    this.appendLog(logPath, "image\n")
    return true
  }

  drain(): void {
    while (this.advance()) {}
  }

  /** What a Dokploy restart does: the in-memory queue is gone and running rows are marked cancelled on boot. */
  restart(): void {
    this.queue.length = 0
    for (const row of this.rows) if (row.status === "running") row.status = "cancelled"
  }

  private id(prefix: string): string {
    this.seq += 1
    return `${prefix}-${this.seq}`
  }

  /** Dokploy's clock in ms, strictly increasing so enqueue and row times never tie. */
  private tick(): number {
    this.lastTick = Math.max(Date.now() + this.clockSkewMs, this.lastTick + 1)
    return this.lastTick
  }

  private appendLog(logPath: string, text: string): void {
    this.logs.set(logPath, (this.logs.get(logPath) ?? "") + text)
    for (const socket of this.tails.get(logPath) ?? []) socket.write(frame(1, Buffer.from(text)))
  }

  private upgrade(req: IncomingMessage, socket: Socket): void {
    const url = new URL(req.url ?? "/", "http://fake")
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64")
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const logPath = url.searchParams.get("logPath") ?? ""
    const apiKey = req.headers["x-api-key"] as string | undefined
    const serverId = url.searchParams.get("serverId")
    this.sockets.push({ apiKey, serverId })
    // Without the app's serverId Dokploy tails a local file that does not exist, so nothing arrives.
    const row = this.rows.find((r) => r.logPath === logPath)
    const appServer = row ? (this.apps.get(row.applicationId)?.serverId ?? null) : null
    if (
      url.pathname !== "/listen-deployment" ||
      apiKey !== this.apiKey ||
      !this.logs.has(logPath) ||
      serverId !== appServer
    ) {
      socket.end(frame(8, Buffer.alloc(0)))
      return
    }
    const set = this.tails.get(logPath) ?? new Set()
    this.tails.set(logPath, set)
    set.add(socket)
    const content = this.logs.get(logPath)!
    if (content) socket.write(frame(1, Buffer.from(content)))
    socket.on("data", (buf: Buffer) => {
      if ((buf[0]! & 0x0f) === 8) socket.end(frame(8, Buffer.alloc(0)))
    })
    const drop = () => set.delete(socket)
    socket.on("close", drop)
    socket.on("error", drop)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake")
    const procedure = url.pathname.replace(/^\/api\//, "")
    const query = Object.fromEntries(url.searchParams)
    let body: unknown
    if (req.method === "POST") {
      const request = new Request(url, {
        method: "POST",
        headers: req.headers as Record<string, string>,
        body: Readable.toWeb(req) as ReadableStream,
        duplex: "half",
      } as RequestInit)
      if (procedure === "application.dropDeployment") {
        const form = await request.formData()
        const zip = form.get("zip")
        body = {
          applicationId: form.get("applicationId"),
          zip: zip instanceof Blob ? new Uint8Array(await zip.arrayBuffer()) : undefined,
          filename: zip instanceof File ? zip.name : undefined,
        }
      } else body = await request.json()
    }
    this.calls.push({ procedure, method: req.method ?? "GET", query, body })
    if (procedure === "application.dropDeployment" && !req.headers["content-length"])
      throw new Fail(411, "Length Required")
    if (req.headers["x-api-key"] !== this.apiKey) throw new Fail(401, "Unauthorized")
    if (procedure === "application.create" && this.loseNextCreate) {
      this.loseNextCreate = false
      this.route(procedure, query, body as Record<string, unknown>)
      req.socket.destroy()
      return
    }
    const result = this.route(procedure, query, (body ?? {}) as Record<string, unknown>)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(result === undefined ? "" : JSON.stringify(result))
  }

  private app(applicationId: unknown): App {
    const app = this.apps.get(String(applicationId))
    if (!app) throw new Fail(404, "Service not found")
    return app
  }

  private route(procedure: string, query: Record<string, string>, body: Record<string, unknown>): unknown {
    switch (procedure) {
      case "project.all":
        return [this.project(this.projectId, this.environmentId), this.project("proj-prod", "env-prod", true)]
      case "project.create":
        required(body, ["name"])
        this.projectName = String(body.name)
        return { project: { projectId: this.projectId }, environment: { environmentId: this.environmentId } }
      case "project.one":
        if (query.projectId !== this.projectId) throw new Fail(404, "Project not found")
        return this.project(this.projectId, this.environmentId)
      case "application.create": {
        required(body, ["name", "environmentId"])
        const base = String(body.appName ?? body.name)
        // Dokploy appends `-` and 6 random characters; Docker refuses service names over 63.
        if (!/^[a-zA-Z0-9._-]+$/.test(base)) throw new Fail(400, "appName: Invalid")
        if (`${base}-xxxxxx`.length > 63) throw new Fail(500, "service name must be 63 characters or fewer")
        const app: App = {
          applicationId: this.id("app"),
          name: String(body.name),
          appName: `${base}-${Math.random().toString(36).slice(2, 8).padEnd(6, "x")}`,
          environmentId: String(body.environmentId),
          ...(body.serverId ? { serverId: String(body.serverId) } : {}),
          settings: {},
        }
        this.apps.set(app.applicationId, app)
        return { ...app, settings: undefined }
      }
      case "application.one": {
        const app = this.app(query.applicationId)
        return { applicationId: app.applicationId, name: app.name, appName: app.appName, ...app.settings }
      }
      case "application.saveBuildType":
        required(body, [
          "applicationId",
          "buildType",
          "dockerfile",
          "dockerContextPath",
          "dockerBuildStage",
          "herokuVersion",
          "railpackVersion",
        ])
        if (body.buildType === "railpack" && !body.railpackVersion) throw new Fail(500, "railpack-vnull not found")
        Object.assign(this.app(body.applicationId).settings, body)
        return true
      case "application.saveEnvironment":
        required(body, ["applicationId", "env", "buildArgs", "buildSecrets", "createEnvFile"])
        Object.assign(this.app(body.applicationId).settings, body)
        return true
      case "application.update":
        Object.assign(this.app(body.applicationId).settings, body)
        return true
      case "application.delete": {
        const app = this.app(body.applicationId)
        this.apps.delete(app.applicationId)
        if (this.leaveServiceOnDelete) this.strayServices.push(app.appName)
        for (let i = this.domains.length - 1; i >= 0; i--)
          if (this.domains[i]!.applicationId === app.applicationId) this.domains.splice(i, 1)
        for (let i = this.queue.length - 1; i >= 0; i--)
          if (this.queue[i]!.data.applicationId === app.applicationId && this.queue[i]!.state === "waiting")
            this.queue.splice(i, 1)
        return true
      }
      case "application.stop":
        required(body, ["applicationId"])
        this.app(body.applicationId).stopped = true
        return {}
      case "application.cleanQueues":
        for (let i = this.queue.length - 1; i >= 0; i--)
          if (this.queue[i]!.data.applicationId === body.applicationId && this.queue[i]!.state === "waiting")
            this.queue.splice(i, 1)
        return true
      case "application.dropDeployment": {
        const app = this.app(body.applicationId)
        const zip = body.zip as Uint8Array
        if (zip.length > this.uploadLimit) throw new Fail(413, "Payload Too Large")
        if (new TextDecoder().decode(zip).includes(SYMLINK_MARKER))
          throw new Fail(500, "Dangerous node entries are not allowed: link.txt")
        app.code = zip
        this.queue.push({
          id: this.id("job"),
          state: "waiting",
          timestamp: this.tick(),
          data: { applicationId: app.applicationId, serverId: app.serverId ?? null },
        })
        return true
      }
      case "deployment.all":
        this.app(query.applicationId)
        return this.rows
          .filter((r) => r.applicationId === query.applicationId)
          .map(({ applicationId: _, ...row }) => row)
          .reverse()
      case "deployment.queueList":
        // Dokploy hides jobs of apps it can no longer resolve, such as one deleted mid-build.
        return [...this.queue]
          .reverse()
          .filter((j) => this.apps.has(j.data.applicationId))
          .map(({ code: _, ...job }) => job)
      case "deployment.readLogs": {
        const row = this.rows.find((r) => r.deploymentId === query.deploymentId)
        if (!row) throw new Fail(404, "Deployment not found")
        const tail = Number(query.tail ?? 100)
        const lines = (this.logs.get(row.logPath) ?? "").split("\n")
        const last = lines.at(-1) === "" ? lines.pop() : undefined
        return [...lines.slice(-tail), ...(last === undefined ? [] : [""])].join("\n")
      }
      case "domain.byApplicationId":
        this.app(query.applicationId)
        return this.domains.filter((d) => d.applicationId === query.applicationId)
      case "domain.byComposeId":
        return this.domains.filter((d) => d.composeId === query.composeId)
      case "domain.create": {
        required(body, ["host"])
        if (body.applicationId) this.app(body.applicationId)
        const domain = { domainId: this.id("dom"), ...body } as unknown as Domain
        this.domains.push(domain)
        return domain
      }
      case "domain.update": {
        const domain = this.domains.find((d) => d.domainId === body.domainId)
        if (!domain) throw new Fail(404, "Domain not found")
        Object.assign(domain, body)
        return true
      }
      case "domain.delete": {
        const i = this.domains.findIndex((d) => d.domainId === body.domainId)
        if (i < 0) throw new Fail(404, "Domain not found")
        this.domains.splice(i, 1)
        return true
      }
      case "docker.getContainersByAppNameMatch": {
        // Dokploy matches container names by substring. Without the app's serverId it asks the local Docker, which
        // has none of a remote app's containers.
        const wanted = query.appName ?? ""
        const found: unknown[] = []
        for (const app of this.apps.values()) {
          if (!app.appName.includes(wanted) || (app.serverId ?? undefined) !== (query.serverId ?? undefined)) continue
          if (app.stopped) continue
          const done = this.rows.filter((r) => r.applicationId === app.applicationId && r.status === "done").length
          if (done > 0)
            found.push({
              containerId: `ctr-${app.appName}-${done}`,
              name: `${app.appName}.1.task${done}`,
              state: this.containerState,
              status: this.containerStatus,
            })
        }
        for (const stray of this.strayServices)
          if (stray.includes(wanted))
            found.push({
              containerId: `ctr-${stray}`,
              name: `${stray}.1.stray`,
              state: this.containerState,
              status: "Up 1 hour",
            })
        return found
      }
      case "settings.cleanUnusedImages":
      case "settings.cleanDockerBuilder":
        return true
      default:
        throw new Fail(404, `No procedure ${procedure}`)
    }
  }

  private project(projectId: string, environmentId: string, withCompose = false) {
    return {
      projectId,
      name: projectId === this.projectId ? this.projectName : projectId,
      environments: [
        {
          environmentId,
          name: "production",
          applications: this.appsOf(environmentId).map((a) => ({
            applicationId: a.applicationId,
            name: a.name,
            appName: a.appName,
          })),
          compose: withCompose ? [{ composeId: "compose-stack", name: "stack" }] : [],
        },
      ],
    }
  }
}
