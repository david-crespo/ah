import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"
import type { Pages } from "../../subjects/files/files.ts"
import { presenter } from "../page/app.ts"
import { LiveReload } from "../page/files.ts"
import { HOME_FILE } from "./data.ts"
import { homeApp } from "./routes.ts"

const opened: string[] = []
const present = presenter({ api: 7420, pages: 7421 }, true)
const app = homeApp(
  () => [],
  (path, _agent, req) =>
    present(
      req,
      path.endsWith(".html") ? "pages" : "api",
      `/${basename(path)}`,
      async () => {
        opened.push(path)
      },
    ),
)
const get = new Request("http://127.0.0.1/")
const post = (body: unknown, host = "127.0.0.1:7421") =>
  new Request("http://127.0.0.1/", {
    method: "POST",
    headers: { host },
    body: JSON.stringify(body),
  })

test("a home page is told its data changed, and to reload for anything else", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-home-")))
  const dir = join(root, "home")
  mkdirSync(dir)
  writeFileSync(join(dir, HOME_FILE), "{}")
  const sent: string[] = []
  const pages = {
    broadcast: (m: string) => sent.push(JSON.parse(m).type),
  } as unknown as Pages
  const live = new LiveReload(join(dir, "index.html"), pages, [app])
  const after = async (change: () => void) => {
    sent.length = 0
    change()
    await expect.poll(() => sent).toHaveLength(1)
    return sent[0]
  }
  try {
    // Until the app's watch is up, every change is a reload
    await sleep(200)
    expect(await after(() => writeFileSync(join(dir, HOME_FILE), "{ }"))).toBe("data")
    expect(await after(() => writeFileSync(join(root, "workstreams.md"), "#"))).toBe("data")
    expect(await after(() => writeFileSync(join(dir, "index.html"), ""))).toBe("reload")
  } finally {
    live.close()
    rmSync(root, { recursive: true })
  }
})

test("only a page with home.json next to it is the app's, and a bad one is still drawn", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-home-")))
  const page = join(root, "index.html")
  try {
    expect(await app.routes("_ah/home", get, page, null)).toBeNull()
    expect(await app.watch!(page)).toBeNull()
    writeFileSync(join(root, HOME_FILE), "not json")
    const res = await app.routes("_ah/home", get, page, null)
    expect(res?.status).toBe(200)
    expect((await res!.json()).errors).toHaveLength(2)
    expect(await app.routes("_ah/other", get, page, null)).toBeNull()
  } finally {
    rmSync(root, { recursive: true })
  }
})

test("a home page's buttons open what its home.json lists, if it's there, and nothing else", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-home-")))
  const page = join(root, "home", "index.html")
  mkdirSync(join(root, "home"))
  const open = async (body: unknown) => {
    const res = await app.routes("_ah/open", post(body), page, null)
    return res && res.status
  }
  try {
    expect(await open({ file: "plan.md" })).toBeNull()
    writeFileSync(
      join(root, "home", HOME_FILE),
      JSON.stringify({
        projects: [{ name: "ah", stack: "../stack/index.html" }],
        waiting: [{ id: "1", project: "ah", text: "Read", file: "plan.md", links: [] }],
      }),
    )
    // Listed, but not there yet
    expect(await open({ file: "plan.md" })).toBe(404)
    writeFileSync(join(root, "home", "plan.md"), "# Plan")
    mkdirSync(join(root, "stack"))
    writeFileSync(join(root, "stack", "index.html"), "")
    opened.length = 0
    expect(await open({ file: "plan.md" })).toBe(204)
    expect(await open({ project: "ah" })).toBe(204)
    expect(opened).toEqual([
      join(root, "home", "plan.md"),
      join(root, "stack", "index.html"),
    ])
    expect(await open({ file: join(root, "home", "plan.md") })).toBe(404)
    expect(await open({ project: "Docs" })).toBe(404)
    expect(opened).toHaveLength(2)
    // Remotely, the opener answers with the Tailscale URL instead of opening a window
    const doc = await app.routes(
      "_ah/open",
      post({ file: "plan.md" }, "mac.ts.net:7421"),
      page,
      null,
    )
    expect(await doc?.json()).toEqual({ url: "https://mac.ts.net:7420/plan.md" })
    const stack = await app.routes(
      "_ah/open",
      post({ project: "ah" }, "mac.ts.net:7421"),
      page,
      null,
    )
    expect(await stack?.json()).toEqual({ url: "https://mac.ts.net:7421/index.html" })
    expect(opened).toHaveLength(2)
  } finally {
    rmSync(root, { recursive: true })
  }
})
