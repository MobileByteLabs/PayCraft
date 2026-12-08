/**
 * /v1/subscribers/change-plan and /v1/subscribers/cancel (migration 237) — scope, validation, and the forward to the
 * edge function that does the provider work. The function re-verifies the key itself; here we pin that the route
 * demands subscribers:write, forwards the SAME bearer with the resolved tenant, relays the answer, and audits only
 * a success.
 */
let demanded: string[] = []
const audits: Array<{ action: string; target: string }> = []

jest.mock("@/lib/api-v1-helpers", () => ({
  withApiKey: async (_req: Request, scope: string, fn: (ctx: unknown) => Promise<Response>) => {
    demanded.push(scope)
    return fn({ tenantId: "t-1", keyId: "k-1" })
  },
}))
jest.mock("@/lib/api-key-auth", () => ({
  auditApiAction: jest.fn(async (_ctx: unknown, action: string, target: string) => {
    audits.push({ action, target })
  }),
}))

import { POST as changePlan } from "@/app/api/v1/subscribers/change-plan/route"
import { POST as cancel } from "@/app/api/v1/subscribers/cancel/route"

const fetchMock = jest.fn()
const realFetch = global.fetch
beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co/"
  global.fetch = fetchMock as unknown as typeof fetch
})
afterAll(() => {
  global.fetch = realFetch
})
beforeEach(() => {
  demanded = []
  audits.length = 0
  fetchMock.mockReset()
})

const req = (path: string, body: unknown) =>
  new Request(`https://paycraft.test/api/v1/subscribers/${path}`, {
    method: "POST",
    headers: { authorization: "Bearer pcsk_server" },
    body: JSON.stringify(body),
  })
const upstream = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))

describe("POST /v1/subscribers/change-plan", () => {
  it("demands subscribers:write and forwards the same bearer + resolved tenant to subscription-change", async () => {
    upstream(200, { plan: "soreelx-pro-monthly", effective: "now" })
    const res = await changePlan(req("change-plan", { email: " Buyer@x.test ", plan: " soreelx-pro-monthly ", mode: "test" }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ plan: "soreelx-pro-monthly", effective: "now" })
    expect(demanded).toEqual(["subscribers:write"])
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://proj.supabase.co/functions/v1/subscription-change")
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer pcsk_server")
    expect(JSON.parse(init.body as string)).toEqual({ email: "Buyer@x.test", mode: "test", tenant_id: "t-1", plan: "soreelx-pro-monthly" })
    expect(audits).toEqual([{ action: "subscriber.change_plan", target: "subscriber:test:buyer@x.test→soreelx-pro-monthly" }])
  })

  it("defaults mode to live", async () => {
    upstream(200, { plan: "p", effective: "now" })
    await changePlan(req("change-plan", { email: "b@x.test", plan: "p" }))
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).mode).toBe("live")
  })

  it.each([
    [{ plan: "p" }, "invalid_email"],
    [{ email: "b@x.test" }, "invalid_plan"],
    [{ email: "b@x.test", plan: "  " }, "invalid_plan"],
    [{ email: "b@x.test", plan: "p", mode: "prod" }, "invalid_mode"],
  ])("refuses %j with 400 %s and never calls the function", async (body, error) => {
    const res = await changePlan(req("change-plan", body))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe(error)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("relays the function's refusal (status + body) and does not audit it", async () => {
    upstream(409, { error: "same_plan" })
    const res = await changePlan(req("change-plan", { email: "b@x.test", plan: "p" }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "same_plan" })
    expect(audits).toEqual([])
  })

  it("answers 502 when the function is unreachable", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network"))
    const res = await changePlan(req("change-plan", { email: "b@x.test", plan: "p" }))
    expect(res.status).toBe(502)
    expect(audits).toEqual([])
  })
})

describe("POST /v1/subscribers/cancel", () => {
  it("demands subscribers:write, forwards to subscription-cancel without a plan, audits the cancel", async () => {
    upstream(200, { cancelled: true, ends_at: "2027-01-07T00:00:00Z" })
    const res = await cancel(req("cancel", { email: "b@x.test", mode: "test" }))
    expect(res.status).toBe(200)
    expect(demanded).toEqual(["subscribers:write"])
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://proj.supabase.co/functions/v1/subscription-cancel")
    expect(JSON.parse(init.body as string)).toEqual({ email: "b@x.test", mode: "test", tenant_id: "t-1" })
    expect(audits).toEqual([{ action: "subscriber.cancel", target: "subscriber:test:b@x.test" }])
  })

  it("refuses a missing email", async () => {
    const res = await cancel(req("cancel", { mode: "test" }))
    expect(res.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
