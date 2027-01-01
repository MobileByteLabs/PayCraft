import { type SyncOnChangeDeps, syncAllToProvider } from "@/lib/sync-on-change"

// Fake supabase: the product LIST (`.select().eq().eq()`) is awaited (thenable); the per-product read-back
// (`.select("sync_state").eq("id",X).single()`) resolves that product's per-provider status.
function fakeDb(products: Array<{ id: string; sku: string }>, statusAfter: Record<string, string>, provider: string) {
  return {
    from() {
      let eqId: string | null = null
      const q: Record<string, unknown> = {}
      Object.assign(q, {
        select: () => q,
        eq: (c: string, v: string) => { if (c === "id") eqId = v; return q },
        single: () => Promise.resolve({ data: { sync_state: statusAfter[eqId as string] ? { [provider]: { status: statusAfter[eqId as string] } } : {} }, error: null }),
        then: (res: (x: unknown) => void) => res({ data: products, error: null }),
      })
      return q
    },
  } as never
}

function deps(over: Partial<SyncOnChangeDeps> = {}): { d: SyncOnChangeDeps; calls: string[] } {
  const calls: string[] = []
  const d: SyncOnChangeDeps = {
    load: (async (_db: unknown, _t: string, id: string) => ({ product: { sku: `sku-${id}`, display_name: null }, body: {} })) as unknown as SyncOnChangeDeps["load"],
    sync: (async (_db: unknown, a: { productId: string }) => { calls.push(a.productId) }) as unknown as SyncOnChangeDeps["sync"],
    ...over,
  }
  return { d, calls }
}

it("syncs every active product to the attached provider and tallies by read-back verdict", async () => {
  const db = fakeDb([{ id: "p1", sku: "a" }, { id: "p2", sku: "b" }, { id: "p3", sku: "c" }], { p1: "synced", p2: "skipped", p3: "failed" }, "google_play")
  const { d, calls } = deps()
  const r = await syncAllToProvider(db, "t1", "google_play", "run1", d)
  expect(r.products).toBe(3)
  expect(r.synced).toBe(1)
  expect(r.skipped).toBe(1)
  expect(r.failed).toBe(1)
  expect(calls.sort()).toEqual(["p1", "p2", "p3"])
})

it("an unknown provider does nothing", async () => {
  const { d, calls } = deps()
  const r = await syncAllToProvider(fakeDb([{ id: "p1", sku: "a" }], { p1: "synced" }, "nope"), "t1", "nope", "run2", d)
  expect(r.products).toBe(0)
  expect(calls).toEqual([])
  expect(r.errors[0]).toContain("unknown provider")
})

it("a throwing provider sync is counted failed, the sweep continues", async () => {
  const { d } = deps({ sync: (async () => { throw new Error("play 500") }) as unknown as SyncOnChangeDeps["sync"] })
  const r = await syncAllToProvider(fakeDb([{ id: "p1", sku: "a" }, { id: "p2", sku: "b" }], {}, "google_play"), "t1", "google_play", "run3", d)
  expect(r.failed).toBe(2)
  expect(r.errors).toHaveLength(2)
})
