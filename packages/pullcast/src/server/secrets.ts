import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_FILE = "secret.key"
const KEY_CHECK = "pullcast-key-check-v1"
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

export type KeySource = "env" | "file" | "generated"

function decodeKey(text: string, origin: string): Buffer {
  const trimmed = text.trim()
  const key = BASE64.test(trimmed) ? Buffer.from(trimmed, "base64") : Buffer.alloc(0)
  if (key.length !== KEY_BYTES) throw new Error(`${origin} must be ${KEY_BYTES} bytes encoded as base64`)
  return key
}

export function hasEncryptedData(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM meta WHERE key = 'key_check'").get() !== undefined
}

export function loadSecretKey(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  canGenerate = true,
): { key: Buffer; source: KeySource } {
  const fromEnv = env.PULLCAST_SECRET_KEY
  if (fromEnv !== undefined) return { key: decodeKey(fromEnv, "PULLCAST_SECRET_KEY"), source: "env" }

  const path = join(dataDir, KEY_FILE)
  let mode: number | undefined
  try {
    mode = statSync(path).mode
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  if (mode !== undefined) {
    if ((mode & 0o077) !== 0) throw new Error(`${path} must not be readable by group or others (chmod 600)`)
    return { key: decodeKey(readFileSync(path, "utf8"), path), source: "file" }
  }
  if (!canGenerate) {
    throw new Error(
      `no secret key found (${path} or PULLCAST_SECRET_KEY) but the database holds encrypted data; restore the original key`,
    )
  }
  const key = randomBytes(KEY_BYTES)
  writeFileSync(path, `${key.toString("base64")}\n`, { mode: 0o600, flag: "wx" })
  return { key, source: "generated" }
}

function seal(key: Buffer, plaintext: string, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(Buffer.from(aad))
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

function open(key: Buffer, sealed: Uint8Array, aad: string): string {
  const buf = Buffer.from(sealed)
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
  decipher.setAAD(Buffer.from(aad))
  decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
  return Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8")
}

const aadFor = (scope: string, name: string) => JSON.stringify([scope, name])

export interface SecretStore {
  get(scope: string, name: string): string | undefined
  set(scope: string, name: string, value: string): void
  delete(scope: string, name: string): boolean
  /** Names stored under a scope; never their values. */
  names(scope: string): string[]
}

export function createSecretStore(db: DatabaseSync, key: Buffer, now: () => number = Date.now): SecretStore {
  if (key.length !== KEY_BYTES) throw new Error(`secret key must be ${KEY_BYTES} bytes`)
  const check = db.prepare("SELECT value FROM meta WHERE key = 'key_check'").get() as { value: Uint8Array } | undefined
  if (check) {
    let ok = false
    try {
      ok = open(key, check.value, "meta:key_check") === KEY_CHECK
    } catch {}
    if (!ok) throw new Error("secret key does not match the key this database was encrypted with")
  } else {
    db.prepare("INSERT INTO meta (key, value) VALUES ('key_check', ?)").run(seal(key, KEY_CHECK, "meta:key_check"))
  }

  const select = db.prepare("SELECT value FROM secrets WHERE scope = ? AND name = ?")
  const upsert = db.prepare(
    `INSERT INTO secrets (scope, name, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (scope, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
  const remove = db.prepare("DELETE FROM secrets WHERE scope = ? AND name = ?")
  const list = db.prepare("SELECT name FROM secrets WHERE scope = ? ORDER BY name")

  return {
    get(scope, name) {
      const row = select.get(scope, name) as { value: Uint8Array } | undefined
      return row ? open(key, row.value, aadFor(scope, name)) : undefined
    },
    set(scope, name, value) {
      upsert.run(scope, name, seal(key, value, aadFor(scope, name)), now())
    },
    delete(scope, name) {
      return Number(remove.run(scope, name).changes) > 0
    },
    names(scope) {
      return (list.all(scope) as { name: string }[]).map((r) => r.name)
    },
  }
}
