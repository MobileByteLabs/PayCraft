// Every request header the SDK sends (PayCraftContract.headers, shared by the KMP and web SDKs) must be allowed by the
// CORS preflight answer, or browsers refuse every edge-function call from a web bundle. x-paycraft-sdk was added in 3.1.0
// (paycraft-device-identity-hardening 03); without it in the allow list every browser call would fail its preflight.
// Run: CONFIG_SKIP_SERVE=1 deno test -A supabase/functions/__tests__/cors-headers.test.ts
import { assert } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { CORS_HEADERS, preflight } from "../_shared/cors.ts";

const SDK_HEADERS = ["authorization", "apikey", "content-type", "x-paycraft-mode", "x-paycraft-platform", "x-paycraft-sdk"];

Deno.test("every SDK request header is allowed by CORS", () => {
  const allowed = CORS_HEADERS["access-control-allow-headers"].split(",").map((h) => h.trim().toLowerCase());
  for (const h of SDK_HEADERS) assert(allowed.includes(h), `CORS does not allow ${h}`);
});

Deno.test("the preflight answer carries the same allow list", () => {
  const res = preflight(new Request("https://x/f", { method: "OPTIONS" }))!;
  assert(res.headers.get("access-control-allow-headers")!.includes("x-paycraft-sdk"));
});
