import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  entryText,
  JjackError,
  type LandResult,
  type PullRequestResult,
  type Status,
  type StatusEntry,
  type SubmitResult,
  type SyncResult,
} from "jjack"
import { afterAll, beforeAll, expect, test } from "vitest"
import type { Question } from "../../platform/ask.ts"
import { parseStackFile, STACK_FILE } from "./data.ts"
import type { GhRun } from "./github.ts"
import { type Jjack, readStatus } from "./jjack.ts"
import { stackApp } from "./routes.ts"

const done = async () => new Response(null, { status: 204 })

let root: string
let notes: string
let file: string
let page: string

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ah-jjack-")))
  execFileSync("jj", ["git", "init"], { cwd: root, stdio: "pipe" })
  notes = join(root, "notes")
  mkdirSync(notes)
  const prs = [{ tip: "one", pr: 5 }, { tip: "two" }, { tip: "three", pr: 7 }]
  file = join(notes, STACK_FILE)
  writeFileSync(file, JSON.stringify({ prs }))
  page = join(notes, "index.html")
})

afterAll(() => rmSync(root, { recursive: true }))

/** Status as jjack would have it for the file, with what ah's server reads
 * of it: one and three are open on GitHub and two is new */
const entry = (tip: string, pr: number | null) =>
  ({
    tip,
    pr,
    merged: false,
    title: tip[0].toUpperCase() + tip.slice(1),
    ...(pr ? { state: "open" } : {}),
  }) as StatusEntry
const STATUS: Status = {
  file: "stack.json",
  trunk: "main@origin",
  entries: [entry("one", 5), entry("two", null), entry("three", 7)],
  problems: [],
}

/** A pull request in a submit's result, with what ah's server reads of it */
const pullRequest = (
  label: string,
  number: number | null,
  action: PullRequestResult["action"],
  text: PullRequestResult["text"] = null,
  updates: PullRequestResult["updates"] = action === "update" ? ["push"] : [],
) =>
  ({
    label,
    number,
    action,
    text,
    updates,
    title: label[0].toUpperCase() + label.slice(1),
  }) as PullRequestResult

/** A submit's dry run of the same stack, bottom first: one has an edit to
 * push, two is new, and three is up to date */
const plan = (...pullRequests: PullRequestResult[]): SubmitResult => ({
  dryRun: true,
  pullRequests,
  stacks: [],
})
const PLAN = plan(
  pullRequest("one", 5, "update", "title and body"),
  pullRequest("two", null, "create"),
  pullRequest("three", 7, "none"),
)

type Call = { command: string; root: string; file: string; options?: object }

/** A stack app whose window's sheet answers `answer` (null: there's no
 * window) and records what it asked. Its jjack answers a copy of
 * `repo.status` to status and of `repo.plan` to a submit's dry run, throwing
 * it if it's an error, and a test may change either while the sheet is up. A
 * real submit, land, or sync writes a line to its output, then throws `fail`
 * if there is one. ah reads none of their results. `runs` has each of those
 * calls. */
function app(
  answer: (q: Question) => Promise<boolean | null> | boolean | null,
  {
    status = STATUS,
    plan = PLAN,
    fail,
  }: { status?: Status; plan?: SubmitResult | JjackError; fail?: Error } = {},
) {
  const repo = { status, plan }
  const asked: Question[] = []
  const planned: Call[] = []
  const runs: Call[] = []
  const jjack: Jjack = {
    status: async () => structuredClone(repo.status),
    async submit(root, file, options, out) {
      if (options.dryRun) {
        planned.push({ command: "submit", root, file, options })
        if (repo.plan instanceof JjackError) throw repo.plan
        return structuredClone(repo.plan)
      }
      runs.push({ command: "submit", root, file, options })
      out.line("🔁", "Pushing one")
      if (fail) throw fail
      return {} as SubmitResult
    },
    async land(root, file, options, out) {
      runs.push({ command: "land", root, file, options })
      out.line("🛬", "Landed #5")
      return {} as LandResult
    },
    async sync(root, file, out) {
      runs.push({ command: "sync", root, file })
      out.line("🧹", "Synced")
      return {} as SyncResult
    },
    bookmarkBranch: async (_root, name) => ({ branch: `spr/${name}`, onRemote: false }),
  }
  const confirm = async (_page: URL, q: Question) => {
    asked.push(q)
    return await answer(q)
  }
  const routes = stackApp(done, done, confirm, jjack)
  const run = async (
    command: string,
    tip: string | null,
    message = "",
    overwrite = false,
  ) => {
    const req = new Request("http://127.0.0.1:7521/view/page/stack-1/_ah/jjack", {
      method: "POST",
      body: JSON.stringify({ command, tip, message, overwrite }),
    })
    const res = (await routes.routes("_ah/jjack", req, page, null))!
    return { status: res.status, text: await res.text() }
  }
  const push = (tip: string | null, message = "", overwrite = false) =>
    run("submit", tip, message, overwrite)
  return { run, push, asked, planned, runs, repo }
}

