/**
 * /v1/balances and /v1/balances/claim — the app's SERVER reads and claims a buyer's consumable balance by
 * email (migration 259). The rules live in the database functions; these tests pin what the routes add:
 * the scope each needs, input refusal before any database call, and how each answer is shaped.
 */
const rpc = jest.fn()
const audit = jest.fn()
let scopeAsked: string | null = null

jest.mock("@/lib/api-v1-helpers", () => ({
  withApiKey: (_req: Request, scope: string, fn: (ctx: unknown) => Promise<Response>) => {
    scopeAsked = scope
    return fn({ tenantId: "t1", admin: { rpc } })
  },
}))
jest.mock("@/lib/api-key-auth", () => ({ auditApiAction: (...a: unknown[]) => audit(...a) }))
jest.mock("@/lib/api-security", () => ({ queryFailed: () => new Response("{}", { status: 500 }) }))

import { GET } from "@/app/api/v1/balances/route"
import { POST } from "@/app/api/v1/balances/claim/route"

const post = (body: unknown) => POST(new Request("https://x/api/v1/balances/claim", { method: "POST", body: JSON.stringify(body) }))

beforeEach(() => {
  rpc.mockReset()
  audit.mockReset()
  scopeAsked = null
})

test("GET needs balances:read, is strict by mode, and can filter one sku", async () => {
  rpc.mockResolvedValue({ data: [{ sku: "credits", balance: 10 }, { sku: "gems", balance: -5 }], error: null })
  const res = await GET(new Request("https://x/api/v1/balances?email=A%40B.co&mode=test&sku=gems"))
  expect(scopeAsked).toBe("balances:read")
  expect(rpc).toHaveBeenCalledWith("entitlement_balance_server_get", { p_tenant_id: "t1", p_email: "a@b.co", p_mode: "test" })
  expect(await res.json()).toEqual({ email: "a@b.co", mode: "test", balances: [{ sku: "gems", balance: -5 }] })
})

test("GET refuses a bad email or mode before touching the database", async () => {
  expect((await GET(new Request("https://x/api/v1/balances?email=nope"))).status).toBe(400)
  expect((await GET(new Request("https://x/api/v1/balances?email=a%40b.co&mode=prod"))).status).toBe(400)
  expect(rpc).not.toHaveBeenCalled()
})

test("claim needs balances:write, defaults to live and to everything available, and is audited", async () => {
  rpc.mockResolvedValue({ data: { claimed: 10, balance: 0, duplicate: false }, error: null })
  const res = await post({ email: "a@b.co", sku: "credits", idempotency_key: "order-1" })
  expect(scopeAsked).toBe("balances:write")
  expect(rpc).toHaveBeenCalledWith("entitlement_balance_server_claim", {
    p_tenant_id: "t1", p_email: "a@b.co", p_sku: "credits", p_quantity: null, p_idempotency_key: "order-1", p_mode: "live",
  })
  expect(await res.json()).toEqual({ claimed: 10, balance: 0, duplicate: false })
  expect(audit).toHaveBeenCalledTimes(1)
})

test("a repeat of the same key claims nothing, says so, and is not audited", async () => {
  rpc.mockResolvedValue({ data: { claimed: 0, balance: 0, duplicate: true, previously_claimed: 10 }, error: null })
  const res = await post({ email: "a@b.co", sku: "credits", idempotency_key: "order-1", mode: "test" })
  expect(await res.json()).toEqual({ claimed: 0, balance: 0, duplicate: true, previously_claimed: 10 })
  expect(audit).not.toHaveBeenCalled()
})

test("asking for more than the buyer has is a 409 that reports the balance", async () => {
  rpc.mockResolvedValue({ data: { claimed: 0, balance: 3, duplicate: false, insufficient: true }, error: null })
  const res = await post({ email: "a@b.co", sku: "credits", idempotency_key: "k", quantity: 5 })
  expect(res.status).toBe(409)
  expect(await res.json()).toEqual({ error: "insufficient_balance", balance: 3 })
})

test("claim refuses bad input before touching the database", async () => {
  for (const body of [
    { sku: "credits", idempotency_key: "k" },
    { email: "a@b.co", idempotency_key: "k" },
    { email: "a@b.co", sku: "credits" },
    { email: "a@b.co", sku: "credits", idempotency_key: "k", quantity: 0 },
    { email: "a@b.co", sku: "credits", idempotency_key: "k", quantity: 1.5 },
    { email: "a@b.co", sku: "credits", idempotency_key: "k", mode: "prod" },
  ]) expect((await post(body)).status).toBe(400)
  expect(rpc).not.toHaveBeenCalled()
})
