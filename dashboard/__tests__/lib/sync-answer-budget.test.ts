/** @jest-environment node */
import { syncProductByIdWithin } from "@/lib/stripe-route-helper"

// A supabase stub whose product lookup answers after [ms] with "no such product" (→ null from the sync).
const stub = (ms: number) => ({
  from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ single: () => new Promise((r) => setTimeout(() => r({ data: null, error: null }), ms)) }) }) }) }),
}) as never

test("a sync that finishes inside the budget answers with its own result", async () => {
  const kept: Promise<unknown>[] = []
  expect(await syncProductByIdWithin(stub(5), "t", "p", {}, (w) => kept.push(w), 200)).toBeNull()
  expect(kept).toHaveLength(0)
})

test("a sync that outlives the budget answers 'syncing' and is kept running", async () => {
  const kept: Promise<unknown>[] = []
  const answer = await syncProductByIdWithin(stub(150), "t", "p", {}, (w) => kept.push(w), 20)
  expect(answer).toMatchObject({ status: "syncing" })
  expect(kept).toHaveLength(1)
  // The work itself still completes.
  expect(await kept[0]).toBeNull()
})
