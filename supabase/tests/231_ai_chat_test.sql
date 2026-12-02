-- 231 — AI chat history: each user sees only their own chats, in apps they still belong to.
-- Run inside BEGIN … ROLLBACK after migration 231.
DO $$
DECLARE
  t  UUID;
  u  UUID := gen_random_uuid();
  v  UUID := gen_random_uuid();
  c  UUID;
  n  INT;
BEGIN
  INSERT INTO tenants (name, owner_email, api_key_test, api_key_live, webhook_secret_test, webhook_secret_live)
  VALUES ('t231', 'o231@x.test', 'pk_test_231a', 'pk_live_231a', 'whsec_t231a', 'whsec_l231a') RETURNING id INTO t;
  INSERT INTO auth.users (id, email) VALUES (u, 'a231@test.local'), (v, 'b231@test.local');
  INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES (t, u, 'owner'), (t, v, 'admin');
  INSERT INTO ai_conversations (tenant_id, user_id, title) VALUES (t, u, 'Audit') RETURNING id INTO c;
  INSERT INTO ai_messages (conversation_id, role, content) VALUES (c, 'user', 'run an audit');
  INSERT INTO ai_messages (conversation_id, role, content, model) VALUES (c, 'assistant', 'done', 'anthropic/key-1 · claude-sonnet-5-5');

  -- 1. the owner reads their chat and its messages
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO n FROM ai_messages WHERE conversation_id = c;
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL 1: owner sees % messages', n; END IF;
  RAISE NOTICE 'ok 1 - the owner reads their own chat';

  -- 2. a teammate in the same app sees nothing
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO n FROM ai_conversations WHERE id = c;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 2: teammate sees the chat'; END IF;
  SELECT count(*) INTO n FROM ai_messages WHERE conversation_id = c;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 2b: teammate sees messages'; END IF;
  RAISE NOTICE 'ok 2 - a teammate cannot read it';

  -- 3. the browser cannot write messages (proposals must not be editable before confirm)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  BEGIN
    INSERT INTO ai_messages (conversation_id, role, content) VALUES (c, 'assistant', 'forged');
    RAISE EXCEPTION 'FAIL 3: authenticated inserted a message';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE ai_messages SET proposals = '[{"tool":"paycraft_sync_run"}]' WHERE conversation_id = c;
    RAISE EXCEPTION 'FAIL 3b: authenticated updated proposals';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'ok 3 - messages are written by the server only';

  -- 4. deleting the chat removes its messages
  DELETE FROM ai_conversations WHERE id = c;
  RESET ROLE;
  SELECT count(*) INTO n FROM ai_messages WHERE conversation_id = c;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL 4: % messages left', n; END IF;
  RAISE NOTICE 'ok 4 - the owner deletes a chat with its messages';
END $$;
