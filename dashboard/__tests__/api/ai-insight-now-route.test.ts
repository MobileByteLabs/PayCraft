/**
 * POST /api/ai/insight-now (#8): an owner/admin runs this week's AI insight early. Gated to owner/admin (it
 * spends the AI budget), forwards to the attempt-insights function with the service role, and surfaces the
 * function's own response shape/status (the weekly dedupe inside the function is the rate-limit).
 */
export {} // module scope: keep `POST` etc. out of the global test namespace (tsc --noEmit over all tests)

let membershipRole: string | null = "owner"
const maybeSingle = jest.fn(async () => ({ data: membershipRole ? { role: membershipRole } : null }))
const chain = { select: () => chain, eq: () => chain, maybeSingle } as Record<string, unknown>

jest.mock("@/lib/tenant", () => ({ requireTenant: async () => ({ tenant: { id: "t-1" }, userId: "u-1" }) }))
jest.mock("@/lib/supabase-server", () => ({ createClient: () => ({ from: () => chain }) }))

const POST = (req: Request) => require("@/app/api/ai/insight-now/route").POST(req) as Promise<Response>
const call = () => POST(new Request("http://localhost/api/ai/insight-now", { method: "POST" }))

let fetchMock: jest.Mock
beforeEach(() => {
  membershipRole = "owner"
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://localhost:54321"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "svc-role-key"
  fetchMock = jest.fn(async () => new Response(JSON.stringify({ ok: true, week: "2026-W48", due: 1, stored: 1, delivered: 1 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  }))
  ;(global as unknown as { fetch: unknown }).fetch = fetchMock
})

it("403s a non-admin and never calls the function", async () => {
  membershipRole = "viewer"
  const res = await call()
  expect(res.status).toBe(403)
  expect(fetchMock).not.toHaveBeenCalled()
})

it("owner → invokes attempt-insights for this tenant with the service role and forwards its 200 body", async () => {
  const res = await call()
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ ok: true, week: "2026-W48", stored: 1 })
  const [url, init] = fetchMock.mock.calls[0]
  expect(String(url)).toContain("/functions/v1/attempt-insights?tenant_id=t-1")
  // scope=current → the function runs THIS week so far (migration 245 on_demand), not the last complete week.
  expect(String(url)).toContain("scope=current")
  expect((init as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer svc-role-key")
})

it("forwards the function's own failure status (e.g. 503 anthropic_key_missing)", async () => {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: "anthropic_key_missing" }), {
    status: 503,
    headers: { "content-type": "application/json" },
  }))
  const res = await call()
  expect(res.status).toBe(503)
  expect(await res.json()).toMatchObject({ error: "anthropic_key_missing" })
})
