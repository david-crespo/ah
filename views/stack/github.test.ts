import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, vi } from "vitest"
import { STACK_FILE } from "./data.ts"
import { githubRepo, readGithub, summarizeChecks, textDiff } from "./github.ts"

// gh, faked: each call's arguments, and what it answers; jj runs for real
const gh = vi.hoisted(() => ({
  calls: [] as string[][],
  answer: (_args: string[]): string => "[]",
}))
vi.mock("../../platform/proc.ts", async (importOriginal) => {
  const proc = await importOriginal<typeof import("../../platform/proc.ts")>()
  return {
    ...proc,
    run: (cmd: string, args: string[], options?: object) => {
      if (cmd !== "gh") return proc.run(cmd, args, options)
      gh.calls.push(args)
      return Promise.resolve({
        success: true,
        code: 0,
        stdout: gh.answer(args),
        stderr: "",
      })
    },
  }
})

test("readGithub asks gh once for the stack's PRs, by number", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ah-stack-github-")))
  try {
    execFileSync("jj", ["git", "init"], { cwd: dir, stdio: "pipe" })
    execFileSync("jj", ["git", "remote", "add", "origin", "https://github.com/o/r"], {
      cwd: dir,
      stdio: "pipe",
    })
    // two isn't on GitHub yet, and GitHub has no PR 9
    const prs = [{ tip: "one", pr: 7 }, { tip: "two" }, { tip: "three", pr: 9 }]
    writeFileSync(join(dir, STACK_FILE), JSON.stringify({ title: "Stack", prs }))
    const pr = {
      number: 7,
      url: "https://github.com/o/r/pull/7",
      state: "OPEN",
      isDraft: false,
      title: " One on GitHub ",
      body: "\r\n\r\nThe body\r\non GitHub \r\n",
      reviewDecision: null,
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: { nodes: [{ status: "COMPLETED", conclusion: "SUCCESS" }] },
              },
            },
          },
        ],
      },
    }
    gh.calls = []
    gh.answer = (args) =>
      args[0] === "api"
        ? JSON.stringify({ data: { repository: { p0: pr, p1: null } } })
        : "[]"
    const github = await readGithub(join(dir, "index.html"))
    expect(gh.calls).toHaveLength(1)
    expect(gh.calls[0]).toEqual(
      expect.arrayContaining(["owner=o", "name=r", "-F", "p0=7", "p1=9"]),
    )
    const { commits: _, ...rest } = pr
    // The title and body normalized as jjack compares them
    const text = { title: "One on GitHub", body: "The body\non GitHub" }
    const want = { ...rest, ...text, reviewDecision: "", checks: "pass", stack: null }
    expect(github).toEqual({ one: want })
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("readGithub finds the repo from a workspace whose working copy is stale", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ah-stack-github-")))
  const other = realpathSync(mkdtempSync(join(tmpdir(), "ah-stack-github-")))
  try {
    const jj = (cwd: string, ...args: string[]) =>
      execFileSync("jj", args, { cwd, stdio: "pipe" })
    jj(dir, "git", "init")
    jj(dir, "git", "remote", "add", "origin", "https://github.com/o/r")
    // Rewriting this workspace's commit from another one leaves it stale
    jj(dir, "workspace", "add", join(other, "ws"))
    writeFileSync(join(other, "ws", "file"), "added from the other workspace")
    jj(join(other, "ws"), "squash", "--into", "default@")
    const prs = [{ tip: "one", pr: 1 }]
    writeFileSync(join(dir, STACK_FILE), JSON.stringify({ title: "Stack", prs }))
    gh.calls = []
    gh.answer = () => JSON.stringify({ data: { repository: { p0: null } } })
    expect(await readGithub(join(dir, "index.html"))).toEqual({})
    expect(gh.calls[0]).toEqual(expect.arrayContaining(["owner=o", "name=r"]))
  } finally {
    rmSync(dir, { recursive: true })
    rmSync(other, { recursive: true })
  }
})

