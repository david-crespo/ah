import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test, vi } from "vitest"
import { fileSubject } from "../../model.ts"
import { Files, type Pages } from "../../subjects/files/files.ts"
import { MemoryDirectory } from "../../subjects/files/testing.ts"
import type { PageApp } from "./app.ts"
import { LiveReload, pageFiles } from "./files.ts"

/** An app whose pages' data is data.json next to them and anything in `dirs` */
const app = (dirs: string[]): PageApp => ({
  routes: async () => null,
  watch: async () => ({ dirs, data: (filename) => filename === "data.json" }),
})

test("an app's page is told its data changed, and to reload for anything else", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-live-")))
  const other = join(root, "other")
  const dir = join(root, "notes")
  mkdirSync(other)
  mkdirSync(dir)
  const sent: string[] = []
  const pages = {
    broadcast: (m: string) => sent.push(JSON.parse(m).type),
  } as unknown as Pages
  const live = new LiveReload(join(dir, "index.html"), pages, [app([other])])
  /** What the pages are sent after `change` */
  const after = async (change: () => void) => {
    sent.length = 0
    change()
    await expect.poll(() => sent).toHaveLength(1)
    return sent[0]
  }
  try {
    // Until the app's watch is up, every change is a reload
    await sleep(200)
    expect(await after(() => writeFileSync(join(dir, "data.json"), "{}"))).toBe("data")
    expect(await after(() => writeFileSync(join(other, "abc"), ""))).toBe("data")
    expect(await after(() => writeFileSync(join(dir, "index.html"), ""))).toBe("reload")
    // Together, the reload wins
    const both = after(() => {
      writeFileSync(join(dir, "data.json"), "{ }")
      writeFileSync(join(dir, "page.css"), "")
    })
    expect(await both).toBe("reload")
  } finally {
    live.close()
    rmSync(root, { recursive: true })
  }
})

test("an app's watch that can't start logs instead of rejecting", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-live-")))
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  const live = new LiveReload(join(root, "index.html"), {} as Pages, [
    app([join(root, "gone")]),
  ])
  try {
    await expect.poll(() => error.mock.calls.length).toBe(1)
  } finally {
    live.close()
    error.mockRestore()
    rmSync(root, { recursive: true })
  }
})

test("a request's header has the skill of the app the page is, or ah-page's", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-skill-")))
  process.env.XDG_STATE_HOME = join(root, "state")
  const [tracker, stack, plain] = ["tracker.html", "stack.html", "plain.html"].map((name) =>
    join(root, name),
  )
  const stackApp: PageApp = {
    skill: "ah-stack",
    routes: async () => null,
    watch: async (path) => (path === stack ? { dirs: [], data: () => false } : null),
  }
  const trackers = { statusOf: (path: string) => (path === tracker ? "active" : null) }
  const directory = new MemoryDirectory()
  const files = new Files(7420, pageFiles([stackApp], trackers), directory)

  const posts: string[] = []
  const inbox = join(root, "inbox.sock")
  const server = createServer((conn) => {
    let text = ""
    conn.on("data", (chunk) => (text += chunk))
    conn.on("end", () => (posts.push(text), conn.end()))
  })
  await new Promise<void>((resolve) => server.listen(inbox, resolve))
  directory.addresses.set("block:1", { harness: "claude", socket: inbox })
  try {
    for (const path of [tracker, stack, plain]) {
      directory.bindSubject(fileSubject(path), "block:1")
      await (await files.thread(path)).request({ kind: "chat", text: "hi", args: {} })
    }
    await vi.waitFor(() => expect(posts).toHaveLength(3))
    const skills = posts.map((p) => p.match(/load the \/([\w-]+) skill/)?.[1])
    expect(skills).toEqual(["ah-tracker", "ah-stack", "ah-page"])
  } finally {
    server.close()
    delete process.env.XDG_STATE_HOME
    rmSync(root, { recursive: true })
  }
})
