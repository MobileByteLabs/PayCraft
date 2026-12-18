import { reconcile, type ReconcileDeps } from "@/lib/sync-reconcile"

// Minimal supabase chain fake: the list query ends at .limit(); the per-product read-back ends at
// .eq("id", X).single(). One object serves both by remembering the last eq("id", …).
function fakeDb(candidates: Array<{ id: string; tenant_id: string; sku: string; display_name: string | null }>, statusAfter: Record<string, string>) {
  return {
    from() {
      const q: Record<string, unknown> = {}
      let eqId: string | null = null
      Object.assign(q, {
        select: () => q,
        in: () => q,
        eq: (col: string, val: string) => { if (col === "id") eqId = val; return q },
        or: () => q,
        order: () => q,
        limit: () => Promise.resolve({ data: candidates, error: null }),
        single: () => Promise.resolve({ data: { sync_status: statusAfter[eqId as string] ?? "failed" }, error: null }),
      })
      return q
    },
  } as never
}

const prod = (id: string, over = {}) => ({ id, tenant_id: "t1", sku: `sku-${id}`, display_name: null, ...over })

function deps(over: Partial<ReconcileDeps> = {}): { d: ReconcileDeps; syncCalls: string[] } {
  const syncCalls: string[] = []
  const d: ReconcileDeps = {
    now: () => Date.parse("2026-12-18T00:00:00Z"),
    load: (async (_db: unknown, _t: string, id: string) => ({ product: { sku: `sku-${id}`, display_name: null }, body: {} })) as unknown as ReconcileDeps["load"],
    sync: (async (_db: unknown, args: { productId: string }) => { syncCalls.push(args.productId) }) as unknown as ReconcileDeps["sync"],
    ...over,
  }
  return { d, syncCalls }
}

it("re-syncs each unsynced product and tallies by the status it reads back", async () => {
  const db = fakeDb([prod("p1"), prod("p2")], { p1: "synced", p2: "failed" })
  const { d, syncCalls } = deps()
  const r = await reconcile(db, { runId: "run1" }, d)
  expect(r.picked).toBe(2)
  expect(r.reconciled).toBe(1)   // p1 read back synced
  expect(r.still_unsynced).toBe(1) // p2 still failed → surfaced, not counted as success
  expect(r.errors).toEqual([])
  expect(syncCalls.sort()).toEqual(["p1", "p2"])
})

it("is a no-op shape when nothing is unsynced", async () => {
  const { d } = deps()
  const r = await reconcile(fakeDb([], {}), { runId: "run2" }, d)
  expect(r).toEqual({ picked: 0, reconciled: 0, still_unsynced: 0, errors: [] })
})

it("a vanished product row is an error, not a sync call", async () => {
  const { d, syncCalls } = deps({ load: (async () => null) as ReconcileDeps["load"] })
  const r = await reconcile(fakeDb([prod("p1")], { p1: "synced" }), { runId: "run3" }, d)
  expect(syncCalls).toEqual([])
  expect(r.reconciled).toBe(0)
  expect(r.errors[0]).toContain("vanished")
})

it("a provider sync that throws is recorded, the pass continues", async () => {
  const { d } = deps({ sync: (async () => { throw new Error("stripe 503") }) as unknown as ReconcileDeps["sync"] })
  const r = await reconcile(fakeDb([prod("p1"), prod("p2")], { p1: "synced", p2: "synced" }), { runId: "run4" }, d)
  expect(r.reconciled).toBe(0)
  expect(r.errors).toHaveLength(2)
  expect(r.errors[0]).toContain("stripe 503")
})
