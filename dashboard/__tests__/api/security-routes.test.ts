/**
 * Settings ▸ Security (paycraft-device-identity-hardening 05): the cookie route /api/settings/security, the
 * Management API route /api/v1/security and the identity_enforcement field of /v1/readiness. All read 242's
 * tenant_identity_enforcement_status and write through 239's tenant_identity_enforcement_save; enforcing over
 * would-refuse traffic needs the 7-day count echoed back (409 confirm_would_refuse).
 */
type RpcResult = { data?: unknown; error?: { code?: string; message: string } | null }
let calls: Array<{ name: string; args: Record<string, unknown> }> = []
let fixtures: Record<string, RpcResult> = {}
const rpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
  calls.push({ name, args })
  const f = fixtures[name] ?? { data: null }
  return { data: f.data ?? null, error: f.error ?? null }
})

// Table reads (readiness' tenant_products sync-gate scan, migration 234). Keyed by table; defaults to empty.
let tableFixtures: Record<string, RpcResult> = {}
const from = jest.fn((table: string) => ({
  select: () => ({
    eq: async () => {
      const f = tableFixtures[table] ?? { data: [] }
      return { data: f.data ?? [], error: f.error ?? null }
    },
  }),
}))

let demanded: string[] = []
const audits: Array<{ action: string; target: string; after?: Record<string, unknown> }> = []

jest.mock("@/lib/tenant", () => ({
  requireTenant: async () => ({ tenant: { id: "t-1" }, userId: "u-1" }),
}))
jest.mock("@/lib/supabase-server", () => ({ createClient: () => ({ rpc }) }))
jest.mock("@/lib/api-v1-helpers", () => ({
  withApiKey: async (_req: Request, scope: string, fn: (ctx: unknown) => Promise<Response>) => {
    demanded.push(scope)
    return fn({ tenantId: "t-1", keyId: "k-1", admin: { rpc, from } })
  },
}))
jest.mock("@/lib/api-key-auth", () => ({
  requireApiKey: async (_req: Request, scope: string) => {
    demanded.push(scope)
    return { tenantId: "t-1", keyId: "k-1", admin: { rpc, from } }
  },
  requestedTenant: () => null,
  isFailure: () => false,
  auditApiAction: jest.fn(async (_ctx: unknown, action: string, target: string, after?: Record<string, unknown>) => {
    audits.push({ action, target, after })
  }),
}))

// Required lazily so each route's block can go green on its own.
const settingsGET = () => require("@/app/api/settings/security/route").GET() as Promise<Response>
const settingsPUT = (r: Request) => require("@/app/api/settings/security/route").PUT(r) as Promise<Response>

const STATUS = (over: Record<string, unknown> = {}) => ({
  mode: "warn",
  effective_mode: "warn",
  enforce_after: null,
  can_edit: true,
  would_refuse_7d: 4,
  would_refuse: [{ surface: "is_premium", d7: 4, d30: 9 }],
  installs: [{ sdk_version: null, verified: 0, unverified: 12 }],
  ...over,
})
const PAST = new Date(Date.now() - 86_400_000).toISOString()

beforeEach(() => {
  calls = []
  demanded = []
  audits.length = 0
  fixtures = { tenant_identity_enforcement_status: { data: STATUS() } }
  tableFixtures = {}
})

