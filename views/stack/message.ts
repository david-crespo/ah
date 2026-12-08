// Drafts for the page's fields, which a quick model call through the `ai`
// CLI writes. The page asks for one and fills its field in when it comes, so
// nothing waits on it. A draft is empty on any failure and after
// DRAFT_TIMEOUT, which leaves the field blank.
//
// The message for the commits jjack adds to update open PRs, which a Push
// button sends as `jjack submit`'s message, served at the page's
// _ah/push-message. It's written from the interdiff of each PR the push sends
// that changed since jjack last pushed it, and kept by what it was drafted
// from: each such PR's pushed commit and its tip's commit now. It's empty
// when no PR changed. Left blank, jjack picks the message: Update, or Merge …
// when the update is a merge.
//
// And a short name for a new PR's branch, served at the page's
// _ah/branch-name, written from its title, body, and commit descriptions,
// and the titles of the stack's other PRs, which the page's Name branch field starts with (jjack.ts names it).

import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { rootFinder } from "../../core/workspace.ts"
import { sanitizeTitle } from "../../core/summary.ts"
import { jj } from "../../platform/jj.ts"
import { type Output, run } from "../../platform/proc.ts"
import { readServable } from "../../platform/servable.ts"
import { type Pr, readStack } from "./data.ts"

const DRAFT_TIMEOUT = 15_000
/** Of each PR's interdiff or body, which can be long */
const MAX_DIFF_CHARS = 20_000
/** A drafted branch name's length, cut at a word */
const MAX_BRANCH = 30

/** Running `ai` with `input` on stdin, which tests stand in for */
export type AiRun = (args: string[], input: string) => Promise<Output>

export const aiRun: AiRun = (args, input) =>
  run("ai", args, { input, timeout: DRAFT_TIMEOUT })

const PROMPT = `Write the message for a commit that updates a pull request after review: one line in the imperative mood, under about 60 characters, saying what this update changes. No trailing period, no quotes, nothing else.

Below, for each pull request the update goes to, is its interdiff: how its changes differ from what was last pushed, apart from moving onto new parents. A file named JJ-COMMIT-DESCRIPTION is the commit descriptions.`

const BRANCH_PROMPT = `Name the git branch for a pull request: two to four words in kebab-case, at most about 30 characters, using only lowercase ASCII letters, digits, and hyphens, saying what the pull request does. No prefix, no quotes, no explanation, nothing else.

Below are the pull request's title, its description if it has one, and the descriptions of its commits. When it's one of a stack, the stack's pull requests are listed too, from the bottom up, some with the branch they already have. Name this one for what sets it apart from the others, in keeping with their branches.`

/** The first line of the model's answer to `input`, for work in the repo at
 * `root`, with its spaces and control characters cleaned up and any quotes
 * around it taken off. Empty when `ai` fails. */
async function ask(root: string, input: string, ai: AiRun): Promise<string> {
  // Oxide's work goes through Oxide's API keys
  const oxide = root.startsWith(join(homedir(), "oxide") + "/")
  const args = ["-m", "neon", "-q", "--raw", "--ephemeral"]
  if (oxide) args.push("--profile", "oxide")
  const out = await ai(args, input)
  const line = out.success ? out.stdout.split("\n").find((l) => l.trim()) : undefined
  return sanitizeTitle(line ?? "").replace(/^["'`“]+|["'`”]+$/g, "")
}

const drafts = new Map<string, Promise<string>>()

/** The draft for a push of the stack's PRs up to the one with `tip`, or of
 * all of them for null. Empty when none changed since jjack pushed it. */
export async function draftMessage(
  pagePath: string,
  tip: string | null,
  ai: AiRun,
): Promise<string> {
  const prs = (await readStack(pagePath)).rows
    .filter((r): r is Pr => "n" in r)
    .sort((a, b) => a.n - b.n)
  const upto = tip === null ? prs.length : (prs.find((p) => p.tip === tip)?.n ?? 0)
  const changed = prs.filter(
    (p) =>
      p.n <= upto &&
      p.pr !== null &&
      p.interdiff &&
      (p.interdiff.add || p.interdiff.del || p.interdiff.reworded),
  )
  if (!changed.length) return ""
  const key = changed.map((p) => `${p.pushed}:${p.commits[0].commit}`).join(" ")
  let draft = drafts.get(key)
  if (!draft) {
    draft = draftFrom(pagePath, changed, ai)
    drafts.set(key, draft)
  }
  const message = await draft
  // A failure isn't kept, so the next ask tries again
  if (!message) drafts.delete(key)
  return message
}

async function draftFrom(pagePath: string, prs: Pr[], ai: AiRun): Promise<string> {
  try {
    const root = rootFinder()(dirname(pagePath))!
    const diffs = await Promise.all(
      prs.map(async (p) => {
        const { from, to } = p.interdiff!
        const diff = await jj(root, "interdiff", "--git", "--from", from, "--to", to)
        return `## ${p.title || p.tip}\n\n${diff.slice(0, MAX_DIFF_CHARS)}`
      }),
    )
    return (await ask(root, [PROMPT, ...diffs].join("\n\n"), ai)).replace(/\.$/, "")
  } catch {
    return ""
  }
}

/** A draft of a short name for the branch of the stack's PR with `tip`.
 * Empty when there's no such PR, or the answer isn't a name. */
export async function draftBranch(
  pagePath: string,
  tip: string,
  ai: AiRun,
): Promise<string> {
  try {
    const dir = dirname(pagePath)
    const prs = (await readStack(pagePath)).rows
      .filter((r): r is Pr => "n" in r)
      .sort((a, b) => a.n - b.n)
    const pr = prs.find((p) => p.tip === tip)
    if (!pr) return ""
    const stack = prs.map((p) => {
      const note =
        p === pr ? " (this one)" : p.tipKind === "bookmark" ? ` (branch ${p.tip})` : ""
      return `${p.n}. ${p.title || p.tip}${note}`
    })
    const body = pr.body ? await readServable(join(dir, pr.body)).catch(() => "") : ""
    const input = [
      BRANCH_PROMPT,
      `## Title\n\n${pr.title}`,
      body.trim() && `## Description\n\n${body.trim().slice(0, MAX_DIFF_CHARS)}`,
      `## Commits\n\n${pr.commits.map((c) => c.description.trim()).join("\n\n")}`,
      prs.length > 1 && `## Stack\n\n${stack.join("\n")}`,
    ]
    return branchName(await ask(rootFinder()(dir)!, input.filter(Boolean).join("\n\n"), ai))
  } catch {
    return ""
  }
}

/** A model's answer as a branch name: lowercase words of letters and digits
 * joined by hyphens, after any prefix like feature/, cut at a word to at
 * most MAX_BRANCH characters. Empty for an answer that isn't one. */
export function branchName(answer: string): string {
  const name = answer
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/[\s_]+/g, "-")
    .replace(/\.$/, "")
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return ""
  const words = name.split("-")
  while (words.length > 1 && words.join("-").length > MAX_BRANCH) words.pop()
  const cut = words.join("-")
  return cut.length <= MAX_BRANCH ? cut : ""
}
