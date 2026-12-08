import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Entry } from "jjack"
import { afterAll, beforeAll, expect, test } from "vitest"
import type { Output } from "../../platform/proc.ts"
import { STACK_FILE } from "./data.ts"
import { branchName } from "./message.ts"
import { stackApp } from "./routes.ts"

const done = async () => new Response(null, { status: 204 })

let root: string
let page: string
const jj = (...args: string[]) =>
  execFileSync("jj", ["--config", "user.email=t@t", "--config", "user.name=t", ...args], {
    cwd: root,
    stdio: "pipe",
  }).toString()
const commitId = (rev: string) => jj("log", "--no-graph", "-r", rev, "-T", "commit_id")
const write = (prs: Omit<Entry, "other">[]) =>
  writeFileSync(join(root, "notes", STACK_FILE), JSON.stringify({ prs }))

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ah-message-")))
  jj("git", "init")
  // So that checking out a commit leaves the stack file alone
  writeFileSync(join(root, ".gitignore"), "notes/\n")
  jj("commit", "-m", "Ignore notes")
  // jjack's trunk is main on origin, at that commit. The remote is in notes,
  // which jj ignores here.
  mkdirSync(join(root, "notes"))
  execFileSync("git", ["init", "--bare", "--quiet", join(root, "notes", "remote.git")])
  jj("git", "remote", "add", "origin", join(root, "notes", "remote.git"))
  jj("bookmark", "create", "main", "-r", "@-")
  jj("git", "push", "--bookmark", "main")
  for (const [name, bookmark] of [
    ["a", "one"],
    ["b", "two"],
  ]) {
    writeFileSync(join(root, `${name}.txt`), `${name}\n`)
    jj("commit", "-m", `Add ${name}`)
    jj("bookmark", "create", bookmark, "-r", "@-")
  }
  page = join(root, "notes", "index.html")
})

afterAll(() => rmSync(root, { recursive: true }))

/** A stack app whose ai answers `answer`, recording each call's arguments
 * and stdin */
function app(answer: Output) {
  const calls: { args: string[]; input: string }[] = []
  const ai = async (args: string[], input: string) => {
    calls.push({ args, input })
    return answer
  }
  const routes = stackApp(done, done, undefined, undefined, undefined, ai)
  /** What the page's route `sub` answers for `tip` */
  const ask = async (sub: string, tip: string | null) => {
    const req = new Request(`http://127.0.0.1:7521/view/page/stack-1/${sub}`, {
      method: "POST",
      body: JSON.stringify({ tip }),
    })
    const res = (await routes.routes(sub, req, page, null))!
    expect(res.status).toBe(200)
    return (await res.json()) as { message: string; name: string }
  }
  const draft = async (tip: string | null) => (await ask("_ah/push-message", tip)).message
  const name = async (tip: string) => (await ask("_ah/branch-name", tip)).name
  return { draft, name, calls }
}

const said = (stdout: string): Output => ({ success: true, code: 0, stdout, stderr: "" })

test("the draft comes from the interdiff since jjack's push, and is kept", async () => {
  const pushed = { one: commitId("one"), two: commitId("two") }
  write([
    { tip: "one", pr: 1, pushed: pushed.one },
    { tip: "two", pr: 2, pushed: pushed.two, title: "Two" },
  ])
  // two's line changes; one's doesn't
  jj("edit", "two")
  writeFileSync(join(root, "b.txt"), "B, louder\n")
  jj("new")
  const { draft, calls } = app(said('"Make b louder."\n'))
  // Nothing to draft from up to one, so no call, and jjack picks the message
  expect(await draft("one")).toBe("")
  expect(calls).toEqual([])
  expect(await draft("two")).toBe("Make b louder")
  expect(calls).toHaveLength(1)
  expect(calls[0].args).toEqual(["-m", "neon", "-q", "--raw", "--ephemeral"])
  const { input } = calls[0]
  expect(input).toMatch(/^Write the message for a commit that updates a pull request/)
  expect(input).toContain("## Two\n\ndiff --git a/b.txt b/b.txt")
  expect(input).toContain("+B, louder")
  // The same PRs changed the same way, from Push all
  expect(await draft(null)).toBe("Make b louder")
  expect(calls).toHaveLength(1)
})