test("readGithub has no PRs, and no error, for a repo with no GitHub remote", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ah-stack-github-")))
  try {
    execFileSync("jj", ["git", "init"], { cwd: dir, stdio: "pipe" })
    const prs = [{ tip: "one", pr: 1 }]
    writeFileSync(join(dir, STACK_FILE), JSON.stringify({ title: "Stack", prs }))
    expect(await readGithub(join(dir, "index.html"))).toEqual({})
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("textDiff diffs a PR's title and body from GitHub's to the file's", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ah-stack-github-")))
  try {
    execFileSync("jj", ["git", "init"], { cwd: dir, stdio: "pipe" })
    execFileSync("jj", ["git", "remote", "add", "origin", "https://github.com/o/r"], {
      cwd: dir,
      stdio: "pipe",
    })
    // A body file with a heading, a title key with no body file, and a PR
    // not on GitHub yet
    const prs = [
      { tip: "one", body: "one.md", pr: 7 },
      { tip: "bare", title: "Bare", pr: 8 },
      { tip: "fresh", title: "Fresh" },
    ]
    writeFileSync(join(dir, STACK_FILE), JSON.stringify({ prs }))
    writeFileSync(join(dir, "one.md"), "# One\n\nThe body\nin the file\n")
    const node = (number: number, title: string, body: string) => ({
      number,
      url: "",
      state: "OPEN",
      isDraft: false,
      title,
      body,
      reviewDecision: null,
      commits: { nodes: [] },
    })
    gh.calls = []
    gh.answer = () =>
      JSON.stringify({
        data: {
          repository: {
            p0: node(7, "One", "The body\r\non GitHub\r\n"),
            p1: node(8, "Bare on GitHub", ""),
          },
        },
      })
    const page = join(dir, "index.html")
    const one = await textDiff(page, "one")
    expect(one.label).toBe("#7 title and body: GitHub → one.md")
    expect(await one.patch()).toBe(
      [
        "--- a/one.md",
        "+++ b/one.md",
        "@@ -1,4 +1,4 @@",
        " # One",
        " ",
        " The body",
        "-on GitHub",
        "+in the file",
        "",
      ].join("\n"),
    )
    // The other way, for a PR edited only on GitHub
    const back = await textDiff(page, "one", true)
    expect(back.label).toBe("#7 title and body: one.md → GitHub")
    expect(await back.patch()).toContain("-in the file\n+on GitHub\n")
    // The file is read again each time, and GitHub's is kept
    writeFileSync(join(dir, "one.md"), "# One\n\nThe body\non GitHub\n")
    expect(await one.patch()).toBe("")
    expect(gh.calls).toHaveLength(1)
    // A title with no body file is in the stack file
    const bare = await textDiff(page, "bare")
    expect(bare.label).toBe("#8 title and body: GitHub → stack.json")
    expect(await bare.patch()).toBe(
      [
        "--- a/stack.json",
        "+++ b/stack.json",
        "@@ -1 +1 @@",
        "-# Bare on GitHub",
        "+# Bare",
        "",
      ].join("\n"),
    )
    await expect(textDiff(page, "fresh")).rejects.toThrow("fresh has no PR on GitHub")
    await expect(textDiff(page, "other")).rejects.toThrow("not a PR in this stack")
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("a body or stack file that's a link to a key reads as missing", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ah-stack-github-")))
  try {
    execFileSync("jj", ["git", "init"], { cwd: dir, stdio: "pipe" })
    execFileSync("jj", ["git", "remote", "add", "origin", "https://github.com/o/r"], {
      cwd: dir,
      stdio: "pipe",
    })
    writeFileSync(
      join(dir, STACK_FILE),
      JSON.stringify({ prs: [{ tip: "one", body: "one.md", pr: 7 }] }),
    )
    writeFileSync(join(dir, "id_ed25519"), "# One\n\nSECRET\n")
    symlinkSync(join(dir, "id_ed25519"), join(dir, "one.md"))
    const node = {
      number: 7,
      url: "",
      state: "OPEN",
      isDraft: false,
      title: "One",
      body: "",
    }
    gh.answer = () =>
      JSON.stringify({
        data: {
          repository: { p0: { ...node, reviewDecision: null, commits: { nodes: [] } } },
        },
      })
    const page = join(dir, "index.html")
    await expect((await textDiff(page, "one")).patch()).rejects.toThrow()

    // A page of its own, so nothing is kept from the first
    const other = join(dir, "other")
    execFileSync("mkdir", [other])
    writeFileSync(join(dir, "id_rsa"), JSON.stringify({ prs: [{ tip: "one", pr: 7 }] }))
    symlinkSync(join(dir, "id_rsa"), join(other, STACK_FILE))
    await expect(readGithub(join(other, "index.html"))).rejects.toThrow()
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("githubRepo takes origin's owner/name, over other remotes", () => {
  const remotes = [
    "fork git@github.com:me/docs.git",
    "origin https://github.com/oxidecomputer/docs.git",
    "",
  ].join("\n")
  expect(githubRepo(remotes)).toBe("oxidecomputer/docs")
  expect(githubRepo("up git@github.com:o/r")).toBe("o/r")
  expect(githubRepo("origin https://gitlab.com/o/r.git")).toBeNull()
})

test("summarizeChecks: any failure fails, then anything unfinished is pending", () => {
  const done = { status: "COMPLETED", conclusion: "SUCCESS" }
  expect(summarizeChecks([])).toBeNull()
  expect(summarizeChecks([done, { state: "SUCCESS" }])).toBe("pass")
  expect(summarizeChecks([done, { status: "IN_PROGRESS", conclusion: "" }])).toBe("pending")
  expect(summarizeChecks([done, { state: "PENDING" }])).toBe("pending")
  expect(
    summarizeChecks([
      { status: "IN_PROGRESS" },
      { status: "COMPLETED", conclusion: "FAILURE" },
    ]),
  ).toBe("fail")
})
