"use client"

import { useEffect, useRef, useState } from "react"

export interface ChatProposal {
  id: string
  tool: string
  summary: string
  status: "pending" | "applied" | "failed" | "declined"
  result?: string
}
export interface ChatMessage {
  id?: string
  role: "user" | "assistant"
  content: string
  /** Router lane and model, e.g. "anthropic/key-1 · claude-sonnet-5-5". */
  model?: string | null
  proposals?: ChatProposal[]
}
interface Conversation {
  id: string
  title: string
  updated_at: string
}

const STARTERS = [
  "Run an audit of the last 2 weeks",
  "Why are payments failing?",
  "Where do buyers drop off in the funnel?",
  "Is every provider ready to take live payments?",
]

/** Which model answered, from the router lane ("anthropic/key-1 · claude-sonnet-5-5" → "Claude"). */
function answeredBy(m: ChatMessage): string | null {
  const lane = m.model?.split(" · ")[0] ?? ""
  if (lane.startsWith("anthropic/")) return "Claude"
  if (lane.startsWith("workers-ai/")) return "Cloudflare Workers AI"
  return m.model ? `AI · ${m.model.split(" · ").pop()}` : null
}

/**
 * PayCraft AI chat — the full /ai page and the floating bubble. Every chat is saved to the signed-in member's
 * account for the current app (/api/ai/conversations); a change the assistant proposes runs only when the member
 * confirms it (/api/ai/confirm).
 */
export function AiChat({ showHistory = false }: { showHistory?: boolean }) {
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [conversationId, setConversationId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const scrollDown = () => requestAnimationFrame(() => scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight))

  async function loadConversations() {
    const res = await fetch("/api/ai/conversations")
    if (res.ok) setConversations((await res.json()).data ?? [])
  }
  useEffect(() => {
    loadConversations()
  }, [])

  async function open(id: string) {
    setError(null)
    const res = await fetch(`/api/ai/conversations/${id}`)
    const data = await res.json()
    if (!res.ok) return setError(data?.error || "Could not open the chat")
    setConversationId(id)
    setMessages(data.messages ?? [])
    scrollDown()
  }

  async function remove(id: string) {
    if (!confirm("Delete this chat?")) return
    const res = await fetch(`/api/ai/conversations/${id}`, { method: "DELETE" })
    if (!res.ok) return setError("Could not delete the chat")
    if (id === conversationId) startNew()
    loadConversations()
  }

  function startNew() {
    setConversationId(null)
    setMessages([])
    setError(null)
  }

  async function send(text: string) {
    const q = text.trim()
    if (!q || loading) return
    setError(null)
    setMessages((m) => [...m, { role: "user", content: q }])
    setInput("")
    setLoading(true)
    scrollDown()
    try {
      const res = await fetch("/api/ai/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversation_id: conversationId, message: q }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error || "Request failed")
      if (!conversationId) loadConversations()
      setConversationId(data.conversation_id)
      setMessages((m) => [...m, data.message])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
      scrollDown()
    }
  }

  async function decide(messageId: string, proposalId: string, decision: "apply" | "decline") {
    setError(null)
    const res = await fetch("/api/ai/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_id: messageId, proposal_id: proposalId, decision }),
    })
    const data = await res.json().catch(() => ({}))
    if (data?.proposal) {
      setMessages((ms) =>
        ms.map((m) =>
          m.id === messageId
            ? { ...m, proposals: (m.proposals ?? []).map((p) => (p.id === proposalId ? data.proposal : p)) }
            : m,
        ),
      )
    }
    if (!res.ok && !data?.proposal) setError(data?.error || "Could not apply the change")
  }

  return (
    <div className="flex h-full">
      {showHistory && (
        <aside className="hidden w-56 shrink-0 flex-col border-r md:flex" aria-label="Saved chats">
          <button onClick={startNew} className="m-2 rounded-lg border px-3 py-1.5 text-sm font-medium hover:bg-ink-50">
            + New chat
          </button>
          <ul className="flex-1 overflow-y-auto px-2 pb-2">
            {conversations.map((c) => (
              <li key={c.id} className="group flex items-center gap-1">
                <button
                  onClick={() => open(c.id)}
                  className={`min-w-0 flex-1 truncate rounded px-2 py-1.5 text-left text-sm ${
                    c.id === conversationId ? "bg-ink-100 font-medium" : "hover:bg-ink-50"
                  }`}
                  title={c.title}
                >
                  {c.title}
                </button>
                <button
                  onClick={() => remove(c.id)}
                  className="rounded px-1 text-xs text-ink-400 opacity-0 hover:text-red-600 group-hover:opacity-100"
                  aria-label={`Delete chat ${c.title}`}
                >
                  ✕
                </button>
              </li>
            ))}
            {conversations.length === 0 && <li className="px-2 py-1 text-xs text-ink-400">No saved chats yet</li>}
          </ul>
        </aside>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        {!showHistory && conversations.length > 0 && (
          <div className="flex items-center gap-2 border-b px-3 py-2 text-sm">
            <select
              className="min-w-0 flex-1 rounded border px-2 py-1"
              value={conversationId ?? ""}
              onChange={(e) => (e.target.value ? open(e.target.value) : startNew())}
              aria-label="Saved chats"
            >
              <option value="">New chat</option>
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>{c.title}</option>
              ))}
            </select>
          </div>
        )}

        <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto p-4">
          {messages.length === 0 && (
            <div className="flex flex-wrap gap-2">
              {STARTERS.map((s) => (
                <button key={s} onClick={() => send(s)} className="rounded-full border px-3 py-1.5 text-left text-sm text-ink-700 hover:bg-ink-50">
                  {s}
                </button>
              ))}
            </div>
          )}

          {messages.map((m, i) => (
            <div key={m.id ?? i} className={m.role === "user" ? "text-right" : "text-left"}>
              <div
                className={
                  m.role === "user"
                    ? "inline-block max-w-[85%] whitespace-pre-wrap rounded-2xl bg-blue-600 px-4 py-2 text-left text-white"
                    : "inline-block max-w-[90%] whitespace-pre-wrap rounded-2xl bg-ink-100 px-4 py-2 text-ink-900"
                }
              >
                {m.content}
              </div>
              {m.role === "assistant" && answeredBy(m) && (
                <div className="mt-0.5 text-[11px] text-ink-400">{answeredBy(m)}</div>
              )}
              {m.role === "assistant" &&
                m.id &&
                (m.proposals ?? []).map((p) => (
                  <ProposalCard key={p.id} proposal={p} onDecide={(d) => decide(m.id!, p.id, d)} />
                ))}
            </div>
          ))}

          {loading && <div className="text-sm text-ink-400">PayCraft AI is reading your data…</div>}
          {error && <div className="text-sm text-red-600" role="alert">⚠ {error}</div>}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault()
            send(input)
          }}
          className="flex gap-2 border-t p-3"
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask about payments, the funnel, providers, or say “run an audit”…"
            className="flex-1 rounded-lg border px-4 py-2 outline-none focus:ring-2 focus:ring-blue-500"
            disabled={loading}
          />
          <button type="submit" disabled={loading || !input.trim()} className="rounded-lg bg-blue-600 px-5 py-2 font-medium text-white disabled:opacity-50">
            Send
          </button>
        </form>
      </div>
    </div>
  )
}

