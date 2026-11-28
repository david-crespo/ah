import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { type Address, fileSubject, type RexState } from "../model.ts"
import type { OpencodeTui } from "../platform/session.ts"
import { apply, emptyRegistry, type Registry, type RegistryEvent } from "./registry.ts"
import { Directory } from "./directory.ts"

let dir: string
let registry: Registry
let rex: RexState | null
let opencodeTuis: OpencodeTui[] | null
let directory: Directory
let now: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ah-directory-"))
  registry = emptyRegistry()
  rex = null
  opencodeTuis = null
  now = 0
  directory = new Directory({
    registry,
    rex: () => rex,
    save: () => {},
    opencodeTuis: () => opencodeTuis,
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

/** Rex's tabs now, each with its blocks */
const show = (tabs: Record<string, string[]>) => {
  rex = {
    front: null,
    sessions: [
      {
        id: "w",
        selectedTab: null,
        detached: [],
        tabs: Object.entries(tabs).map(([id, blocks]) => ({
          id,
          name: id,
          focused: null,
          blocks: blocks.map((t) => ({ id: t, cwd: "/r/ah" })),
        })),
      },
    ],
  }
  directory.onRex(rex)
}

const start = (
  harness: "claude" | "codex",
  session: string,
  block = "block:1",
): Extract<RegistryEvent, { kind: "hook" }> => ({
  kind: "hook",
  event: "SessionStart",
  harness,
  session,
  block,
  process: null,
  label: "ah",
  cwd: "/r/ah",
})

/** An event as the core applies it, a second after the last */
const report = (
  event: Extract<RegistryEvent, { kind: "hook" }>,
  address: Address | null = null,
) => {
  const { agent } = apply(registry, event, (now += 1000))
  if (agent) directory.heard(agent, event.harness, address)
}

const claude = (pid: number) => ({ harness: "claude" as const, socket: `/s/${pid}.sock` })
const codex = (thread: string) => ({ harness: "codex", thread, pid: null })

test("a Codex agent is reached at whatever session it's in now", () => {
  report(start("codex", "th1"))
  directory.bind("block:1", { harness: "codex", thread: "th1", pid: 42 })
  expect(directory.address("block:1")).toEqual({ harness: "codex", thread: "th1", pid: 42 })
  // /new
  report(start("codex", "th2"))
  expect(directory.address("block:1")).toEqual(codex("th2"))
})

test("another harness in the pane drops the last one's address", () => {
  report(start("claude", "s1"), claude(1))
  report(start("codex", "th1"))
  expect(directory.address("block:1")).toEqual(codex("th1"))
  report(start("claude", "s2"))
  // Its hooks didn't say where it is
  expect(directory.address("block:1")).toEqual(null)
})

test("an agent with no record yet is reached where it said", () => {
  directory.bind("claude-9", claude(9))
  expect(directory.address("claude-9")).toEqual(claude(9))
  expect(directory.address("block:2")).toEqual(null)
})

test("a gone agent's stand-in is the live one in its tab that last did something", () => {
  show({ t1: ["block:1", "block:2", "block:3"], t2: ["block:4"] })
  // No ~/.claude/sessions/1.json, so not running
  report(start("claude", "s1", "block:1"), claude(1))
  report(start("codex", "th2", "block:2"))
  report(start("codex", "th3", "block:3"))
  report(start("codex", "th4", "block:4"))
  expect(directory.standIn("block:1")).toEqual(codex("th3"))
  // Its pane closes
  show({ t1: ["block:2", "block:3"], t2: ["block:4"] })
  expect(directory.standIn("block:1")).toEqual(codex("th3"))
  // Then the tab
  show({ t2: ["block:4"] })
  expect(directory.standIn("block:1")).toEqual(null)
})

test("a file's requests go to the agent it's bound to, or that agent's stand-in", () => {
  show({ t1: ["block:1", "block:2"] })
  report(start("claude", "s1", "block:1"), claude(1))
  report(start("codex", "th2", "block:2"))
  const path = join(dir, "notes.md")
  expect(directory.route(fileSubject(path))).toEqual(null)
  directory.bindSubject(fileSubject(path), "block:1")
  // block:1's socket isn't live, so the tab's other agent takes it
  expect(directory.route(fileSubject(path))).toEqual({ address: codex("th2"), via: "tab" })
})

test("with its agent's tab gone, a file's requests go to an agent in its workspace", () => {
  const repo = join(dir, "repo")
  mkdirSync(join(repo, ".jj"), { recursive: true })
  mkdirSync(join(repo, "notes"))
  const path = join(repo, "notes", "tracker.html")
  show({ t2: ["block:2"], t3: ["block:3"] })
  // block:1's pane, and with it its tab, closed long ago
  directory.bindSubject(fileSubject(path), "block:1")
  report({ ...start("codex", "th2", "block:2"), cwd: join(repo, "src") })
  // More recent, but in another directory
  report({ ...start("codex", "th3", "block:3"), cwd: join(dir, "other") })
  const th2 = codex("th2")
  expect(directory.route(fileSubject(path))).toEqual({ address: th2, via: "workspace" })
  // A file never bound goes there too
  expect(directory.route(fileSubject(join(repo, "notes", "draft.md")))).toEqual({
    address: th2,
    via: "workspace",
  })
  // But not one outside any workspace
  expect(directory.route(fileSubject(join(dir, "loose.md")))).toEqual(null)
})

test("with its agent's tab gone, a message goes to an agent in the sender's workspace", () => {
  const repo = join(dir, "repo")
  mkdirSync(join(repo, ".jj"), { recursive: true })
  show({ t2: ["block:2"] })
  report({ ...start("codex", "th2", "block:2"), cwd: join(repo, "src") })
  // block:1's pane, and with it its tab, closed long ago
  expect(directory.reach("block:1", repo)).toEqual(codex("th2"))
  expect(directory.reach("block:1")).toEqual(null)
  expect(directory.reach("block:1", join(dir, "other"))).toEqual(null)
})

test("an agent whose session ended isn't live", () => {
  show({ t1: ["block:1", "block:2", "block:9"] })
  report(start("codex", "th1", "block:1"))
  report(start("codex", "th2", "block:2"))
  // A Codex TUI that quit, in a pane still open
  report({ ...start("codex", "th2", "block:2"), event: "SessionEnd" })
  expect(directory.agentsNear("block:9")).toEqual(["block:1"])
  const subject = fileSubject(join(dir, "notes.md"))
  directory.bindSubject(subject, "block:2")
  expect(directory.route(subject)).toEqual({ address: codex("th1"), via: "tab" })
  expect(directory.reach("block:2")).toEqual(codex("th1"))
  report({ ...start("codex", "th1", "block:1"), event: "SessionEnd" })
  expect(directory.route(subject)).toEqual(null)
  expect(directory.reach("block:2")).toEqual(null)
})

test("a file's workspace has no live agent once theirs ended", () => {
  const repo = join(dir, "repo")
  mkdirSync(join(repo, ".jj"), { recursive: true })
  show({ t2: ["block:2"] })
  report({ ...start("codex", "th2", "block:2"), cwd: repo })
  report({ ...start("codex", "th2", "block:2"), cwd: repo, event: "SessionEnd" })
  expect(directory.route(fileSubject(join(repo, "tracker.html")))).toEqual(null)
})

test("a tool in an agent's own pane sends to that agent", () => {
  // A tool the agent started, like a diff review, shares its pane
  show({ t1: ["block:1", "block:2"] })
  report(start("codex", "th1", "block:1"))
  report(start("codex", "th2", "block:2"))
  expect(directory.targetNear("block:1")).toBe("block:1")
})

test("routing prefers a visibly open opencode session over a bound background one", () => {
  vi.stubEnv("XDG_STATE_HOME", dir)
  mkdirSync(join(dir, "opencode"), { recursive: true })
  writeFileSync(
    join(dir, "opencode", "service.json"),
    JSON.stringify({ url: "http://127.0.0.1:1", pid: process.pid, password: "pw" }),
  )
  const repo = join(dir, "repo")
  mkdirSync(join(repo, ".jj"), { recursive: true })
  const doc = fileSubject(join(repo, "README.md"))
  show({ t1: ["block:open"] })
  // A background session (no block) and a visibly open session in block:open
  report({
    kind: "hook",
    event: "SessionStart",
    harness: "opencode",
    session: "ses_bg",
    block: null,
    process: null,
    label: "repo",
    cwd: repo,
  })
  report({
    kind: "hook",
    event: "SessionStart",
    harness: "opencode",
    session: "ses_open",
    block: "block:open",
    process: null,
    label: "repo",
    cwd: repo,
  })
  directory.bindSubject(doc, "opencode:ses_bg")

  // With ses_open visibly open in a TUI, routing prefers it over ses_bg
  opencodeTuis = [{ pid: process.pid, block: "block:open", session: "ses_open", cwd: repo }]
  expect(directory.route(doc)).toEqual({
    address: { harness: "opencode", id: "ses_open" },
    via: "workspace",
  })

  // With no TUI open, a bound doc still falls back to its background session
  opencodeTuis = []
  expect(directory.route(doc)).toEqual({
    address: { harness: "opencode", id: "ses_bg" },
    via: "agent",
  })
  // An unbound doc does not silently route to a background session
  expect(directory.route(fileSubject(join(repo, "OTHER.md")))).toEqual(null)
})
