import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { App, AppOptions } from "@oxide/skepsis"
import { afterEach, beforeEach, expect, test } from "vitest"
import { resolveBinding } from "../../subjects/files/routes.ts"
import { MemoryDirectory } from "../../subjects/files/testing.ts"
import type { DiffSpec } from "./app.ts"
import { SkepsisView } from "./routes.ts"

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ah-skepsis-")))
  process.env.XDG_STATE_HOME = join(dir, "state")
})
afterEach(() => {
  delete process.env.XDG_STATE_HOME
  rmSync(dir, { recursive: true })
})

/** A stand-in for skepsis: each app answers with the request it saw */
function fake() {
  const made: AppOptions[] = []
  let fail = false
  const create = async (opts: AppOptions): Promise<App> => {
    made.push(opts)
    if (fail) throw new Error("no such revision")
    return {
      token: null,
      fetch: async (req) =>
        Response.json({ url: req.url, method: req.method, body: await req.text() }),
    }
  }
  return { made, create, failing: (f: boolean) => (fail = f) }
}

const spec = (rev: string): DiffSpec => ({
  cwd: "/repo",
  diff: { revisions: rev },
  page: "/repo/stack/index.html",
})
const noAgent = () => null
const noText = () => Promise.reject(new Error("no PR text diffs here"))
const rest = (path: string) => path.slice("/view/skepsis/".length)
const get = (view: SkepsisView, path: string, init?: RequestInit) =>
  view.handle(new Request(`http://127.0.0.1:7420${path}`, init), rest(path).split("?")[0])

test("a diff's page is served at the id open gives, and nothing else is", async () => {
  const { create } = fake()
  const view = new SkepsisView(async () => {}, noAgent, noText, create)
  const path = await view.open(spec("@"))
  expect(path).toMatch(/^\/view\/skepsis\/skepsis~[\w-]+~[\w-]+\/$/)
  expect((await get(view, path)).status).toBe(200)
  // The page's URLs are relative to it
  const bare = await get(view, path.slice(0, -1))
  expect(bare.headers.get("location")).toBe(path)
  const id = rest(path).slice(0, -1)
  const [, payload, signature] = id.split("~")
  const other = Buffer.from(JSON.stringify(spec("main"))).toString("base64url")
  for (const bad of [`skepsis~${other}~${signature}`, `other~${payload}~${signature}`])
    expect((await get(view, `/view/skepsis/${bad}/`)).status).toBe(404)
})

test("the app sees its own path, the query, and the body", async () => {
  const { create } = fake()
  const view = new SkepsisView(async () => {}, noAgent, noText, create)
  const path = await view.open(spec("@"))
  const res = await get(view, `${path}api/send?x=1`, { method: "POST", body: "hi" })
  expect(await res.json()).toEqual({
    url: "http://127.0.0.1:7420/api/send?x=1",
    method: "POST",
    body: "hi",
  })
})

test("the same diff has the same id and one app, and its Send goes to send", async () => {
  const { made, create } = fake()
  const sent: [DiffSpec, string][] = []
  const view = new SkepsisView(
    async (s, text) => void sent.push([s, text]),
    noAgent,
    noText,
    create,
  )
  expect(await view.open(spec("@"))).toBe(await view.open(spec("@")))
  expect(made).toHaveLength(1)
  expect(made[0]).toMatchObject({ cwd: "/repo", vcs: "jj", revisions: "@", guard: false })
  await (made[0].send as (p: { prompt: string }) => Promise<void>)({ prompt: "fix it" })
  expect(sent).toEqual([[spec("@"), "fix it"]])
})

test("a range's diff passes from, to, and interdiff on as skepsis takes them", async () => {
  const { made, create } = fake()
  const view = new SkepsisView(async () => {}, noAgent, noText, create)
  const range = { from: "a", to: "b", interdiff: true }
  await view.open({ ...spec("@"), diff: range })
  expect(made[0]).toMatchObject({ vcs: "jj", ...range })
  expect(made[0]).not.toHaveProperty("revisions")
})

test("the 17th diff forgets the one used longest ago, which comes back on its next request", async () => {
  const { made, create } = fake()
  const view = new SkepsisView(async () => {}, noAgent, noText, create)
  const paths = []
  for (let i = 0; i < 17; i++) paths.push(await view.open(spec(`r${i}`)))
  expect(made).toHaveLength(17)
  // r0 is forgotten, and r1, used again now, outlasts r2
  await get(view, paths[1])
  await view.open(spec("r17"))
  expect(made).toHaveLength(18)
  await get(view, paths[1])
  expect(made).toHaveLength(18)
  expect((await get(view, paths[0])).status).toBe(200)
  expect(made).toHaveLength(19)
})

test("a diff that fails isn't kept", async () => {
  const { made, create, failing } = fake()
  const view = new SkepsisView(async () => {}, noAgent, noText, create)
  failing(true)
  await expect(view.open(spec("nope"))).rejects.toThrow("no such revision")
  failing(false)
  await view.open(spec("nope"))
  expect(made).toHaveLength(2)
})