test("a failed or empty draft is empty, and isn't kept", async () => {
  const pushed = commitId("two")
  write([{ tip: "one" }, { tip: "two", pr: 2, pushed }])
  jj("edit", "two")
  writeFileSync(join(root, "b.txt"), "B, louder still\n")
  jj("new")
  const failed = app({ success: false, code: null, stdout: "", stderr: "" })
  expect(await failed.draft("two")).toBe("")
  const empty = app(said("\n"))
  expect(await empty.draft("two")).toBe("")
  expect([failed.calls.length, empty.calls.length]).toEqual([1, 1])
})

test("PRs only rebased since their push draft nothing, with no call", async () => {
  write([
    { tip: "one", pr: 1, pushed: commitId("one") },
    { tip: "two", pr: 2, pushed: commitId("two") },
  ])
  // Then main moves on, and the stack moves onto it
  jj("new", "main")
  writeFileSync(join(root, "m.txt"), "m\n")
  jj("commit", "-m", "On main")
  jj("bookmark", "move", "main", "--to", "@-")
  jj("git", "push", "--bookmark", "main")
  jj("rebase", "-b", "two", "-d", "main")
  const { draft, calls } = app(said("Never asked"))
  expect(await draft("two")).toBe("")
  expect(calls).toEqual([])
})

test("a branch name is drafted from the PR's title, body, commits, and stack, and cleaned up", async () => {
  const change = jj("log", "--no-graph", "-r", "two", "-T", "change_id.short(12)")
  write([
    { tip: "one", title: "One" },
    { tip: change, body: "two.md" },
  ])
  writeFileSync(join(root, "notes", "two.md"), "# Make b louder\n\nSo it's heard.\n")
  const { name, calls } = app(said("`Feature/Louder B_Output.`\n\nIt makes b louder.\n"))
  expect(await name(change)).toBe("louder-b-output")
  expect(calls[0].args).toEqual(["-m", "neon", "-q", "--raw", "--ephemeral"])
  expect(calls[0].input).toBe(
    [
      "Name the git branch for a pull request: two to four words in kebab-case, at most about 30 characters, using only lowercase ASCII letters, digits, and hyphens, saying what the pull request does. No prefix, no quotes, no explanation, nothing else.",
      "Below are the pull request's title, its description if it has one, and the descriptions of its commits. When it's one of a stack, the stack's pull requests are listed too, from the bottom up, some with the branch they already have. Name this one for what sets it apart from the others, in keeping with their branches.",
      "## Title",
      "Make b louder",
      "## Description",
      "# Make b louder\n\nSo it's heard.",
      "## Commits",
      "Add b",
      "## Stack",
      "1. One (branch one)\n2. Make b louder (this one)",
    ].join("\n\n"),
  )
  // A failed or unusable answer leaves the field empty, as does a tip no PR has
  const failed = app({ success: false, code: null, stdout: "", stderr: "" })
  expect(await failed.name(change)).toBe("")
  expect(await app(said("Here's one: louder-b\n")).name(change)).toBe("")
  const none = app(said("never-asked"))
  expect(await none.name("other")).toBe("")
  expect(none.calls).toEqual([])
})

test("a body that's a link to a key reads as missing, so the ai never gets it", async () => {
  const change = jj("log", "--no-graph", "-r", "two", "-T", "change_id.short(12)")
  write([{ tip: change, title: "Louder", body: "key.md" }])
  writeFileSync(join(root, "notes", "id_ed25519"), "# Secret\n\nSECRET\n")
  symlinkSync(join(root, "notes", "id_ed25519"), join(root, "notes", "key.md"))
  const { name, calls } = app(said("louder-b\n"))
  expect(await name(change)).toBe("louder-b")
  expect(calls[0].input).toContain("## Title\n\nLouder")
  expect(calls[0].input).not.toContain("SECRET")
})

test("branchName takes lowercase words joined by hyphens, cut at a word to 30 characters", () => {
  expect(branchName("api-version-range-errors")).toBe("api-version-range-errors")
  expect(branchName("spr/Range Errors")).toBe("range-errors")
  expect(branchName("better-error-messages-for-old-api-clients")).toBe(
    "better-error-messages-for-old",
  )
  expect(branchName("pneumonoultramicroscopicsilicovolcano")).toBe("")
  expect(branchName("café-names")).toBe("")
  expect(branchName("range--errors")).toBe("")
  expect(branchName("")).toBe("")
})
