-- PRODUCTION restore for identity_enforce_proof.sql — ALWAYS run after it, even when the proof failed:
-- back to warn, both probe devices and their would-refuse rows deleted.
--   bash scripts/prod-sql.sh supabase/tests/prod/identity_enforce_restore.sql
DO $$
DECLARE t CONSTANT uuid := 'b3236e48-f677-43cf-9f89-b91de3a86ac8';
BEGIN
  UPDATE tenants SET identity_enforcement = 'warn', enforce_after = NULL WHERE id = t;
  DELETE FROM tenant_audit_log
   WHERE tenant_id = t AND action = 'identity.would_refuse'
     AND after_jsonb->>'device_id' IN (SELECT id::text FROM registered_devices WHERE tenant_id = t AND device_id LIKE 'identity-probe-02%');
  DELETE FROM registered_devices WHERE tenant_id = t AND device_id LIKE 'identity-probe-02%';
END $$;
SELECT 'ok enforce-restore' AS result,
       (SELECT identity_enforcement FROM tenants WHERE id = 'b3236e48-f677-43cf-9f89-b91de3a86ac8') AS mode,
       (SELECT count(*) FROM registered_devices WHERE tenant_id = 'b3236e48-f677-43cf-9f89-b91de3a86ac8' AND device_id LIKE 'identity-probe-02%') AS probes_left;