test("Push shows jjack's dry run, then submits up to the PR", async () => {
  const { push, asked, planned, runs } = app(() => true)
  const res = await push("three", "Address review")
  expect(res.status).toBe(200)
  expect(JSON.parse(res.text)).toEqual({ done: true, output: "🔁  Pushing one" })
  expect(planned[0].options).toEqual({
    upto: "three",
    overwriteGithub: false,
    dryRun: true,
  })
  // Newest first, leaving out three, which is up to date
  expect(asked[0]).toEqual({
    heading: "Push 2 PRs?",
    notes: ["Message for the commits that update open PRs:", "Address review"],
    rows: [
      { id: "new", text: "Two: open a pull request" },
      { id: "#5", text: "One: push the changes, update the title and body" },
    ],
    more: 0,
    button: "Push",
  })
  // Again after the yes, the same as the sheet showed
  expect(planned).toHaveLength(2)
  const options = { upto: "three", overwriteGithub: false, message: "Address review" }
  expect(runs).toEqual([{ command: "submit", root, file, options }])
})

test("Use the file's pushes over titles and bodies edited on GitHub", async () => {
  const { push, asked, planned, runs } = app(() => true)
  expect((await push("three", "Address review", true)).status).toBe(200)
  expect(planned[0].options).toEqual({ upto: "three", overwriteGithub: true, dryRun: true })
  expect(asked[0].notes).toEqual([
    "Titles and bodies edited on GitHub are replaced with the stack file's.",
    "Message for the commits that update open PRs:",
    "Address review",
  ])
  const options = { upto: "three", overwriteGithub: true, message: "Address review" }
  expect(runs).toEqual([{ command: "submit", root, file, options }])
})

test("Push all has no upto, and an empty message sends none", async () => {
  const { push, asked, runs } = app(() => true)
  expect((await push(null)).status).toBe(200)
  // jjack picks the message, so the sheet has none to show
  expect(asked[0].notes).toEqual([])
  expect(runs[0].options).toEqual({
    upto: undefined,
    overwriteGithub: false,
    message: undefined,
  })
})

test("a row says what its push does, with a message only for an update", async () => {
  const fresh = app(() => false, { plan: plan(pullRequest("two", null, "create")) })
  await fresh.push("two", "Address review")
  expect(fresh.asked[0]).toMatchObject({
    heading: "Push Two?",
    notes: [],
    rows: [{ id: "new", text: "Two: open a pull request" }],
  })
  const one = pullRequest("one", 5, "update", null, ["merge", "retarget"])
  const moved = app(() => false, { plan: plan(one) })
  await moved.push("one")
  expect(moved.asked[0].rows).toEqual([
    { id: "#5", text: "One: merge in what's below it, retarget it" },
  ])
})

test("cancelling runs nothing but the dry run", async () => {
  const { push, planned, runs } = app(() => false)
  const res = await push("one")
  expect(JSON.parse(res.text)).toMatchObject({ done: false })
  expect(planned).toHaveLength(1)
  expect(runs).toEqual([])
})

test("a page with no window of ah's to ask in can't push", async () => {
  const { push, runs } = app(() => null)
  const res = await push("one")
  expect(res.status).toBe(409)
  expect(res.text).toContain("ah's window")
  expect(runs).toEqual([])
})

