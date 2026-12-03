import { AiChat } from "@/components/ai-chat"

export const metadata = { title: "PayCraft AI" }

export default function PayCraftAIPage() {
  return (
    <div className="mx-auto flex h-[calc(100vh-8rem)] max-w-5xl flex-col p-4">
      <header className="mb-3">
        <h1 className="text-2xl font-bold">PayCraft AI</h1>
        <p className="text-sm text-ink-500">
          Ask about this app&rsquo;s payments, funnel and providers, or say &ldquo;run an audit&rdquo;. It reads your live
          data, saves what it finds to the AI audit, and asks before changing anything. Your chats are saved to your account.
        </p>
      </header>
      <div className="flex-1 overflow-hidden rounded-lg border bg-white">
        <AiChat showHistory />
      </div>
    </div>
  )
}
