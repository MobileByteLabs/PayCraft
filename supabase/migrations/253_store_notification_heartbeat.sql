-- 253 — when did a store last send this app a server notification?
--
-- Google Play has no API that says whether real-time developer notifications are switched on for an app, so
-- "Play is connected and every product is ACTIVE" read as ready while refunds and renewals never arrived
-- (Status Saver, 2026-12-25: a refunded day pass stayed active until a manual sync). The only proof the
-- wiring works is a notification that arrived — so the receiver stamps one row per app, and readiness reads it.
-- Play Console's "Send test notification" stamps it too, which is how a merchant turns the check green.

CREATE TABLE IF NOT EXISTS public.store_notification_heartbeat (
  provider         TEXT        NOT NULL CHECK (provider IN ('google_play', 'app_store')),
  app_identifier   TEXT        NOT NULL,
  last_received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_kind        TEXT,
  PRIMARY KEY (provider, app_identifier)
);

ALTER TABLE public.store_notification_heartbeat ENABLE ROW LEVEL SECURITY;
-- No policies: written by the receivers (service role) only.

-- Readiness runs as the signed-in dashboard user as well as the API; a timestamp per package is not private.
CREATE OR REPLACE FUNCTION public.store_notification_last_received(p_provider TEXT, p_app_identifier TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT last_received_at FROM public.store_notification_heartbeat
  WHERE provider = p_provider AND app_identifier = p_app_identifier
$$;

REVOKE ALL ON FUNCTION public.store_notification_last_received(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.store_notification_last_received(TEXT, TEXT) TO authenticated, service_role;
