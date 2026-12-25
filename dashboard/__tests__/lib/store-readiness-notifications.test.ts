import { playNotifications } from "@/lib/store-readiness"

describe("playNotifications", () => {
  it("is received once any notification has arrived", () => {
    expect(playNotifications("2026-12-26T00:00:00Z")).toEqual({ received: true, last_received_at: "2026-12-26T00:00:00Z" })
  })

  it("never received: says so and tells a person how to switch it on and prove it", () => {
    const n = playNotifications(null)
    expect(n.received).toBe(false)
    expect(n.manual_steps?.at(-1)).toContain("Send test notification")
  })
})