test("a dry run that refuses, or has nothing to do, refuses the push before the sheet", async () => {
  const message =
    "stack.json has 1 problem:\n- The tip 'two' is not a local bookmark or a change ID."
  const refused = app(() => true, { plan: new JjackError("problems", message) })
  expect(await refused.push("three")).toEqual({ status: 409, text: message })
  const upToDate = app(() => true, { plan: plan(pullRequest("one", 5, "none")) })
  expect(await upToDate.push("one")).toEqual({
    status: 409,
    text: "Nothing to push: it's all up to date",
  })
  for (const { asked, runs } of [refused, upToDate]) expect([asked, runs]).toEqual([[], []])
})

test("a second push while one's sheet is up is refused", async () => {
  const answer = Promise.withResolvers<boolean>()
  const { push, asked } = app(() => answer.promise)
  const first = push("one")
  await expect.poll(() => asked.length).toBe(1)
  expect((await push("one")).status).toBe(409)
  answer.resolve(false)
  expect((await first).status).toBe(200)
})

test("Land lands the PRs up to one, once they're all on GitHub", async () => {
  const { run, asked, runs } = app(() => true)
  expect(await run("land", "three")).toEqual({
    status: 409,
    text: "Two isn't on GitHub yet",
  })
  expect((await run("land", "other")).status).toBe(404)
  const res = await run("land", "one")
  expect(JSON.parse(res.text)).toEqual({ done: true, output: "🛬  Landed #5" })
  expect(asked).toEqual([
    {
      heading: "Land One?",
      notes: ["It's squash-merged on GitHub, then the stack is synced."],
      rows: [{ id: "#5", text: "One" }],
      more: 0,
      button: "Land",
    },
  ])
  expect(runs).toEqual([{ command: "land", root, file, options: { upto: "one" } }])
})

test("Sync lists the PRs merged on GitHub, and syncs", async () => {
  const merged = { ...STATUS.entries[0], state: "merged" as const }
  const status = { ...STATUS, entries: [merged, ...STATUS.entries.slice(1)] }
  const { run, asked, runs } = app(() => true, { status })
  const res = await run("sync", null)
  expect(JSON.parse(res.text)).toEqual({ done: true, output: "🧹  Synced" })
  expect(asked[0]).toMatchObject({
    heading: "Sync the stack?",
    rows: [{ id: "#5", text: "One" }],
    button: "Sync",
  })
  expect(runs).toEqual([{ command: "sync", root, file }])
})

test("a stack that changed while the sheet was up runs nothing", async () => {
  const pushed = app(() => {
    pushed.repo.plan = plan(pullRequest("one", 5, "update", "title and body"))
    return true
  })
  expect(await pushed.push("three")).toEqual({
    status: 409,
    text: "The stack changed while the question was open, so nothing was pushed",
  })
  const changed = { ...STATUS, entries: [{ ...entry("one", 5), commit: "abc" }] }
  const landed = app(() => {
    landed.repo.status = changed
    return true
  })
  expect(await landed.run("land", "one")).toEqual({
    status: 409,
    text: "The stack changed while the question was open, so nothing was landed",
  })
  const synced = app(() => {
    synced.repo.status = changed
    return true
  })
  expect((await synced.run("sync", null)).text).toBe(
    "The stack changed while the question was open, so nothing was synced",
  )
  for (const { runs } of [pushed, landed, synced]) expect(runs).toEqual([])
})

test("a run that fails answers 500 with its output and why", async () => {
  const fail = new JjackError("remote_changes", "#5 changed on GitHub", {
    fix: ["jjack sync stack.json", "jjack submit stack.json"],
  }).context("Nothing was pushed for #5")
  const { push } = app(() => true, { fail })
  expect(await push("one")).toEqual({
    status: 500,
    text: [
      "🔁  Pushing one",
      "  🛑  #5 changed on GitHub",
      "  🛑  Nothing was pushed for #5",
    ].join("\n"),
  })
  // Anything else is one line
  const other = app(() => true, { fail: new Error("boom") })
  expect(await other.push("one")).toEqual({
    status: 500,
    text: "🔁  Pushing one\n  🛑  boom",
  })
})

