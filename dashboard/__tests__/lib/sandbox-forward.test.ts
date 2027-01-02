import { forwardSandboxEvent } from "@/lib/sandbox-forward"

describe("forwardSandboxEvent", () => {
  const realFetch = global.fetch
  afterEach(() => { global.fetch = realFetch })

  it("names the caller's app and forwards only the event's own fields", async () => {
    let sent: { url: string; init: RequestInit } | null = null
    global.fetch = jest.fn(async (url: any, init: any) => {
      sent = { url: String(url), init }
      return new Response(JSON.stringify({ status: "active" }), { status: 200 })
    }) as any
    const out = await forwardSandboxEvent(
      { action: "renew", email: "a@b.co", tenant_id: "someone-else", mode: "live", extra: 1 },
      "tenant-1",
      "Bearer pcsk_x",
    )
    expect(out).toEqual({ status: 200, body: { status: "active" } })
    expect(sent!.url).toMatch(/\/functions\/v1\/sandbox-event$/)
    expect(JSON.parse(String(sent!.init.body))).toEqual({ tenant_id: "tenant-1", action: "renew", email: "a@b.co" })
    expect((sent!.init.headers as Record<string, string>).authorization).toBe("Bearer pcsk_x")
  })

  it("refuses a body with no action without calling the function", async () => {
    global.fetch = jest.fn() as any
    expect(await forwardSandboxEvent({ email: "a@b.co" }, "tenant-1", "Bearer x")).toEqual({ status: 400, body: { error: "invalid_action" } })
    expect(global.fetch).not.toHaveBeenCalled()
  })
})
