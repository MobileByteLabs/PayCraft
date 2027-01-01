/** @jest-environment node */
import { classifyProvider, rollupSyncStatus } from "@/lib/stripe-route-helper"

// A store that is on but has no bundle id / package name must never read as a clean sync.
test("a connected store with no bundle id is a failure, a store that is not connected is a skip", () => {
  const missing = classifyProvider({ error: "App Store is on for this app but has no bundle_id — add it on Providers ▸ App Store" })
  expect(missing.status).toBe("failed")
  expect(rollupSyncStatus(["ok", missing.status])).toBe("failed")
  expect(classifyProvider({ error: "App Store is not connected for this tenant" }).status).toBe("skipped")
})