test("with skepsis itself, a jj repo's diff loads", async () => {
  const repo = join(dir, "repo")
  const jj = (...args: string[]) =>
    execFileSync("jj", args, {
      cwd: repo,
      env: { ...process.env, JJ_USER: "t", JJ_EMAIL: "t@example.com" },
    })
  execFileSync("jj", ["git", "init", repo])
  writeFileSync(join(repo, "a.txt"), "hello\n")
  jj("describe", "-m", "Add a")
  const view = new SkepsisView(async () => {}, noAgent, noText)
  const path = await view.open({
    cwd: repo,
    diff: { revisions: "@" },
    page: join(repo, "x.html"),
  })
  const page = await get(view, path)
  expect(page.headers.get("content-type")).toContain("text/html")
  // Its assets' names have a hash of their content, so they're kept for
  // good, and the page, whose name doesn't, isn't
  expect(page.headers.get("cache-control")).toBe(null)
  const script = (await page.text()).match(/src="\.\/(assets\/index-[\w-]{8}\.js)"/)![1]
  const asset = await get(view, `${path}${script}`)
  expect(asset.status).toBe(200)
  expect(asset.headers.get("etag")).toBe(`W/"skepsis/${script}"`)
  expect(asset.headers.get("cache-control")).toBe("max-age=31536000, immutable")
  const diff = await get(view, `${path}api/diff`)
  expect(diff.status).toBe(200)
  expect(await diff.text()).toContain("a.txt")
}, 20_000)

test("POST /view/skepsis/open mints a diff URL for ah tool diff", async () => {
  const { made, create } = fake()
  const sent: [DiffSpec, string][] = []
  const directory = new MemoryDirectory()
  const view = new SkepsisView(
    async (s, text) => void sent.push([s, text]),
    (binding) => resolveBinding(directory, binding),
    noText,
    create,
  )
  const open = (body: unknown) =>
    view.handle(
      new Request("http://127.0.0.1:7420/view/skepsis/open", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      "open",
    )
  // Default diff with an agent id
  const res = await open({ cwd: "/repo", address: null, agentId: "agent-1" })
  expect(res.status).toBe(200)
  const { url } = (await res.json()) as { url: string }
  expect(url).toMatch(/^\/view\/skepsis\/skepsis~/)
  expect(made[0]).toMatchObject({ cwd: "/repo", vcs: "jj", guard: false })
  expect(made[0]).not.toHaveProperty("revisions")
  await (made[0].send as (p: { prompt: string }) => Promise<void>)({ prompt: "nit" })
  expect(sent).toEqual([[{ cwd: "/repo", diff: {}, agent: "agent-1" }, "nit"]])
  // A revision or a range
  await open({ cwd: "/repo", address: null, diff: { rev: "@" } })
  await open({
    cwd: "/repo",
    address: null,
    diff: { from: "main", to: "@", interdiff: true },
  })
  expect(made.slice(1)).toMatchObject([
    { revisions: "@" },
    { from: "main", to: "@", interdiff: true },
  ])
  // The agent ah tool diff runs in, reachable where it says
  const address = { harness: "claude", socket: "/s/1.sock" }
  const agent = { harness: "claude", session: "s1", block: "block:1", process: null }
  await open({ cwd: "/repo", address, agent, diff: { rev: "x" } })
  expect(directory.addresses.get("block:1")).toEqual(address)
  await (made[3].send as (p: { prompt: string }) => Promise<void>)({ prompt: "x" })
  expect(sent[1]).toEqual([
    { cwd: "/repo", diff: { revisions: "x" }, agent: "block:1" },
    "x",
  ])
  // Rejects relative cwd, conflicting rev + from, or a malformed binding,
  // saying which rule a diff breaks
  expect((await open({ cwd: "relative", address: null })).status).toBe(400)
  const both = await open({ cwd: "/repo", address: null, diff: { rev: "@", from: "main" } })
  expect(both.status).toBe(400)
  expect(await both.text()).toBe("rev can't be combined with from, to, or interdiff")
  expect((await open({ cwd: "/repo", address: { harness: "nope" } })).status).toBe(400)
})

test("a PR text diff is made from the label and patch the stack gives, and sends as a page's does", async () => {
  const { made, create } = fake()
  const sent: [DiffSpec, string][] = []
  const asked: string[][] = []
  const patch = async () => ""
  const view = new SkepsisView(
    async (s, text) => void sent.push([s, text]),
    noAgent,
    async (page, tip) => {
      asked.push([page, tip])
      return { label: "#7 title and body: GitHub → one.md", patch }
    },
    create,
  )
  const text = { cwd: "/repo/notes", page: "/repo/notes/index.html", prText: "one" }
  const path = await view.open(text)
  expect(path).not.toBe(await view.open(spec("one")))
  expect(asked).toEqual([["/repo/notes/index.html", "one"]])
  expect(made[0]).toEqual({
    cwd: "/repo/notes",
    label: "#7 title and body: GitHub → one.md",
    patch,
    send: expect.any(Function),
    guard: false,
  })
  await (made[0].send as (p: { prompt: string }) => Promise<void>)({ prompt: "reword" })
  expect(sent).toEqual([[text, "reword"]])
})

test("with skepsis itself, a PR text diff loads, and is empty once the texts match", async () => {
  const notes = join(dir, "notes")
  let patch = [
    "--- a/one.md",
    "+++ b/one.md",
    "@@ -1,3 +1,3 @@",
    " # One",
    " ",
    "-On GitHub",
    "+In the file",
    "",
  ].join("\n")
  const view = new SkepsisView(
    async () => {},
    noAgent,
    async () => ({
      label: "#7 title and body: GitHub → one.md",
      patch: async () => patch,
    }),
  )
  const path = await view.open({
    cwd: notes,
    page: join(notes, "index.html"),
    prText: "one",
  })
  const diff = async () => {
    const res = await get(view, `${path}api/diff`)
    expect(res.status).toBe(200)
    return (await res.json()) as { patch: string }
  }
  const before = await diff()
  expect(before.patch).toContain("diff --git a/one.md b/one.md")
  expect(before.patch).toContain("+In the file")
  // As after a push while the page is open
  patch = ""
  expect((await diff()).patch).toBe("")
})
