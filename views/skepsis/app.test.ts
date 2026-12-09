import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"
import { presenter } from "../page/app.ts"
import { WORKSPACES_FILE } from "../workspaces/app.ts"
import { diffApp, diffArgs, type DiffSpec } from "./app.ts"

let root: string
let page: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ah-diff-")))
  mkdirSync(join(root, ".jj/repo"), { recursive: true })
  mkdirSync(join(root, "notes"))
  page = join(root, "notes", "index.html")
})
afterEach(() => rmSync(root, { recursive: true }))

/** The app, and the diffs it opened */
function app() {
  const opened: DiffSpec[] = []
  const routes = diffApp(async (spec) => {
    opened.push(spec)
    return new Response(null, { status: 204 })
  })
  const post = (body: unknown, sub = "_ah/skepsis") =>
    routes.routes(
      sub,
      new Request("http://127.0.0.1/", { method: "POST", body: JSON.stringify(body) }),
      page,
      null,
    )
  return { opened, post }
}

test("diffArgs takes a revision, a range, or nothing for the default, and no flags", () => {
  expect(diffArgs({ rev: "ktxrpslz" })).toEqual({ revisions: "ktxrpslz" })
  expect(diffArgs({ rev: "trunk()..@ & ~empty()" })).toEqual({
    revisions: "trunk()..@ & ~empty()",
  })
  expect(diffArgs({})).toEqual({})
  expect(diffArgs({ cwd: "/repo" })).toEqual({})
  expect(diffArgs({ from: "one" })).toStrictEqual({ from: "one", interdiff: false })
  expect(diffArgs({ to: "two" })).toStrictEqual({ to: "two", interdiff: false })
  expect(diffArgs({ from: "one", interdiff: true })).toStrictEqual({
    from: "one",
    interdiff: true,
  })
  expect(diffArgs({ from: "one", to: "two" })).toEqual({
    from: "one",
    to: "two",
    interdiff: false,
  })
  expect(diffArgs({ from: "one", to: "two", interdiff: true })).toEqual({
    from: "one",
    to: "two",
    interdiff: true,
  })
  const notRevision =
    "rev, from, and to must be revisions: one line of up to 500 characters, not starting with - or whitespace"
  for (const [body, message] of [
    [null, "a diff request must be a JSON object"],
    ["ktxr", "a diff request must be a JSON object"],
    [{ rev: "" }, notRevision],
    [{ rev: "--send=sh" }, notRevision],
    [{ rev: " -x" }, notRevision],
    [{ rev: "a\nb" }, notRevision],
    [{ rev: 1 }, notRevision],
    [{ rev: "x".repeat(501) }, notRevision],
    [{ from: "-x", to: "two" }, notRevision],
    [{ from: "one", to: "-x" }, notRevision],
    [{ rev: "@", from: "one" }, "rev can't be combined with from, to, or interdiff"],
    [{ rev: "@", interdiff: true }, "rev can't be combined with from, to, or interdiff"],
    [{ interdiff: true }, "interdiff needs from, to, or both"],
    [{ from: "one", to: "two", interdiff: "yes" }, "interdiff must be true or false"],
  ] as const) {
    expect(diffArgs(body)).toEqual(message)
  }
})

test("a page opens diffs in its own workspace and its repo's others", async () => {
  // A secondary workspace, whose .jj/repo is a file with the repo dir's path
  const second = join(root, "second")
  mkdirSync(join(second, ".jj"), { recursive: true })
  writeFileSync(join(second, ".jj/repo"), "../../.jj/repo")
  const { opened, post } = app()
  expect((await post({ rev: "@" }))?.status).toBe(204)
  expect((await post({ cwd: second, rev: "@" }))?.status).toBe(204)
  expect(opened).toEqual([
    { cwd: root, diff: { revisions: "@" }, page },
    { cwd: second, diff: { revisions: "@" }, page },
  ])
  for (const cwd of ["/elsewhere", join(root, "notes"), `${root}/notes/..`, 1])
    expect((await post({ cwd, rev: "@" }))?.status).toBe(403)
  const bad = await post({ rev: "-x" })
  expect(bad?.status).toBe(400)
  expect(await bad?.text()).toMatch(/^rev, from, and to must be revisions/)
  expect(await post({ rev: "@" }, "_ah/other")).toBeNull()
  expect(opened).toHaveLength(2)
})

test("a page opens diffs in the workspaces its workspaces.json lists", async () => {
  writeFileSync(
    join(root, "notes", WORKSPACES_FILE),
    JSON.stringify({ workspaces: ["/w/one"] }),
  )
  const { opened, post } = app()
  const range = { from: "a", to: "b", interdiff: true }
  expect((await post({ cwd: "/w/one", ...range }))?.status).toBe(204)
  expect(opened).toEqual([{ cwd: "/w/one", diff: range, page }])
  for (const cwd of ["/w/two", "/w/one/.."])
    expect((await post({ cwd, rev: "@" }))?.status).toBe(403)
  expect(opened).toHaveLength(1)
})

test("a workspaces.json that isn't a list of workspaces says so", async () => {
  writeFileSync(join(root, "notes", WORKSPACES_FILE), JSON.stringify({ workspaces: "/w" }))
  const res = await app().post({ cwd: "/w", rev: "@" })
  expect(res?.status).toBe(500)
  expect(await res?.text()).toContain("workspaces")
})

test("a remote diff request gets its Tailscale URL instead of opening a window", async () => {
  const opened: string[] = []
  const present = presenter({ api: 7420, pages: 7421 }, true)
  const routes = diffApp((spec, req) =>
    present(
      req,
      "api",
      `/diff/${"diff" in spec && "revisions" in spec.diff ? spec.diff.revisions : ""}/`,
      async (url) => {
        opened.push(url)
      },
    ),
  )
  const post = (host: string) =>
    routes.routes(
      "_ah/skepsis",
      new Request("http://127.0.0.1/", {
        method: "POST",
        headers: { host },
        body: JSON.stringify({ rev: "one" }),
      }),
      page,
      null,
    )
  expect((await post("127.0.0.1:7421"))?.status).toBe(204)
  expect(opened).toEqual(["http://127.0.0.1:7420/diff/one/"])
  const remote = await post("mac.ts.net:7421")
  expect(await remote?.json()).toEqual({ url: "https://mac.ts.net:7420/diff/one/" })
  expect(opened).toHaveLength(1)
})
