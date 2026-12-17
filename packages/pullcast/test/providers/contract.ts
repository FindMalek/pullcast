import assert from "node:assert/strict"
import { test } from "node:test"
import { type AppSpec, type ProviderAdapter, TERMINAL_STATES } from "../../src/providers/types.ts"

export interface ContractHarness {
  adapter: ProviderAdapter
  /** Waits until the provider has finished every submitted build (polls a real provider, drains a fake). */
  settle(): Promise<void>
  /** A zip that builds into an app answering on `spec.port`. */
  archive: Uint8Array
  spec(overrides?: Partial<AppSpec>): AppSpec
}

/** The behaviour every adapter must have. Run it against a fake in CI and against real providers on dispatch. */
export function providerContract(name: string, make: () => Promise<ContractHarness>): void {
  test(`${name}: ensureApp is idempotent by name`, async () => {
    const h = await make()
    const first = await h.adapter.ensureApp(h.spec())
    const again = await h.adapter.ensureApp(h.spec({ port: 4000 }))
    assert.equal(again.id, first.id)
    assert.equal((await h.adapter.list(h.spec())).filter((r) => r.name === first.name).length, 1)
    await h.adapter.teardown(first)
  })

  test(`${name}: a retry after a lost create response finds the app instead of duplicating it`, async () => {
    const h = await make()
    const created = await h.adapter.ensureApp(h.spec())
    // the caller crashed before persisting `created`; the retry only knows the spec
    const retried = await h.adapter.ensureApp(h.spec())
    assert.equal(retried.id, created.id)
    await h.adapter.teardown(retried)
  })

  test(`${name}: deploy reaches a terminal state for the submitted sha`, async () => {
    const h = await make()
    const app = await h.adapter.ensureApp(h.spec())
    const deploy = await h.adapter.deploy(app, { sha: "a".repeat(40), archive: h.archive })
    await h.settle()
    const status = await h.adapter.status(deploy)
    assert.ok(TERMINAL_STATES.has(status.state), `state ${status.state} is not terminal`)
    assert.equal(status.state, "ready")
    await h.adapter.teardown(app)
  })

  test(`${name}: list only returns apps of the asking instance`, async () => {
    const h = await make()
    const mine = await h.adapter.ensureApp(h.spec())
    const theirs = await h.adapter.ensureApp(h.spec({ instance: "zzzzzz" }))
    const listed = await h.adapter.list(h.spec())
    assert.ok(listed.some((r) => r.id === mine.id))
    assert.ok(!listed.some((r) => r.id === theirs.id))
    await h.adapter.teardown(mine)
    await h.adapter.teardown(theirs)
  })

  test(`${name}: teardown removes the app from list`, async () => {
    const h = await make()
    const app = await h.adapter.ensureApp(h.spec())
    await h.adapter.teardown(app)
    assert.ok(!(await h.adapter.list(h.spec())).some((r) => r.id === app.id))
  })
}