test("naming a branch puts a bookmark on the tip's change and makes it the tip, or refuses", async () => {
  // A repo with main pushed to origin, which jjack's trunk is, and three
  // commits above it. The stack's directory, with the remote, is ignored.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ah-name-")))
  const jj = (...args: string[]) =>
    execFileSync("jj", ["--config", "user.email=t@t", "--config", "user.name=t", ...args], {
      cwd: dir,
      stdio: "pipe",
    }).toString()
  const notes = join(dir, "notes")
  jj("git", "init")
  writeFileSync(join(dir, ".gitignore"), "notes/\n")
  jj("commit", "-m", "Ignore notes")
  mkdirSync(notes)
  execFileSync("git", ["init", "--bare", "--quiet", join(notes, "remote.git")])
  jj("git", "remote", "add", "origin", join(notes, "remote.git"))
  jj("bookmark", "create", "main", "-r", "@-")
  jj("git", "push", "--bookmark", "main")
  const change: Record<string, string> = {}
  for (const name of ["a", "b", "c"]) {
    writeFileSync(join(dir, `${name}.txt`), `${name}\n`)
    jj("commit", "-m", `Add ${name}`)
    change[name] = jj("log", "--no-graph", "-r", "@-", "-T", "change_id.short(12)")
  }
  jj("bookmark", "create", "one", "-r", change.a)
  // As jjack writes it: one is open, two is new with a change ID for its tip
  // and a key jjack doesn't know, and three is open with a change ID for its
  // tip
  const stack = (two: string) =>
    JSON.stringify(
      {
        prs: [
          { tip: "one", title: "One", pr: 5 },
          { tip: two, title: "Two", reviewers: ["someone"] },
          { tip: change.c, title: "Three", pr: 7 },
        ],
        notes: ["A note"],
        title: "S",
      },
      null,
      2,
    ) + "\n"
  const file = join(notes, STACK_FILE)
  writeFileSync(file, stack(change.b))
  const status: Status = {
    ...STATUS,
    entries: [
      { ...entry("one", 5), branch: "spr/one-branch" },
      { ...entry("two", null), tip: change.b, branch: "spr/two-from-the-title" },
      { ...entry("three", 7), tip: change.c, branch: "spr/three" },
    ],
  }
  const jjack = {
    status: async () => status,
    bookmarkBranch: async (_root: string, name: string) => ({
      branch: `spr/${name}`,
      onRemote: name === "on-remote",
    }),
  } as unknown as Jjack
  const routes = stackApp(done, done, undefined, jjack)
  const name = async (body: unknown) => {
    const req = new Request("http://127.0.0.1:7521/view/page/stack-1/_ah/name-branch", {
      method: "POST",
      body: JSON.stringify(body),
    })
    const res = (await routes.routes(
      "_ah/name-branch",
      req,
      join(notes, "index.html"),
      null,
    ))!
    return { status: res.status, text: await res.text() }
  }
  // The local ones, without any the user's jj config tracks on origin
  const bookmarks = () => jj("bookmark", "list", "-T", 'if(!remote, name ++ "\\n")')
  try {
    const refusals = [
      [{ tip: change.b }, 400, "bad request"],
      [{ tip: change.b, name: "two words" }, 400, "isn't a bookmark name"],
      [{ tip: change.b, name: "-x" }, 400, "isn't a bookmark name"],
      [{ tip: change.b, name: "one" }, 409, "There's a bookmark named one already"],
      [
        { tip: change.b, name: "on-remote" },
        409,
        "spr/on-remote, named for on-remote, is on the remote",
      ],
      [{ tip: change.b, name: "one-branch" }, 409, "is the branch of #5"],
      // A bookmark's PR, and an open PR, whose branch can't change
      [{ tip: "one", name: "uno" }, 409, "Only a new PR whose tip is a change ID"],
      [{ tip: change.c, name: "tres" }, 409, "Only a new PR whose tip is a change ID"],
      [{ tip: "other", name: "other" }, 404, "not a PR in this stack"],
    ] as const
    for (const [body, code, text] of refusals) {
      const res = await name(body)
      expect(res.status).toBe(code)
      expect(res.text).toContain(text)
    }
    expect(readFileSync(file, "utf8")).toBe(stack(change.b))
    expect(bookmarks()).toBe("main\none\n")

    expect(await name({ tip: change.b, name: " louder-b " })).toEqual({
      status: 204,
      text: "",
    })
    expect(jj("log", "--no-graph", "-r", "louder-b", "-T", "change_id.short(12)")).toBe(
      change.b,
    )
    // Only the tip changed
    expect(readFileSync(file, "utf8")).toBe(stack("louder-b"))
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("Take GitHub's writes GitHub's title and body in the form the entry has, once confirmed", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ah-take-")))
  const jj = (...args: string[]) => execFileSync("jj", args, { cwd: dir, stdio: "pipe" })
  jj("git", "init")
  jj("git", "remote", "add", "origin", "https://github.com/o/r")
  // A body with a heading, a body under the title key, a title key with no
  // body file, and a PR not on GitHub yet
  const prs = [
    { tip: "heading", body: "heading.md", pr: 1, synced: "sha256:x" },
    { tip: "keyed", title: "Keyed", body: "keyed.md", pr: 2, reviewers: ["someone"] },
    { tip: "bare", title: "Bare", pr: 3 },
    { tip: "fresh", title: "Fresh" },
  ]
  const stack = JSON.stringify({ prs, title: "S" }, null, 2) + "\n"
  const stackFile = join(dir, STACK_FILE)
  writeFileSync(stackFile, stack)
  writeFileSync(join(dir, "heading.md"), "# Heading here\n\nText here\n")
  writeFileSync(join(dir, "keyed.md"), "Text here\n")
  // GitHub's, by number, as GitHub has them now
  const github: Record<string, { title: string; body: string }> = {
    1: { title: " Heading on GitHub ", body: "\r\nText\r\non GitHub\r\n" },
    2: { title: "Keyed on GitHub", body: "Text on GitHub" },
    3: { title: "Bare on GitHub", body: "" },
  }
  const gh: GhRun = async (...args) => {
    const vars = args.map((a) => a.match(/^(p\d+)=(\d+)$/)).filter((m) => m !== null)
    const pr = (n: string) => ({
      number: Number(n),
      url: "",
      state: "OPEN",
      isDraft: false,
      reviewDecision: null,
      commits: { nodes: [] },
      ...github[n],
    })
    const repository = Object.fromEntries(vars.map(([, alias, n]) => [alias, pr(n)]))
    const stdout = JSON.stringify({ data: { repository } })
    return { success: true, code: 0, stdout, stderr: "" }
  }
  let answer: boolean | null = true
  const asked: Question[] = []
  const confirm = async (_page: URL, q: Question) => {
    asked.push(q)
    return answer
  }
  const routes = stackApp(done, done, confirm, {} as Jjack, gh)
  const take = async (tip: string) => {
    const req = new Request("http://127.0.0.1:7521/view/page/stack-1/_ah/take-github", {
      method: "POST",
      body: JSON.stringify({ tip }),
    })
    const res = (await routes.routes(
      "_ah/take-github",
      req,
      join(dir, "index.html"),
      null,
    ))!
    return { status: res.status, text: await res.text() }
  }
  const read = (name: string) => readFileSync(join(dir, name), "utf8")
  /** The entry's title and body as jjack reads them */
  const text = async (tip: string) =>
    (
      await entryText(
        parseStackFile(read(STACK_FILE)).prs.find((e) => e.tip === tip)!,
        dir,
      )
    ).text
  try {
    // Outside ah's window, or cancelled, it writes nothing
    answer = null
    expect(await take("heading")).toMatchObject({ status: 409 })
    answer = false
    expect(JSON.parse((await take("keyed")).text)).toMatchObject({ done: false })
    expect(read("heading.md")).toBe("# Heading here\n\nText here\n")
    expect(read("keyed.md")).toBe("Text here\n")
    expect(read(STACK_FILE)).toBe(stack)
    expect(asked[1]).toEqual({
      heading: "Replace the file's title and body with GitHub's?",
      notes: [
        "GitHub's title and body are written to keyed.md and stack.json. Edits made here since the last push are lost.",
      ],
      rows: [{ id: "#2", text: "Keyed on GitHub" }],
      more: 0,
      button: "Replace",
    })

    answer = true
    // A heading stays a heading, and the stack file is as it was
    expect(await take("heading")).toEqual({
      status: 200,
      text: JSON.stringify({
        done: true,
        output: "Took the title and body of #1 from GitHub",
      }),
    })
    expect(read("heading.md")).toBe("# Heading on GitHub\n\nText\non GitHub\n")
    expect(read(STACK_FILE)).toBe(stack)
    expect(await text("heading")).toEqual({
      title: "Heading on GitHub",
      body: "Text\non GitHub",
    })
    // A title key stays the title, with only it changed in the stack file
    expect((await take("keyed")).status).toBe(200)
    expect(read("keyed.md")).toBe("Text on GitHub\n")
    expect(await text("keyed")).toEqual({
      title: "Keyed on GitHub",
      body: "Text on GitHub",
    })
    // With no body file, an empty body only changes the title key
    expect((await take("bare")).status).toBe(200)
    const written = (title: string) =>
      JSON.parse(read(STACK_FILE)).prs.find((e: { tip: string }) => e.tip === title)
    expect(written("keyed")).toEqual({ ...prs[1], title: "Keyed on GitHub" })
    expect(written("bare")).toEqual({ ...prs[2], title: "Bare on GitHub" })
    // But a body has nowhere to go, and a PR not on GitHub has none to take
    github[3].body = "A body"
    const before = read(STACK_FILE)
    expect(await take("bare")).toMatchObject({
      status: 409,
      text: expect.stringContaining("no body file"),
    })
    expect(await take("fresh")).toMatchObject({
      status: 409,
      text: "fresh has no PR on GitHub",
    })
    expect(await take("other")).toMatchObject({ status: 404 })
    expect(read(STACK_FILE)).toBe(before)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("readStatus asks jjack, keeps what it says, and doesn't keep a failure", async () => {
  const calls: string[] = []
  let answer: () => Promise<Status> = async () => STATUS
  const jjack = {
    status: async (_root: string, file: string) => {
      calls.push(file)
      return answer()
    },
  } as Jjack
  // A page of its own, so nothing else has cached its status
  const other = join(root, "other")
  mkdirSync(other)
  writeFileSync(join(other, STACK_FILE), JSON.stringify({ prs: [] }))
  const page = join(other, "index.html")
  expect(await readStatus(page, jjack)).toEqual(STATUS)
  expect(calls).toEqual([join(other, STACK_FILE)])
  // Kept until something changes, or asked for fresh
  await readStatus(page, jjack)
  expect(calls).toHaveLength(1)
  writeFileSync(join(other, STACK_FILE), JSON.stringify({ prs: [{ tip: "a" }] }))
  answer = async () => {
    throw new JjackError("config", "jjack.branchPrefix is not set")
  }
  await expect(readStatus(page, jjack)).rejects.toThrow("jjack.branchPrefix is not set")
  answer = async () => STATUS
  await readStatus(page, jjack)
  await readStatus(page, jjack, true)
  expect(calls).toHaveLength(4)
})

test("jjack never gets a body or stack file that's a link to a key", async () => {
  const calls: string[] = []
  const jjack = {
    status: async () => (calls.push("status"), STATUS),
    submit: async () => (calls.push("submit"), PLAN),
  } as unknown as Jjack
  const routes = stackApp(done, done, async () => true, jjack)
  const post = async (sub: string, page: string, body: unknown) => {
    const req = new Request("http://127.0.0.1:7521/", {
      method: "POST",
      body: JSON.stringify(body),
    })
    return (await routes.routes(sub, req, page, null))!
  }
  writeFileSync(join(root, "id_ed25519"), "# Secret\n\nSECRET\n")

  const bodies = join(root, "bodies")
  mkdirSync(bodies)
  const prs = [{ tip: "one", body: "one.md", pr: 5 }]
  writeFileSync(join(bodies, STACK_FILE), JSON.stringify({ prs }))
  symlinkSync(join(root, "id_ed25519"), join(bodies, "one.md"))
  const page = join(bodies, "index.html")
  await expect(readStatus(page, jjack)).rejects.toThrow(join(bodies, "one.md"))
  const push = { command: "submit", tip: null, message: "", overwrite: false }
  expect((await post("_ah/jjack", page, push)).status).toBe(500)
  // Nor is GitHub's body written to it
  expect((await post("_ah/take-github", page, { tip: "one" })).status).toBe(500)
  expect(readFileSync(join(root, "id_ed25519"), "utf8")).toBe("# Secret\n\nSECRET\n")

  const linked = join(root, "linked")
  mkdirSync(linked)
  writeFileSync(join(root, "id_rsa"), JSON.stringify({ prs: [{ tip: "one", pr: 5 }] }))
  symlinkSync(join(root, "id_rsa"), join(linked, STACK_FILE))
  await expect(readStatus(join(linked, "index.html"), jjack)).rejects.toThrow()
  expect(calls).toEqual([])
})
