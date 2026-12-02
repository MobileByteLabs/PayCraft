-- 232 — a viewer can neither create nor revoke an app's API keys; owners and admins still can.
-- Run inside BEGIN … ROLLBACK after migration 232.
DO $$
DECLARE
  t   UUID;
  own UUID := gen_random_uuid();
  adm UUID := gen_random_uuid();
  vwr UUID := gen_random_uuid();
  k   RECORD;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('t232', 'o232@x.test', 'pk_test_232a', 'pk_live_232a', 'whsec_t232a', 'whsec_l232a') RETURNING id INTO t;
  INSERT INTO auth.users (id, email) VALUES (own, 'o232@test.local'), (adm, 'a232@test.local'), (vwr, 'v232@test.local');
  INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES (t, own, 'owner'), (t, adm, 'admin'), (t, vwr, 'viewer');

  -- 1. a viewer cannot mint a key
  PERFORM set_config('request.jwt.claims', json_build_object('sub', vwr, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM tenant_api_key_create(t, 'x', ARRAY['products:sync'], NULL);
    RAISE EXCEPTION 'FAIL 1: viewer created a key';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'forbidden' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok 1 - a viewer cannot create a key';

  -- 2. owner and admin can
  PERFORM set_config('request.jwt.claims', json_build_object('sub', own, 'role', 'authenticated')::text, true);
  SELECT * INTO k FROM tenant_api_key_create(t, 'owner key', ARRAY['products:read'], NULL);
  IF k.api_key NOT LIKE 'pcsk_%' THEN RAISE EXCEPTION 'FAIL 2: owner'; END IF;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', adm, 'role', 'authenticated')::text, true);
  PERFORM tenant_api_key_create(t, 'admin key', ARRAY['products:read'], NULL);
  RAISE NOTICE 'ok 2 - owner and admin create keys';

  -- 3. a viewer cannot revoke one; an admin can
  PERFORM set_config('request.jwt.claims', json_build_object('sub', vwr, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM tenant_api_key_revoke(k.id);
    RAISE EXCEPTION 'FAIL 3: viewer revoked a key';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'forbidden' THEN RAISE; END IF;
  END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', adm, 'role', 'authenticated')::text, true);
  IF NOT tenant_api_key_revoke(k.id) THEN RAISE EXCEPTION 'FAIL 3b'; END IF;
  IF (SELECT revoked_at FROM tenant_api_keys WHERE id = k.id) IS NULL THEN RAISE EXCEPTION 'FAIL 3c: not revoked'; END IF;
  RAISE NOTICE 'ok 3 - a viewer cannot revoke; an admin can';
END $$;
