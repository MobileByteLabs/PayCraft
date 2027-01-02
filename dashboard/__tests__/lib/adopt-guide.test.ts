// The adopt guide is the single source of truth for end-to-end MCP setup. These tests make "it stays
// up to date whenever we touch anything" mechanical: a renamed/removed tool, a drifted docs list, or a
// changed client init line fails CI here instead of misleading a connected assistant.
import { readFileSync } from "fs"
import { join } from "path"
import { ADOPT_STEPS, CLIENT_INIT_LINE, buildAdoptGuide } from "@/lib/adopt-guide"
import { MCP_TOOLS } from "@/lib/mcp-tools"

const ROOT = join(__dirname, "../..", "..")
const DOCS = join(ROOT, "docs/MCP_SERVER.md")
const ROUTE = join(ROOT, "dashboard/app/api/mcp/route.ts")

describe("adopt guide — single source of truth", () => {
  const toolNames = new Set(MCP_TOOLS.map((t) => t.name))

  it("every backend step names a REGISTERED MCP tool", () => {
    for (const step of ADOPT_STEPS) {
      expect(toolNames.has(step.tool)).toBe(true)
    }
  })

  it("is itself a registered tool, so a client can actually call it", () => {
    expect(toolNames.has("paycraft_adopt")).toBe(true)
  })

  it("the docs onboarding list covers every backend step (no doc drift)", () => {
    const docs = readFileSync(DOCS, "utf8")
    for (const step of ADOPT_STEPS) {
      expect(docs.includes(step.tool)).toBe(true)
    }
  })

  it("the server initialize instructions point at paycraft_adopt first", () => {
    const route = readFileSync(ROUTE, "utf8")
    expect(route.includes("paycraft_adopt")).toBe(true)
  })

  it("the KMP guide teaches the one-line boot and the library", () => {
    const g = buildAdoptGuide("kmp")
    expect(g).toContain(CLIENT_INIT_LINE)
    expect(g).toContain("cmp-paycraft")
    expect(g).toContain("sandbox")
  })

  it("the web guide teaches the web SDK, not the KMP one", () => {
    const g = buildAdoptGuide("web")
    expect(g).toContain("PayCraftWeb")
    expect(g).not.toContain("io.github.mobilebytelabs:cmp-paycraft")
  })

  it("every guide covers both halves and how to test", () => {
    for (const p of ["kmp", "android", "ios", "web", "desktop", ""]) {
      const g = buildAdoptGuide(p)
      expect(g).toContain("## 1. Backend")
      expect(g).toContain("## 2. Client")
      expect(g).toContain("## 3. Test")
      expect(g).toContain("paycraft_readiness")
    }
  })
})