const named = (n: string) => calls.filter((c) => c.name === n)
const put = (url: string, body: unknown) =>
  new Request(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
const settingsReq = (body: unknown) => put("https://paycraft.test/api/settings/security", body) as never

describe("/api/settings/security", () => {
  it("GET relays the status for the session's tenant", async () => {
    const res = await settingsGET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(STATUS())
    expect(calls).toEqual([{ name: "tenant_identity_enforcement_status", args: { p_tenant_id: "t-1" } }])
  })

  it("GET maps a 42501 to 403 forbidden", async () => {
    fixtures.tenant_identity_enforcement_status = { error: { code: "42501", message: "forbidden" } }
    const res = await settingsGET()
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: "forbidden" })
  })

  it("PUT refuses an unknown mode with 400 and never saves", async () => {
    const res = await settingsPUT(settingsReq({ mode: "bad" }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "unknown_mode" })
    expect(named("tenant_identity_enforcement_save")).toHaveLength(0)
  })

  it("PUT warn + a past enforce_after without confirm is 409 (a past date = enforce now)", async () => {
    const res = await settingsPUT(settingsReq({ mode: "warn", enforce_after: PAST }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "confirm_would_refuse", would_refuse_7d: 4 })
    expect(named("tenant_identity_enforcement_save")).toHaveLength(0)
  })

  it("PUT enforce without confirm is 409 with the count", async () => {
    const res = await settingsPUT(settingsReq({ mode: "enforce" }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "confirm_would_refuse", would_refuse_7d: 4 })
  })

  it("PUT enforce with the matching confirm saves, audits once and returns the fresh status", async () => {
    const res = await settingsPUT(settingsReq({ mode: "enforce", confirm_would_refuse: 4 }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(STATUS())
    const saves = named("tenant_identity_enforcement_save")
    expect(saves).toEqual([
      { name: "tenant_identity_enforcement_save", args: { p_tenant_id: "t-1", p_mode: "enforce", p_enforce_after: null } },
    ])
    const audit = named("audit_log_emit")
    expect(audit).toHaveLength(1)
    expect(audit[0].args).toMatchObject({
      p_tenant_id: "t-1",
      p_actor_user_id: "u-1",
      p_actor_type: "user",
      p_action: "security.identity_enforcement",
      p_resource: "tenants:id=t-1",
      p_before: { mode: "warn", enforce_after: null },
      p_after: { mode: "enforce", enforce_after: null, would_refuse_7d: 4 },
    })
  })

  it("PUT maps the save RPC's 22023 code to 400 with that code", async () => {
    fixtures.tenant_identity_enforcement_save = { error: { code: "22023", message: "enforce_after_requires_warn" } }
    const res = await settingsPUT(settingsReq({ mode: "off" }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "enforce_after_requires_warn" })
    expect(named("audit_log_emit")).toHaveLength(0)
  })

  it("PUT maps a 42501 save to 403 forbidden and writes no audit row", async () => {
    fixtures.tenant_identity_enforcement_save = { error: { code: "42501", message: "forbidden" } }
    const res = await settingsPUT(settingsReq({ mode: "off" }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: "forbidden" })
    expect(named("audit_log_emit")).toHaveLength(0)
  })

  it("PUT warn → off needs no confirm", async () => {
    const res = await settingsPUT(settingsReq({ mode: "off" }))
    expect(res.status).toBe(200)
    expect(named("tenant_identity_enforcement_save")[0].args).toMatchObject({ p_mode: "off" })
  })
})

const v1GET = () => require("@/app/api/v1/security/route").GET(new Request("https://paycraft.test/api/v1/security")) as Promise<Response>
const v1PUT = (body: unknown) =>
  require("@/app/api/v1/security/route").PUT(put("https://paycraft.test/api/v1/security", body)) as Promise<Response>

describe("/api/v1/security", () => {
  it("GET demands security:read and reads the key's tenant", async () => {
    const res = await v1GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(STATUS())
    expect(demanded).toEqual(["security:read"])
    expect(calls).toEqual([{ name: "tenant_identity_enforcement_status", args: { p_tenant_id: "t-1" } }])
  })

  it("GET maps a status RPC failure to query_failed 500", async () => {
    fixtures.tenant_identity_enforcement_status = { error: { code: "XX000", message: "boom" } }
    const res = await v1GET()
    expect(res.status).toBe(500)
    expect(((await res.json()) as { error: string }).error).toBe("query_failed")
  })

  it("PUT demands security:write and refuses enforce without confirm (409, no save)", async () => {
    const res = await v1PUT({ mode: "enforce" })
    expect(demanded).toEqual(["security:write"])
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: "confirm_would_refuse", would_refuse_7d: 4 })
    expect(named("tenant_identity_enforcement_save")).toHaveLength(0)
    expect(audits).toEqual([])
  })

  it("PUT refuses a bad mode with 400", async () => {
    const res = await v1PUT({ mode: "strict" })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "unknown_mode" })
  })

  it("PUT with the matching confirm saves and audits once", async () => {
    const res = await v1PUT({ mode: "enforce", confirm_would_refuse: 4 })
    expect(res.status).toBe(200)
    expect(named("tenant_identity_enforcement_save")[0].args).toEqual({ p_tenant_id: "t-1", p_mode: "enforce", p_enforce_after: null })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ action: "security.identity_enforcement", target: "tenants:id=t-1" })
    expect(audits[0].after).toMatchObject({ mode: "enforce", before: { mode: "warn", enforce_after: null }, would_refuse_7d: 4 })
  })

  it("PUT: a save error never audits (22023 → 400 code, other → 500)", async () => {
    fixtures.tenant_identity_enforcement_save = { error: { code: "22023", message: "unknown_tenant" } }
    let res = await v1PUT({ mode: "off" })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "unknown_tenant" })
    fixtures.tenant_identity_enforcement_save = { error: { code: "XX000", message: "boom" } }
    res = await v1PUT({ mode: "off" })
    expect(res.status).toBe(500)
    expect(audits).toEqual([])
  })
})

const readinessGET = () =>
  require("@/app/api/v1/readiness/route").GET(new Request("https://paycraft.test/api/v1/readiness")) as Promise<Response>

describe("/api/v1/readiness identity_enforcement (AC-11)", () => {
  beforeEach(() => {
    fixtures.tenant_providers_mode_readiness = { data: [] }
    fixtures.tenant_paywall_coverage = { data: [] }
    fixtures.tenant_identity_enforcement_status = { data: STATUS({ would_refuse_7d: 3 }) }
  })

  it("reports mode, effective mode, enforce_after and the 7-day would-refuse count", async () => {
    const res = await readinessGET()
    expect(res.status).toBe(200)
    const body = (await res.json()) as { identity_enforcement: Record<string, unknown> }
    expect(body.identity_enforcement).toEqual({ mode: "warn", effective_mode: "warn", enforce_after: null, would_refuse_7d: 3 })
    expect(named("tenant_identity_enforcement_status")[0].args).toEqual({ p_tenant_id: "t-1" })
  })

  it("a status RPC error is query_failed 500", async () => {
    fixtures.tenant_identity_enforcement_status = { error: { code: "XX000", message: "boom" } }
    const res = await readinessGET()
    expect(res.status).toBe(500)
    expect(((await res.json()) as { error: string }).error).toBe("query_failed")
  })
})
