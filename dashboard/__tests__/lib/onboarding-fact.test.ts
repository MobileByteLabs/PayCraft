import { type StepWrite, verifyStepFact } from "@/lib/onboarding-state"

// Fake supabase: from("tenant_providers").select().eq().eq().limit() is awaited (thenable) and
// resolves {data, error}. All chain methods return the same thenable so the shape doesn't matter.
function fakeDb(result: { data: unknown[] | null; error: unknown }) {
  const q: Record<string, unknown> = {}
  Object.assign(q, {
    select: () => q,
    eq: () => q,
    limit: () => q,
    then: (res: (x: unknown) => void) => res(result),
  })
  return { from: () => q } as never
}

const A2_PASS: StepWrite = { scope: "app", tenant_id: "t1", step_id: "A2", status: "passed", evidence: {} }

it("A2 passed with no active provider → provider_not_connected", async () => {
  expect(await verifyStepFact(fakeDb({ data: [], error: null }), A2_PASS)).toBe("provider_not_connected")
})

it("A2 passed with an active provider → allowed (null)", async () => {
  expect(await verifyStepFact(fakeDb({ data: [{ provider: "stripe" }], error: null }), A2_PASS)).toBeNull()
})

it("A2 passed but the probe errors → fail closed (provider_check_failed)", async () => {
  expect(await verifyStepFact(fakeDb({ data: null, error: { message: "boom" } }), A2_PASS)).toBe("provider_check_failed")
})

it("A2 blocked (a skip) is never gated → null, and never probes", async () => {
  const probed = { hit: false }
  const db = { from: () => { probed.hit = true; return {} } } as never
  const r = await verifyStepFact(db, { scope: "app", tenant_id: "t1", step_id: "A2", status: "blocked", blocked_reason: "pending-provider-credential" })
  expect(r).toBeNull()
  expect(probed.hit).toBe(false)
})

it("a non-A2 step passed is not gated → null", async () => {
  const db = { from: () => { throw new Error("should not query") } } as never
  expect(await verifyStepFact(db, { scope: "app", tenant_id: "t1", step_id: "A4", status: "passed", evidence: {} })).toBeNull()
})

it("customer scope is not gated → null", async () => {
  const db = { from: () => { throw new Error("should not query") } } as never
  expect(await verifyStepFact(db, { scope: "customer", tenant_id: null, step_id: "A2", status: "passed", evidence: {} })).toBeNull()
})
