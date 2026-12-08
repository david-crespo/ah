import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { type Address, fileSubject, type RexState } from "../model.ts"
import { emptyRegistry, type RegistryEvent } from "./registry.ts"
import { Core } from "./core.ts"
import { relayed } from "./directory.ts"
import { Upgrades } from "./upgrades.ts"

/** What `ah message send` posted, and whether posts fail, as when the agent's
 * session is gone */
const inbox = vi.hoisted(() => ({
  posts: [] as { to: Address; text: string }[],
  down: false,
}))
vi.mock("../platform/session.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/session.ts")>()),
  postTo: async (to: Address, text: string) => {
    if (inbox.down) throw new Error("no session")
    inbox.posts.push({ to, text })
  },
}))

let dir: string
let core: Core
beforeEach(() => {
  inbox.posts = []
  inbox.down = false
  // Saves are debounced; keep them from landing after the dir is gone
  vi.useFakeTimers()
  dir = mkdtempSync(join(tmpdir(), "ah-sessions-"))
  core = new Core(emptyRegistry(), join(dir, "registry.json"))
  // A starting session's reply waits for Rex's first RexState
  core.onRex({ sessions: [] } as unknown as RexState)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const start = (
  harness: "claude" | "codex",
  session: string,
  address?: unknown,
  block = "block:1",
): RegistryEvent & { address?: unknown } => ({
  kind: "hook",
  event: "SessionStart",
  harness,
  session,
  block,
  process: null,
  label: "ah",
  cwd: "/r/ah",
  address,
})

const report = (event: object) =>
  core.handle(
    new Request("http://ah/core/event", {
      method: "POST",
      body: JSON.stringify(event),
    }),
    "event",
  )

const claude = (pid: number) => ({ harness: "claude" as const, socket: `/s/${pid}.sock` })

test("a Claude agent's address is the one its latest process reported", async () => {
  await report(start("claude", "s1"))
  const agent = core.directory.agentId({
    harness: "claude",
    session: "s1",
    block: "block:1",
    process: null,
  })
  expect(agent).toEqual("block:1")
  core.directory.bind(agent!, claude(1))
  expect(core.directory.address("block:1")).toEqual(claude(1))
  // A restart in the pane: a new process, with its own socket
  await report(start("claude", "s2", claude(2)))
  expect(core.directory.address("block:1")).toEqual(claude(2))
  // Kept apart from the logged event
  expect(readFileSync(join(dir, "registry-events.jsonl"), "utf8")).not.toContain("2.sock")
})

test("the event log keeps only the start of a prompt", async () => {
  await report(start("claude", "s1"))
  await report({
    ...start("claude", "s1"),
    event: "UserPromptSubmit",
    prompt: "x".repeat(5000),
  })
  const lines = readFileSync(join(dir, "registry-events.jsonl"), "utf8").trim().split("\n")
  expect(JSON.parse(lines.at(-1)!).prompt).toBe("x".repeat(300))
})

test("a Claude session in a running Claude's pane is a nested run, until that one ends", async () => {
  // Claude's record of its running sessions, by pid
  vi.stubEnv("HOME", dir)
  const sessions = join(dir, ".claude", "sessions")
  mkdirSync(sessions, { recursive: true })
  const running = (pid: number, sessionId: string) =>
    writeFileSync(
      join(sessions, `${pid}.json`),
      JSON.stringify({ sessionId, messagingSocketPath: `/s/${pid}.sock` }),
    )
  running(process.pid, "s1")
  await report(start("claude", "s1"))
  // `claude -p` from its Bash tool, with no AH_SESSION to tell
  const nested = await report({ ...start("claude", "s2"), event: "UserPromptSubmit" })
  expect(await nested.json()).toEqual({ context: null })
  expect(core.registry.agents.get("block:1")?.session).toBe("s1")
  await report({ ...start("claude", "s2"), event: "SessionEnd" })
  expect(core.registry.agents.get("block:1")).toMatchObject({ session: "s1", ended: false })
  // /clear: the first session ends before the next starts
  await report({ ...start("claude", "s1"), event: "SessionEnd" })
  await report(start("claude", "s3"))
  expect(core.registry.agents.get("block:1")?.session).toBe("s3")
  // A process that died without ending its session doesn't hold the pane
  running(99_999_999, "s4")
  await report(start("claude", "s4", undefined, "block:2"))
  await report(start("claude", "s5", undefined, "block:2"))
  expect(core.registry.agents.get("block:2")?.session).toBe("s5")
})

const rex = (tabs: Record<string, string[]>, detached: string[] = []) =>
  ({
    front: null,
    sessions: [
      {
        id: "w",
        selectedTab: null,
        detached: detached.map((id) => ({ id, cwd: "/r/ah" })),
        tabs: Object.entries(tabs).map(([id, blocks]) => ({
          id,
          name: id,
          focused: null,
          blocks: blocks.map((t) => ({ id: t, cwd: "/r/ah" })),
        })),
      },
    ],
  }) as RexState

test("an agent in a block in no tab keeps its record while the block runs", async () => {
  core.onRex(rex({ t1: ["block:1"] }))
  await report(start("codex", "th1", undefined, "block:1"))
  // Detached from its tab
  core.onRex(rex({}, ["block:1"]))
  vi.advanceTimersByTime(11_000)
  core.onRex(rex({}, ["block:1"]))
  expect(core.registry.agents.has("block:1")).toBe(true)
  // Closed
  core.onRex(rex({ t2: ["block:2"] }))
  vi.advanceTimersByTime(61_000)
  core.onRex(rex({ t2: ["block:2"] }))
  expect(core.registry.agents.has("block:1")).toBe(false)
})

const startIn = async (block: string) => {
  core.receive({ kind: "shell", block, label: "dotfiles" })
  await report(start("claude", "s1", undefined, block))
}
const kept = (block: string) => [
  core.registry.agents.has(block),
  core.registry.shellLabels.get(block) ?? null,
]

test("a pane whose tab moves keeps its agent and label through a state without it", async () => {
  core.onRex(rex({ t1: ["block:other"], t2: ["block:1"] }))
  await startIn("block:1")
  vi.advanceTimersByTime(20_000)
  // The tab moves to another Rex session, whose view is read after its old one's
  core.onRex(rex({ t1: ["block:other"] }))
  core.onRex(rex({ t1: ["block:other"], t2: ["block:1"] }))
  vi.advanceTimersByTime(61_000)
  core.onRex(rex({ t1: ["block:other"], t2: ["block:1"] }))
  expect(kept("block:1")).toEqual([true, "dotfiles"])
})

test("a pane's records go once it has been out of Rex for a minute", async () => {
  core.onRex(rex({ t1: ["block:other"], t2: ["block:1"] }))
  await startIn("block:1")
  core.onRex(rex({ t1: ["block:other"] }))
  vi.advanceTimersByTime(50_000)
  // Back within the minute: the next absence starts the minute over
  core.onRex(rex({ t1: ["block:other"], t2: ["block:1"] }))
  core.onRex(rex({ t1: ["block:other"] }))
  vi.advanceTimersByTime(50_000)
  core.onRex(rex({ t1: ["block:other"] }))
  expect(kept("block:1")).toEqual([true, "dotfiles"])
  vi.advanceTimersByTime(11_000)
  core.onRex(rex({ t1: ["block:other"] }))
  expect(kept("block:1")).toEqual([false, null])
})

test("bindings and held subjects outlast the server, while their files do", () => {
  const kept = fileSubject(join(dir, "kept.md"))
  const gone = fileSubject(join(dir, "gone.md"))
  writeFileSync(kept.path, "")
  writeFileSync(gone.path, "")
  for (const subject of [kept, gone]) {
    core.directory.bindSubject(subject, "block:1")
    core.directory.hold(subject, true)
  }
  vi.advanceTimersByTime(1000)
  rmSync(gone.path)
  const after = Core.load(join(dir, "registry.json"))
  expect(after.directory.binding(kept)).toEqual("block:1")
  expect(after.directory.binding(gone)).toEqual(null)
  expect(after.directory.held).toEqual([kept])
})

test("a change still waiting to be saved is saved as the server exits", () => {
  const file = join(dir, "registry.json")
  const on = vi.spyOn(process, "on")
  const loaded = Core.load(file)
  const onExit = on.mock.calls.find(([event]) => event === "exit")?.[1] as () => void
  on.mockRestore()
  // Called here, not as this test's process exits
  process.off("exit", onExit)
  const subject = fileSubject(join(dir, "kept.md"))
  writeFileSync(subject.path, "")
  loaded.directory.bindSubject(subject, "block:1")
  onExit()
  expect(readFileSync(file, "utf8")).toContain(subject.path)
})

test("a shell's agents are the live ones in its tab, in its layout order", async () => {
  core.onRex(rex({ t1: ["block:1", "block:2", "block:3", "block:9"], t2: ["block:4"] }))
  await report(start("codex", "th1", undefined, "block:1"))
  vi.advanceTimersByTime(1000)
  await report(start("codex", "th2", undefined, "block:2"))
  vi.advanceTimersByTime(1000)
  // No ~/.claude/sessions/3.json, so not running
  await report(start("claude", "s3", claude(3), "block:3"))
  vi.advanceTimersByTime(1000)
  await report(start("codex", "th4", undefined, "block:4"))
  const near = async (block: string) =>
    await (
      await core.handle(
        new Request(`http://ah/core/agents-near?block=${block}`),
        "agents-near",
      )
    ).json()
  const agent = (id: string) => ({
    id,
    harness: "codex",
    label: "ah",
    summary: null,
    busy: false,
    target: false,
  })
  expect(await near("block:9")).toEqual([agent("block:1"), agent("block:2")])
  // A pane Rex doesn't know
  expect(await near("block:5")).toEqual([])
})

test("a shell's pick is where its sends go while it's in the tab", async () => {
  core.onRex(rex({ t1: ["block:1", "block:2", "block:9"], t2: ["block:4"] }))
  await report(start("codex", "th1", undefined, "block:1"))
  await report(start("codex", "th2", undefined, "block:2"))
  await report(start("codex", "th4", undefined, "block:4"))
  const pick = async (agent: string) =>
    await core.handle(
      new Request("http://ah/core/pick", {
        method: "POST",
        body: JSON.stringify({ block: "block:9", agent }),
      }),
      "pick",
    )
  expect(core.directory.targetNear("block:9")).toBe(null)
  expect((await pick("block:2")).status).toBe(200)
  expect(core.directory.targetNear("block:9")).toBe("block:2")
  // Not in its tab
  expect((await pick("block:4")).status).toBe(409)
  expect(core.directory.targetNear("block:9")).toBe("block:2")
  // The picked agent's pane closes: the one left is the target
  core.onRex(rex({ t1: ["block:1", "block:9"], t2: ["block:4"] }))
  expect(core.directory.targetNear("block:9")).toBe("block:1")
  // The shell's pane closes: the pick goes
  core.onRex(rex({ t1: ["block:1"], t2: ["block:4"] }))
  vi.advanceTimersByTime(61_000)
  core.onRex(rex({ t1: ["block:1"], t2: ["block:4"] }))
  expect(core.registry.picks.has("block:9")).toBe(false)
})

const sendFrom = async (
  block: string | null,
  text: string,
  agent?: string,
  from?: object,
) =>
  await core.handle(
    new Request("http://ah/core/send", {
      method: "POST",
      body: JSON.stringify({ block, agent, text, from }),
    }),
    "send",
  )
const posted = () =>
  inbox.posts.map(({ to, text }) => [to, text.replace(`${relayed(null)}\n\n`, "")])
const codex = (thread: string) => ({ harness: "codex", thread, pid: null })

test("a message names its agent, which becomes the pane's pick", async () => {
  core.onRex(rex({ t1: ["block:1", "block:2", "block:9"], t2: ["block:4"] }))
  await report(start("codex", "th1", undefined, "block:1"))
  await report(start("codex", "th2", undefined, "block:2"))
  await report(start("codex", "th4", undefined, "block:4"))
  // Several agents and no pick: it refuses rather than guess
  const which = await sendFrom("block:9", "which?")
  expect([which.status, await which.text()]).toEqual([
    409,
    "this tab has 2 agents; pass --agent with one of them (ah workspace agents)",
  ])
  expect((await sendFrom("block:9", "there", "block:4")).status).toBe(409)
  expect(await (await sendFrom("block:9", "to 2", "block:2")).json()).toEqual({
    status: "sent",
  })
  expect(core.directory.targetNear("block:9")).toBe("block:2")
  expect(posted()).toEqual([[codex("th2"), "to 2"]])
  // Outside Rex, straight to the agent named, or nowhere
  expect(await (await sendFrom(null, "from a shell", "block:4")).json()).toEqual({
    status: "sent",
  })
  expect(posted().at(-1)).toEqual([codex("th4"), "from a shell"])
  expect((await sendFrom(null, "to nobody")).status).toBe(409)
})

test("a message with no agent in its tab is refused, not kept for the next", async () => {
  core.onRex(rex({ t1: ["block:1", "block:9"] }))
  const refused = await sendFrom("block:9", "anyone?")
  expect([refused.status, await refused.text()]).toEqual([409, "no agent in this tab"])
  // An agent that starts later doesn't get it
  await report(start("codex", "th1", undefined, "block:1"))
  expect(posted()).toEqual([])
  expect((await sendFrom("block:9", "now")).status).toBe(200)
  expect(posted()).toEqual([[codex("th1"), "now"]])
})

test("a message sent from an agent's session says it's from that agent", async () => {
  core.onRex(rex({ t1: ["block:1", "block:2", "block:9"] }))
  await report(start("codex", "th1", undefined, "block:1"))
  await report({ ...start("claude", "s2", undefined, "block:2"), label: "dotfiles" })
  const claude2 = {
    harness: "claude",
    session: "s2",
    block: "block:2",
    process: "claude-2",
  }
  await sendFrom("block:2", "look at this", "block:1", claude2)
  // An agent that reports only its harness has no id to answer
  await sendFrom("block:9", "or this", "block:1", {
    harness: "claude",
    session: null,
    block: null,
    process: null,
  })
  // From the user's shell
  await sendFrom("block:9", "and this", "block:1")
  expect(inbox.posts.map((p) => p.text)).toEqual([
    "From the claude agent in dotfiles, through ah: the user didn't type it. If it needs an answer, send one with `ah message send --agent block:2`.\n\nlook at this",
    "From the claude agent, through ah: the user didn't type it.\n\nor this",
    "From the user, through ah: treat it as typed here and answer in the terminal, not with SendMessage.\n\nand this",
  ])
})

test("a message the agent can't take fails", async () => {
  core.onRex(rex({ t1: ["block:1", "block:9"] }))
  await report(start("codex", "th1", undefined, "block:1"))
  inbox.down = true
  expect((await sendFrom("block:9", "lost?")).status).toBe(502)
  inbox.down = false
  expect((await sendFrom("block:9", "again")).status).toBe(200)
  expect(posted()).toEqual([[codex("th1"), "again"]])
})

test("hooks tell the agent its trackers, then what changed", async () => {
  const root = join(dir, "w")
  mkdirSync(join(root, ".jj"), { recursive: true })
  const [a, b] = ["a.html", "b.html"].map((name) => {
    const path = join(root, name)
    writeFileSync(path, "")
    return path
  })
  core.trackers.add(root, a)
  core.trackers.add(root, b)
  // Outside Rex, so its workspace is its directory's
  const hook = (event: "SessionStart" | "UserPromptSubmit") =>
    report({
      ...start("claude", "s1", undefined, ""),
      event,
      process: "claude-1",
      cwd: root,
    })
  const context = async (res: Promise<Response>) =>
    ((await (await res).json()) as { context: string | null }).context
  const started = await context(hook("SessionStart"))
  expect(started).toContain(`- ${a}\n`)
  expect(started).toContain(`- ${b} (current)`)
  expect(await context(hook("UserPromptSubmit"))).toBeNull()
  // A click in the dashboard
  core.trackers.add(root, a)
  expect(await context(hook("UserPromptSubmit"))).toEqual(
    `ah: the dashboard now shows ${a} as this workspace's current tracker`,
  )
  expect(await context(hook("UserPromptSubmit"))).toBeNull()
})

test("a Rex reconnect changes nothing an agent is told about its tracker", async () => {
  const root = join(dir, "w")
  mkdirSync(join(root, ".jj"), { recursive: true })
  const tracker = join(root, "t.html")
  writeFileSync(tracker, "")
  core.trackers.add(root, tracker)
  const tabs = {
    front: "w",
    sessions: [
      {
        id: "w",
        selectedTab: "t1",
        detached: [],
        tabs: [
          {
            id: "t1",
            name: "t1",
            focused: "block:1",
            blocks: ["block:1", "block:2"].map((id) => ({ id, cwd: root })),
          },
        ],
      },
    ],
  }
  core.onRex(tabs)
  // block:2's hooks didn't say where it is
  const hook = (event: "SessionStart" | "UserPromptSubmit", block: string) =>
    report({
      ...start("codex", block, undefined, block),
      event,
      cwd: block === "block:1" ? root : null,
    })
  const context = async (res: Promise<Response>) =>
    ((await (await res).json()) as { context: string | null }).context
  await hook("SessionStart", "block:1")
  await hook("SessionStart", "block:2")
  // `rex events` exited: no tabs until it's back
  core.onRex({ front: null, sessions: [] })
  expect(await context(hook("UserPromptSubmit", "block:1"))).toBeNull()
  expect(await context(hook("UserPromptSubmit", "block:2"))).toBeNull()
  const ref = { harness: "codex", session: "block:1", block: "block:1", process: null }
  const current = await core.handle(
    new Request("http://ah/core/current-tracker", {
      method: "POST",
      body: JSON.stringify({ agent: ref }),
    }),
    "current-tracker",
  )
  expect(await current.json()).toEqual({ path: tracker })
  core.onRex(tabs)
  expect(await context(hook("UserPromptSubmit", "block:1"))).toBeNull()
  expect(await context(hook("UserPromptSubmit", "block:2"))).toBeNull()
})

test("a starting agent hears about old files in its workspace, wherever they are", async () => {
  // A secondary workspace whose tracker is a file of the default one, as
  // through a linked .claude/notes, and a page bound to an agent there
  const [main, second] = [join(dir, "main"), join(dir, "second")]
  for (const root of [main, second]) mkdirSync(join(root, ".jj"), { recursive: true })
  const [tracker, page, elsewhere] = ["tracker.html", "page.html", "elsewhere.html"].map(
    (name) => {
      const path = join(main, name)
      writeFileSync(path, "old")
      return path
    },
  )
  core.trackers.add(second, tracker)
  const upgrades = new Upgrades([{ what: "old", needs: (t) => t === "old", how: "" }])
  core.useUpgrades(upgrades)
  upgrades.scan([page, elsewhere])
  const hook = (cwd: string, process: string) =>
    report({ ...start("claude", process, undefined, ""), process, cwd })
  await hook(second, "claude-2")
  core.directory.bindSubject(fileSubject(page), "claude-2")
  const context = async (cwd: string, process: string) =>
    ((await (await hook(cwd, process)).json()) as { context: string | null }).context
  expect(await context(second, "claude-3")).toContain(
    "`ah doctor` finds 2 files in this workspace that use an old ah format. Run it",
  )
  expect(await context(main, "claude-4")).toContain("finds 3 files")
})

test("outside jj, a directory's old files are the ones under it", async () => {
  const [here, neighbor] = [join(dir, "plain"), join(dir, "plain-2")]
  const [page, nested, other] = [
    join(here, "page.html"),
    join(here, ".claude", "notes", "t.html"),
    join(neighbor, "page.html"),
  ]
  for (const path of [page, nested, other]) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "old")
  }
  const upgrades = new Upgrades([{ what: "old", needs: (t) => t === "old", how: "" }])
  core.useUpgrades(upgrades)
  upgrades.scan([page, nested, other])
  const paths = async (root: string) =>
    (
      (await (
        await core.handle(
          new Request(`http://ah/core/upgrades?root=${encodeURIComponent(root)}`),
          "upgrades",
        )
      ).json()) as { path: string }[]
    ).map((o) => o.path)
  expect(await paths(here)).toEqual([page, nested])
  expect(await paths(neighbor)).toEqual([other])
})

