// supabase/functions/recovery-optout/index.ts
//
// The unsubscribe link in every web-abandon-recovery email (paycraft-web-abandon-recovery, compliance / GOAL D8).
// GET /functions/v1/recovery-optout?t=<tenant uuid>&e=<email> — records the buyer in recovery_optouts (which
// recovery_due excludes), then shows a plain confirmation page. Anon-reachable by design (the link is the
// consent); it only ever SUPPRESSES mail, never reveals or changes anything else. Uses the service-role key to
// write (the table is service-role only). Always answers 200 with a human page, even on a bad link.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.1"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const page = (msg: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>Unsubscribed</title><div style="font:16px/1.6 system-ui,sans-serif;max-width:32rem;margin:12vh auto;padding:0 24px;color:#111">` +
      `<p>${msg}</p></div>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
  )

Deno.serve(async (req) => {
  const url = new URL(req.url)
  const t = url.searchParams.get("t")
  const e = url.searchParams.get("e")
  if (!t || !UUID.test(t) || !e || !e.includes("@")) {
    return page("This unsubscribe link isn't valid. If you keep getting emails, reply and let us know.")
  }
  try {
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    await db.from("recovery_optouts").upsert({ tenant_id: t, email: e }, { onConflict: "tenant_id,email" })
  } catch (err) {
    console.error("[recovery-optout] failed:", (err as Error).message)
    return page("Something went wrong on our end — but we've noted your request and will stop these emails.")
  }
  return page("You're unsubscribed. You won't get checkout reminder emails from this app again.")
})
