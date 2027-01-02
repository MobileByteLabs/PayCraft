import { SandboxConsole } from "@/components/sandbox/sandbox-console"

// Data is read in the browser (TanStack Query) — this page renders instantly and is cached between visits.
export default function SandboxPage() {
  return <SandboxConsole />
}