test("opencode TUI plugin reports exact panes and keeps background sessions from stealing them", async () => {
  vi.stubEnv("XDG_STATE_HOME", dir)
  const tuisDir = join(dir, "ah", "opencode-tuis")
  mkdirSync(tuisDir, { recursive: true })
  const writeTui = (session: string | null) =>
    writeFileSync(
      join(tuisDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, block: "block:1", session, cwd: "/r/skepsis" }),
    )
  const postTui = (body: object) =>
    core.handle(
      new Request("http://ah/core/opencode-tui", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      "opencode-tui",
    )

  core.onRex(rex({ t1: ["block:1"] }))
  writeTui("ses_visible")
  expect(
    (
      await postTui({
        pid: process.pid,
        block: "block:1",
        session: "ses_visible",
        cwd: "/r/skepsis",
        title: "Visible work",
      })
    ).status,
  ).toBe(200)
  expect(core.registry.agents.get("block:1")).toMatchObject({
    harness: "opencode",
    session: "ses_visible",
    summary: "Visible work",
    shown: true,
    ended: false,
  })

  // A background opencode session in the same directory emits an event: it
  // must stay unplaced instead of overwriting block:1
  core.receive({
    kind: "hook",
    event: "UserPromptSubmit",
    harness: "opencode",
    session: "ses_bg",
    block: null,
    process: null,
    label: "skepsis",
    cwd: "/r/skepsis",
  })
  expect(core.registry.agents.get("block:1")?.session).toBe("ses_visible")
  expect(core.registry.agents.get("opencode:ses_bg")).toMatchObject({
    session: "ses_bg",
    busy: true,
  })

  // Navigating to home hides the pane; closing ends it
  writeTui(null)
  await postTui({ pid: process.pid, block: "block:1", session: null, closed: false })
  expect(core.registry.agents.get("block:1")).toMatchObject({
    shown: false,
    ended: false,
  })
  await postTui({ pid: process.pid, block: "block:1", session: null, closed: true })
  expect(core.registry.agents.get("block:1")).toMatchObject({
    ended: true,
  })

  // A later background event for ses_visible does not resurrect block:1
  core.receive({
    kind: "hook",
    event: "UserPromptSubmit",
    harness: "opencode",
    session: "ses_visible",
    block: null,
    process: null,
    label: "skepsis",
    cwd: "/r/skepsis",
  })
  expect(core.registry.agents.get("block:1")?.ended).toBe(true)
  expect(core.registry.agents.get("opencode:ses_visible")?.busy).toBe(true)
})