const STATUS_TEXT: Record<ChatProposal["status"], string> = {
  pending: "Waiting for you",
  applied: "Applied",
  failed: "Failed",
  declined: "Declined",
}

export function ProposalCard({ proposal, onDecide }: { proposal: ChatProposal; onDecide: (d: "apply" | "decline") => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const act = async (d: "apply" | "decline") => {
    setBusy(true)
    try {
      await onDecide(d)
    } finally {
      setBusy(false)
    }
  }
  const tone =
    proposal.status === "applied" ? "border-emerald-200 bg-emerald-50"
    : proposal.status === "failed" ? "border-red-200 bg-red-50"
    : proposal.status === "declined" ? "border-ink-200 bg-ink-50"
    : "border-amber-300 bg-amber-50"
  return (
    <div className={`mt-2 max-w-[90%] rounded-xl border p-3 text-left text-sm ${tone}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">Proposed change: {proposal.summary}</span>
        <span className="shrink-0 text-xs text-ink-500">{STATUS_TEXT[proposal.status]}</span>
      </div>
      {proposal.status === "failed" && proposal.result && <p className="mt-1 break-words text-xs text-red-700">{proposal.result}</p>}
      {proposal.status === "pending" && (
        <div className="mt-2 flex items-center gap-2">
          <button type="button" disabled={busy} onClick={() => act("apply")} className="rounded-lg bg-blue-600 px-3 py-1 text-xs font-medium text-white disabled:opacity-50">
            {busy ? "Applying…" : "Confirm & apply"}
          </button>
          <button type="button" disabled={busy} onClick={() => act("decline")} className="rounded-lg px-3 py-1 text-xs text-ink-600 hover:bg-ink-100">
            Decline
          </button>
        </div>
      )}
    </div>
  )
}
