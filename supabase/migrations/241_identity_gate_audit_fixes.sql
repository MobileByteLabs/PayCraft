-- 241 — audit fixes for 239/240 (paycraft-device-identity-hardening, sub-plan 01 audit F-1-01..F-1-03).
--
-- F-1-02  entitlement_subject_of_verified_token returned NULL for a device with NO subject before ever asking the gate,
--         so under enforce an unverified subject-less device got NULL instead of 42501 (D7) and under warn left no
--         would-refuse row. A subject-less device is still a device: it now asks the gate first. An unknown token (no
--         row at all) still returns NULL exactly as before.
-- F-1-01  entitlement_owns, entitlement_balance_get(token) and entitlement_subject_of_verified_token were STABLE.
--         PostgREST runs a STABLE RPC in a read-only transaction, where the gate's audit INSERT is caught and dropped,
--         so the owner's warn counts would always show 0 for those surfaces. They become VOLATILE (every SDK calls them
--         with POST; PostgREST only refuses VOLATILE over GET, which no caller uses). Answers are unchanged.
-- F-1-03  the sdk_version trigger function pins its search_path like every other function in 239.
--
-- Idempotent (CREATE OR REPLACE / ALTER FUNCTION).

CREATE OR REPLACE FUNCTION public.entitlement_subject_of_verified_token(p_server_token text, p_tenant uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 VOLATILE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_subject  UUID;
  v_devverif BOOLEAN;
BEGIN
  SELECT subject_id, identity_verified INTO v_subject, v_devverif
  FROM registered_devices
  WHERE device_token = p_server_token
    AND is_active = true
    AND (tenant_id IS NOT DISTINCT FROM p_tenant)
  LIMIT 1;

  IF v_subject IS NULL THEN
    -- 241: a registered but subject-less, unverified device still answers to the gate (an unknown token has v_devverif NULL).
    IF v_devverif IS FALSE AND NOT _identity_gate(p_tenant, p_server_token, 'balance') THEN
      RAISE EXCEPTION
        'device identity not verified for a verified subject — re-register with an identity token'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NULL;
  END IF;

  IF NOT v_devverif AND (entitlement_subject_is_verified(v_subject)
                         OR NOT _identity_gate(p_tenant, p_server_token, 'balance')) THEN   -- 240
    RAISE EXCEPTION
      'device identity not verified for a verified subject — re-register with an identity token'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN v_subject;
END;
$function$;

ALTER FUNCTION public.entitlement_owns(text, text, text) VOLATILE;
ALTER FUNCTION public.entitlement_balance_get(text, text, text) VOLATILE;
ALTER FUNCTION public._registered_devices_sdk_version() SET search_path = public;
