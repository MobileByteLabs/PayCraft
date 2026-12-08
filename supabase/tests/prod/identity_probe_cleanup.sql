-- PRODUCTION cleanup for identity_warn_proof.sql: removes the probe device(s), their would-refuse rows and the probe
-- subject (only when nothing else references it). Run: bash scripts/prod-sql.sh supabase/tests/prod/identity_probe_cleanup.sql
DO $$
DECLARE
  t  CONSTANT uuid := 'b3236e48-f677-43cf-9f89-b91de3a86ac8';
  em CONSTANT text := 'identity-probe-240@paycraft.invalid';
  subj uuid[];
BEGIN
  SELECT array_agg(DISTINCT subject_id) FILTER (WHERE subject_id IS NOT NULL) INTO subj
    FROM registered_devices WHERE tenant_id = t AND lower(email) = em;
  DELETE FROM tenant_audit_log
   WHERE tenant_id = t AND action = 'identity.would_refuse'
     AND after_jsonb->>'device_id' IN (SELECT id::text FROM registered_devices WHERE tenant_id = t AND lower(email) = em);
  DELETE FROM registered_devices WHERE tenant_id = t AND lower(email) = em;
  IF subj IS NOT NULL THEN
    BEGIN
      DELETE FROM entitlement_identities WHERE subject_id = ANY (subj) AND value = em
        AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.subject_id = ANY (subj));
      DELETE FROM entitlement_subjects es WHERE es.id = ANY (subj)
        AND NOT EXISTS (SELECT 1 FROM registered_devices d WHERE d.subject_id = es.id)
        AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.subject_id = es.id);
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
  END IF;
  RAISE NOTICE 'ok probe cleanup';
END $$;
