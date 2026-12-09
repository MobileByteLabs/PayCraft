/**
 * dashboard/tests/security-card.spec.ts — Settings ▸ Security as rendered (paycraft-device-identity-hardening 05,
 * RULE-DESIGN-CONFORMANCE-001 DC-3). Real counts from 242's status RPC, the older-SDK installs row, and the
 * confirm-before-enforce step ending in tenants.identity_enforcement = 'enforce' on local Supabase.
 */

import { execSync } from "child_process"
import { expect, test } from "./authed"

const TENANT = "00000000-cafe-cafe-cafe-000000000001"
const DEV_A = "00000000-cafe-cafe-cafe-0000000005e1"
const DEV_B = "00000000-cafe-cafe-cafe-0000000005e2"

const psql = (sql: string) =>
  execSync(`docker exec -i supabase_db_PayCraft psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qtA`, { input: sql })
    .toString()
    .trim()

const refusal = (dev: string, surface: string, ago: string) =>
  `('${TENANT}','system','identity.would_refuse','registered_devices:id=${dev};surface=${surface}',
    jsonb_build_object('device_id','${dev}','surface','${surface}','sdk_version',NULL), now() - interval '${ago}')`

const reset = () =>
  psql(`UPDATE tenants SET identity_enforcement = 'warn', enforce_after = NULL WHERE id = '${TENANT}';
        DELETE FROM tenant_audit_log WHERE tenant_id = '${TENANT}' AND action IN ('identity.would_refuse', 'security.identity_enforcement');
        DELETE FROM registered_devices WHERE id IN ('${DEV_A}', '${DEV_B}');`)

test.beforeAll(() => {
  reset()
  psql(`INSERT INTO registered_devices (id, email, device_token, platform, mode, is_active, tenant_id, identity_verified, sdk_version) VALUES
          ('${DEV_A}', 'sec-a@e2e.test', 'dev-token-e2e-security-aaaaaaaa', 'android', 'live', true, '${TENANT}', false, NULL),
          ('${DEV_B}', 'sec-b@e2e.test', 'dev-token-e2e-security-bbbbbbbb', 'android', 'live', true, '${TENANT}', false, NULL);
        INSERT INTO tenant_audit_log (tenant_id, actor_type, action, resource, after_jsonb, ts) VALUES
          ${refusal(DEV_A, "is_premium", "1 day")},
          ${refusal(DEV_B, "is_premium", "2 days")},
          ${refusal(DEV_A, "get_active_devices", "12 days")};`)
})

test.afterAll(reset)

test("Security card shows counts and asks before enforcing", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1400 })
  await page.goto("/settings")
  const card = page.getByTestId("security-card")
  await expect(card.getByRole("heading", { name: "Security" })).toBeVisible()

  // Counts per surface (devices collapse into one row per surface), 7 and 30 days.
  await expect(card.getByRole("row", { name: /Premium check\s+2\s+2/ })).toBeVisible()
  await expect(card.getByRole("row", { name: /Device list\s+0\s+1/ })).toBeVisible()
  await expect(card.getByText("Older SDK (no version reported)")).toBeVisible()
  await expect(card.getByTestId("security-current")).toContainText("Warn")
  await expect(card.getByRole("button", { name: "Save" })).toBeDisabled()

  // Enforce over real traffic asks first, with the real count.
  await card.getByLabel("Enforce", { exact: true }).check()
  await card.getByRole("button", { name: "Save" }).click()
  await expect(card.getByText("2 requests in the last 7 days would have been refused.")).toBeVisible()
  await card.screenshot({ path: "test-results/security-card-confirm.png" })
  await card.getByRole("button", { name: /Enforce anyway — 2 refusals/ }).click()

  await expect(card.getByTestId("security-current")).toContainText("Enforce")
  expect(psql(`SELECT identity_enforcement FROM tenants WHERE id = '${TENANT}';`)).toBe("enforce")
  expect(psql(`SELECT count(*) FROM tenant_audit_log WHERE tenant_id = '${TENANT}' AND action = 'security.identity_enforcement';`)).toBe("1")
  await card.screenshot({ path: "test-results/security-card-enforced.png" })
})
