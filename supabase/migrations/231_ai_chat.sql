-- 231 — PayCraft AI chat history, kept per user per app.
--
-- A conversation belongs to ONE user in ONE app: a teammate in the same app never sees it, and the same user's
-- chats in another app stay with that app. Members read and delete their own; every write goes through the
-- dashboard's /api/ai routes with the service role, after the route has resolved the signed-in member and their
-- app — so a stored proposal (a write the assistant suggested and the user may confirm) cannot be edited from
-- the browser before it is confirmed.
--
-- Idempotent: CREATE … IF NOT EXISTS, DROP POLICY IF EXISTS.

CREATE TABLE IF NOT EXISTS public.ai_conversations (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title      TEXT        NOT NULL DEFAULT 'New chat' CHECK (char_length(title) BETWEEN 1 AND 120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_conversations_owner_idx ON public.ai_conversations (user_id, tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.ai_messages (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID        NOT NULL REFERENCES public.ai_conversations(id) ON DELETE CASCADE,
  role            TEXT        NOT NULL CHECK (role IN ('user', 'assistant')),
  content         TEXT        NOT NULL CHECK (char_length(content) <= 40000),
  -- The MBS AI router lane and model that answered, e.g. 'anthropic/key-1 · claude-sonnet-5-5'. NULL on user
  -- turns and when the router could not answer.
  model           TEXT,
  -- Tools the assistant read to answer: [{ name, ok }]. Names only — never the data they returned.
  tools           JSONB       NOT NULL DEFAULT '[]'::jsonb,
  -- Writes it suggested: [{ id, tool, args, summary, status: pending|applied|failed|declined, result? }].
  proposals       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_messages_conversation_idx ON public.ai_messages (conversation_id, created_at);

ALTER TABLE public.ai_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_messages      ENABLE ROW LEVEL SECURITY;

-- Own conversations only, and only while still a member of that app.
DROP POLICY IF EXISTS ai_conversations_own ON public.ai_conversations;
CREATE POLICY ai_conversations_own ON public.ai_conversations FOR SELECT TO authenticated
  USING (user_id = auth.uid()
         AND tenant_id IN (SELECT ta.tenant_id FROM public.tenant_admins ta WHERE ta.user_id = auth.uid()));
DROP POLICY IF EXISTS ai_conversations_own_delete ON public.ai_conversations;
CREATE POLICY ai_conversations_own_delete ON public.ai_conversations FOR DELETE TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS ai_messages_own ON public.ai_messages;
CREATE POLICY ai_messages_own ON public.ai_messages FOR SELECT TO authenticated
  USING (conversation_id IN (SELECT c.id FROM public.ai_conversations c WHERE c.user_id = auth.uid()
         AND c.tenant_id IN (SELECT ta.tenant_id FROM public.tenant_admins ta WHERE ta.user_id = auth.uid())));

REVOKE ALL ON public.ai_conversations, public.ai_messages FROM anon, authenticated;
GRANT SELECT, DELETE ON public.ai_conversations TO authenticated;
GRANT SELECT ON public.ai_messages TO authenticated;
GRANT ALL ON public.ai_conversations, public.ai_messages TO service_role;
