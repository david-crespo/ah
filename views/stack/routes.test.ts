import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test, vi } from "vitest"
import type { Pages } from "../../subjects/files/files.ts"
import { presenter } from "../page/app.ts"
import { LiveReload } from "../page/files.ts"
import { STACK_FILE } from "./data.ts"
import { stackApp } from "./routes.ts"

const done = async () => new Response(null, { status: 204 })
const app = stackApp(done, done)

test("a stack's page is told its data changed, and to reload for anything else", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-live-")))
  const ops = join(root, ".jj", "repo", "op_heads", "heads")
  const dir = join(root, "notes")
  mkdirSync(ops, { recursive: true })
  mkdirSync(dir)
  writeFileSync(join(dir, STACK_FILE), "{}")
  const sent: string[] = []
  const pages = {
    broadcast: (m: string) => sent.push(JSON.parse(m).type),
  } as unknown as Pages
  const live = new LiveReload(join(dir, "index.html"), pages, [app])
  /** What the pages are sent after `change` */
  const after = async (change: () => void) => {
    sent.length = 0
    change()
    await expect.poll(() => sent).toHaveLength(1)
    return sent[0]
  }
  try {
    // Until the repo's watch is up, every change is a reload
    await sleep(200)
    expect(await after(() => writeFileSync(join(dir, "one.md"), "# One\n"))).toBe("data")
    expect(await after(() => writeFileSync(join(dir, STACK_FILE), "{ }"))).toBe("data")
    expect(await after(() => writeFileSync(join(ops, "abc"), ""))).toBe("data")
    expect(await after(() => writeFileSync(join(dir, "index.html"), ""))).toBe("reload")
  } finally {
    live.close()
    rmSync(root, { recursive: true })
  }
})

test("a stack in a workspace whose repo is gone logs instead of rejecting", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-live-")))
  mkdirSync(join(root, ".jj"))
  writeFileSync(join(root, ".jj", "repo"), "../gone/.jj/repo")
  writeFileSync(join(root, STACK_FILE), "{}")
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  const live = new LiveReload(join(root, "index.html"), {} as Pages, [app])
  try {
    await expect.poll(() => error.mock.calls.length).toBe(1)
  } finally {
    live.close()
    error.mockRestore()
    rmSync(root, { recursive: true })
  }
})

test("other pages aren't the app's", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-stack-")))
  const page = join(root, "index.html")
  try {
    expect(await app.watch!(page)).toBeNull()
  } finally {
    rmSync(root, { recursive: true })
  }
})

test("a PR's Body button opens a window, or remotely gives its Tailscale URL", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-stack-")))
  const page = join(root, "index.html")
  writeFileSync(
    join(root, STACK_FILE),
    JSON.stringify({ prs: [{ tip: "one", title: "One", body: "one.md" }] }),
  )
  const opened: string[] = []
  const present = presenter({ api: 7420, pages: 7421 }, true)
  const app = stackApp(
    (path, _agent, req) =>
      present(req, "api", `/${basename(path)}`, async () => {
        opened.push(path)
      }),
    done,
  )
  const post = (host: string) =>
    app.routes(
      "_ah/pr-body",
      new Request("http://127.0.0.1/", {
        method: "POST",
        headers: { host },
        body: JSON.stringify({ tip: "one" }),
      }),
      page,
      null,
    )
  try {
    expect((await post("127.0.0.1:7421"))?.status).toBe(204)
    expect(opened).toEqual([join(root, "one.md")])
    const body = await post("mac.ts.net:7421")
    expect(await body?.json()).toEqual({ url: "https://mac.ts.net:7420/one.md" })
    expect(opened).toHaveLength(1)
  } finally {
    rmSync(root, { recursive: true })
  }
})

test("a PR's Diff button opens its title and body diff in skepsis", async () => {
  const opened: unknown[] = []
  const app = stackApp(done, async (spec) => {
    opened.push(spec)
    return Response.json({ url: "/view/skepsis/x/" })
  })
  const post = (body: unknown) =>
    app.routes(
      "_ah/text-diff",
      new Request("http://127.0.0.1/", { method: "POST", body: JSON.stringify(body) }),
      "/repo/notes/index.html",
      null,
    )
  expect(await (await post({ tip: "one" }))?.json()).toEqual({ url: "/view/skepsis/x/" })
  expect(opened).toEqual([
    { cwd: "/repo/notes", page: "/repo/notes/index.html", prText: "one" },
  ])
  // From the file's to GitHub's, for a PR edited only on GitHub
  await post({ tip: "one", toGithub: true })
  expect(opened[1]).toMatchObject({ prText: "one", toGithub: true })
  expect((await post({ tip: 1 }))?.status).toBe(400)
  expect(opened).toHaveLength(2)
})
