// jjack, which owns the stack file and pushes its PRs, imported as a library
// and run at the workspace's root. Its status, for the page: what `submit`
// would do for each entry, and the problems it would refuse on. And the
// page's Push, Land, and Sync buttons, served at the page's _ah/jjack: a
// button only asks. The server shows what jjack would do in a sheet on the
// page's window (platform/ask.ts), then runs it only once the person clicks
// there, and only if jjack would still do what the sheet showed. A page with
// no window of ah's, like a browser tab, can't run one.
// One run at a time per repo, counting the time its sheet is up. And naming
// a new PR's branch, served at the page's _ah/name-branch: a bookmark on its
// tip's change, which becomes its tip in the stack file, so jjack names the
// branch for it. That's local and undone with jj, so it has no sheet. And
// taking a PR's title and body from GitHub into the stack file, served at the
// page's _ah/take-github, for when both changed since the last push. It
// overwrites the file's, so it asks in the sheet as a run does.

import { readdir, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  captureOut,
  JjackError,
  land,
  openContext,
  printError,
  status,
  submit,
  sync,
  toJjackError,
  type LandOptions,
  type LandResult,
  type Out,
  type Status,
  type StatusEntry,
  type SubmitOptions,
  type SubmitResult,
  type SyncResult,
} from "jjack"
import { rootFinder } from "../../core/workspace.ts"
import type { Confirm, Question } from "../../platform/ask.ts"
import { isRecord } from "../../platform/guards.ts"
import { jj, opHeadsDir, repoDir } from "../../platform/jj.ts"
import { run } from "../../platform/proc.ts"
import { readServable } from "../../platform/servable.ts"
import {
  bodyText,
  checkBodies,
  type Pr,
  parseStackFile,
  readStack,
  STACK_FILE,
} from "./data.ts"
import { forgetGithub, type GhRun, readGithub } from "./github.ts"

/** jjack's commands on a stack file, run at a workspace's root, which tests
 * stand in for */
export interface Jjack {
  status(root: string, file: string): Promise<Status>
  submit(
    root: string,
    file: string,
    options: SubmitOptions,
    out: Out,
  ): Promise<SubmitResult>
  land(root: string, file: string, options: LandOptions, out: Out): Promise<LandResult>
  sync(root: string, file: string, out: Out): Promise<SyncResult>
  /** The branch a new PR whose tip is the bookmark `name` gets, the branch
   * prefix and `name`, and whether the remote has it already */
  bookmarkBranch(root: string, name: string): Promise<{ branch: string; onRemote: boolean }>
}

/** jjack's library, with a context of its own for each call */
export const jjackLibrary: Jjack = {
  status: async (root, file) =>
    status(await openContext(root, { out: captureOut() }), file),
  async bookmarkBranch(root, name) {
    const ctx = await openContext(root, { out: captureOut() })
    const branch = ctx.config.branchPrefix + name
    const heads = await ctx.repo.remoteHeads([`refs/heads/${branch}`])
    return { branch, onRemote: heads.has(branch) }
  },
  submit: async (root, file, options, out) =>
    submit(await openContext(root, { out }), { file }, options),
  land: async (root, file, options, out) =>
    land(await openContext(root, { out }), { file }, options),
  sync: async (root, file, out) => sync(await openContext(root, { out }), { file }),
}

const TTL = 30_000
const statuses = new Map<string, { key: string; at: number; status: Promise<Status> }>()

/** jjack's status for the stack file next to `pagePath`. Kept while the
 * file, its bodies, and the repo's operations are as they were, for up to
 * TTL, since jjack asks GitHub too; `fresh` asks again regardless. */
export async function readStatus(
  pagePath: string,
  jjack: Jjack,
  fresh = false,
): Promise<Status> {
  const dir = dirname(pagePath)
  const root = rootFinder()(dir)
  if (!root) throw new Error(`${dir} isn't in a jj workspace`)
  const file = join(dir, STACK_FILE)
  const text = await readServable(file)
  const { prs } = parseStackFile(text)
  await checkBodies(dir, prs)
  const bodies = prs.map((e) =>
    e.body ? readServable(join(dir, e.body)).catch(() => "") : "",
  )
  const ops = (await readdir(await opHeadsDir(root))).join()
  const key = [ops, text, ...(await Promise.all(bodies))].join("\0")
  const hit = statuses.get(pagePath)
  if (!fresh && hit?.key === key && Date.now() - hit.at < TTL) return hit.status
  const answer = jjack.status(root, file)
  statuses.set(pagePath, { key, at: Date.now(), status: answer })
  // A failure shouldn't stick
  answer.catch(() => statuses.delete(pagePath))
  return answer
}

/** A run that won't happen, with why, as an HTTP status */
class Refused extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type Command = "submit" | "land" | "sync"

/** What a page asks jjack to do: submit or land the PRs up to the one with
 * `tip`, or all of them with null, or sync the stack. `message` is for the
 * commits a submit adds to open PRs. With `overwrite`, a submit replaces
 * titles and bodies edited on GitHub with the stack file's. */
export interface Ask {
  command: Command
  tip: string | null
  message: string
  overwrite: boolean
}

const parseAsk = (body: unknown): Ask | null =>
  isRecord(body) &&
  (body.command === "submit" || body.command === "land" || body.command === "sync") &&
  (body.tip === null || typeof body.tip === "string") &&
  typeof body.message === "string"
    ? {
        command: body.command,
        tip: body.tip,
        message: body.message,
        overwrite: body.overwrite === true,
      }
    : null

/** The sheet's rows, at most 8 */
const SHOWN = 8

/** A sheet that asks to `verb` the PRs of `rows`, newest first */
function sheet(
  verb: string,
  rows: { id: string; title: string; text: string }[],
  notes: string[],
): Question {
  return {
    heading: `${verb} ${rows.length === 1 ? rows[0].title : `${rows.length} PRs`}?`,
    notes,
    rows: rows.slice(0, SHOWN).map(({ id, text }) => ({ id, text })),
    more: rows.length - Math.min(rows.length, SHOWN),
    button: verb,
  }
}

/** What an update of an open PR does, as a row says it */
const UPDATES = {
  push: "push the changes",
  merge: "merge in what's below it",
  retarget: "retarget it",
}

/** The sheet's question for a push, from jjack's dry run of it, or Refused
 * when it would do nothing */
function pushQuestion(ask: Ask, plan: SubmitResult): Question {
  // Newest first, as the page has them
  const todo = plan.pullRequests.filter((p) => p.action !== "none" || p.text !== null)
  todo.reverse()
  if (!todo.length) throw new Refused(409, "Nothing to push: it's all up to date")
  const rows = todo.map((p) => {
    const what = [
      p.action === "create" ? "open a pull request" : "",
      ...p.updates.map((u) => UPDATES[u]),
      p.text ? `update the ${p.text}` : "",
    ].filter(Boolean)
    const id = p.number === null ? "new" : `#${p.number}`
    return { id, title: p.title, text: `${p.title}: ${what.join(", ")}` }
  })
  const updates = todo.some((p) => p.number !== null && p.action === "update")
  const notes = [
    ...(ask.overwrite
      ? ["Titles and bodies edited on GitHub are replaced with the stack file's."]
      : []),
    ...(updates && ask.message
      ? ["Message for the commits that update open PRs:", ask.message]
      : []),
  ]
  return sheet("Push", rows, notes)
}

/** The sheet's question for a land or a sync, from what `status` says, or
 * Refused when a PR to land isn't on GitHub */
function statusQuestion(ask: Ask, { entries }: Status): Question {
  const title = (e: StatusEntry) => e.title ?? e.tip
  const rows = (shown: StatusEntry[]) =>
    shown.map((e) => ({ id: e.pr ? `#${e.pr}` : "new", title: title(e), text: title(e) }))
  if (ask.command === "sync") {
    const merged = entries.filter((e) => !e.merged && e.state === "merged")
    return {
      ...sheet("Sync", rows(merged), [
        "This abandons the merged changes, rebases the rest onto trunk, and marks those PRs merged in the stack file.",
      ]),
      heading: "Sync the stack?",
    }
  }
  const upto =
    ask.tip === null ? entries.length - 1 : entries.findIndex((e) => e.tip === ask.tip)
  if (upto < 0) throw new Refused(404, "not a PR in this stack")
  // Newest first, as the page has them
  const scope = entries
    .slice(0, upto + 1)
    .filter((e) => !e.merged)
    .reverse()
  const fresh = scope.find((e) => !e.pr)
  if (fresh) throw new Refused(409, `${title(fresh)} isn't on GitHub yet`)
  const how =
    scope.length === 1
      ? "It's squash-merged on GitHub, then the stack is synced."
      : "Each is squash-merged on GitHub, bottom first, then the stack is synced."
  return sheet("Land", rows(scope), [how])
}

/** What a command does, as a refusal says nothing was */
const DONE = { submit: "pushed", land: "landed", sync: "synced" }

/** Repos with a run waiting on its sheet or running, by repo dir */
const busy = new Set<string>()

/** `{ done, output }` from jjack on the stack file next to `pagePath`,
 * served at `page`, as the page's `body` asks, once the person confirms it
 * in `confirm`. If it fails, its output up to then and why, with a 500. */
export async function runJjack(
  pagePath: string,
  page: URL,
  body: unknown,
  confirm: Confirm,
  jjack: Jjack,
): Promise<Response> {
  const ask = parseAsk(body)
  if (!ask) return new Response("bad request", { status: 400 })
  const dir = dirname(pagePath)
  // At the root, where a terminal's would run
  const root = rootFinder()(dir)
  if (!root) return new Response(`${dir} isn't in a jj workspace`, { status: 500 })
  const repo = repoDir(root)
  if (busy.has(repo))
    return new Response(
      "jjack is already running or waiting for confirmation in this repo",
      { status: 409 },
    )
  busy.add(repo)
  try {
    const file = join(dir, STACK_FILE)
    const upto = ask.tip ?? undefined
    const overwriteGithub = ask.overwrite
    /** What the sheet is made from, read again after a yes: jjack's dry run
     * of a push, or its status for a land or sync, since land has no dry run
     * and sync's fetches before the person confirms */
    const read = async () => {
      if (ask.command !== "submit") return readStatus(pagePath, jjack, true)
      // jjack reads the stack file and its bodies itself
      await checkBodies(dir, parseStackFile(await readServable(file)).prs)
      // jjack's reads take no snapshot and its submit does, so take one
      // first: the sheet then shows what the submit pushes
      await run("jj", ["util", "snapshot"], { cwd: root })
      return jjack
        .submit(root, file, { upto, overwriteGithub, dryRun: true }, captureOut())
        .catch((e: unknown) => {
          throw e instanceof JjackError ? new Refused(409, e.message) : e
        })
    }
    const shown = await read()
    const yes = await confirm(
      page,
      "pullRequests" in shown ? pushQuestion(ask, shown) : statusQuestion(ask, shown),
    )
    if (yes === null)
      throw new Refused(
        409,
        "Running jjack asks you in ah's window for this page, on the Mac, so it can't run from here: run it from there (ah tool stack opens it)",
      )
    if (!yes) return Response.json({ done: false, output: "cancelled" })
    // The yes is for what the sheet showed, which a run up to 2 minutes later
    // may no longer be
    if (!isDeepStrictEqual(await read(), shown))
      throw new Refused(
        409,
        `The stack changed while the question was open, so nothing was ${DONE[ask.command]}`,
      )
    const out = captureOut()
    try {
      if (ask.command === "submit") {
        const message = ask.message || undefined
        await jjack.submit(root, file, { upto, overwriteGithub, message }, out)
      } else if (ask.command === "land") await jjack.land(root, file, { upto }, out)
      else await jjack.sync(root, file, out)
      return Response.json({ done: true, output: out.text.trim() })
    } catch (e) {
      // As jjack's command line prints it. The messages say how to fix it.
      printError(out, toJjackError(e))
      return new Response(out.text.trim(), { status: 500 })
    } finally {
      forgetGithub(pagePath)
    }
  } catch (e) {
    const code = e instanceof Refused ? e.status : 500
    return new Response((e as Error).message, { status: code })
  } finally {
    busy.delete(repo)
  }
}

/** A bookmark name the page can give: words of ASCII letters and digits
 * joined by single hyphens, dots, underscores, or slashes, which jj takes
 * unquoted and git takes in a branch name */
const BOOKMARK = /^[A-Za-z0-9]+(?:[-._/][A-Za-z0-9]+)*$/

const parseNaming = (body: unknown) =>
  isRecord(body) && typeof body.tip === "string" && typeof body.name === "string"
    ? { tip: body.tip, name: body.name.trim() }
    : null

/** Name the branch of the stack's PR with `tip`, as the page's `body` asks:
 * a bookmark `name` on the tip's change, which becomes the entry's tip in
 * the stack file, so a push opens the PR from the branch prefix and `name`.
 * Only for a PR not on GitHub yet whose tip is a change ID. Refused for a
 * name that isn't one ah takes, is a bookmark already, or has a branch
 * jjack would report taken: one on the remote, or another PR's. */
export async function nameBranch(
  pagePath: string,
  body: unknown,
  jjack: Jjack,
): Promise<Response> {
  const ask = parseNaming(body)
  if (!ask) return new Response("bad request", { status: 400 })
  const { tip, name } = ask
  if (!BOOKMARK.test(name) || name.endsWith(".lock"))
    return new Response(
      `'${name}' isn't a bookmark name ah takes: use letters, digits, and hyphens`,
      { status: 400 },
    )
  const dir = dirname(pagePath)
  const root = rootFinder()(dir)
  if (!root) return new Response(`${dir} isn't in a jj workspace`, { status: 500 })
  // Not while jjack might write the stack file
  const repo = repoDir(root)
  if (busy.has(repo))
    return new Response("jjack is running or waiting for confirmation in this repo", {
      status: 409,
    })
  busy.add(repo)
  try {
    const pr = (await readStack(pagePath)).rows.find(
      (r): r is Pr => "n" in r && r.tip === tip,
    )
    if (!pr) throw new Refused(404, "not a PR in this stack")
    // So the tip is a change ID, which jj takes as a revset as it is
    if (pr.pr !== null || pr.tipKind !== "change")
      throw new Refused(
        409,
        "Only a new PR whose tip is a change ID can have its branch named",
      )
    if (
      await jj(root, "log", "--no-graph", "-r", `bookmarks(exact:"${name}")`, "-T", '"x"')
    )
      throw new Refused(409, `There's a bookmark named ${name} already`)
    const { branch, onRemote } = await jjack.bookmarkBranch(root, name)
    const { entries } = (await readStatus(pagePath, jjack).catch(() => null)) ?? {}
    const owner = entries?.find((e) => e.pr !== null && e.branch === branch)
    if (owner || onRemote)
      throw new Refused(
        409,
        `The branch ${branch}, named for ${name}, is ${owner ? `the branch of #${owner.pr}` : "on the remote already"}. Pick another name.`,
      )
    await jj(root, "bookmark", "create", "-r", tip, "--", name)
    await editEntry(dir, tip, (e) => (e.tip = name))
    return new Response(null, { status: 204 })
  } catch (e) {
    const code = e instanceof Refused ? e.status : 500
    return new Response((e as Error).message, { status: code })
  } finally {
    busy.delete(repo)
  }
}

/** Change the entry with `tip` in the stack file in `dir` with `edit`. The
 * file is read again, since it may have changed. The entries' other keys and
 * the file's layout stay as they are, as with jjack's writes. */
async function editEntry(
  dir: string,
  tip: string,
  edit: (entry: { tip: string; title?: string }) => void,
) {
  const path = join(dir, STACK_FILE)
  const file = JSON.parse(await readServable(path)) as { prs: { tip: string }[] }
  edit(file.prs.find((e) => e.tip === tip)!)
  // A dotfile, which the page's watch leaves out, then renamed over it
  const temp = join(dir, `.${STACK_FILE}.${process.pid}.tmp`)
  await writeFile(temp, JSON.stringify(file, null, 2) + "\n")
  await rename(temp, path)
}

/** Replace the title and body of the stack's PR with `tip`, as the page's
 * `body` asks, with GitHub's as GitHub has them now, once the person confirms
 * it in `confirm`. GitHub's body goes to the body file, under GitHub's title
 * as a `# ` heading. If the title is in the entry's title key, or there's no
 * body file, the title goes to the key. `{ done, output }`, as from runJjack.
 * Refused for a PR not on GitHub, and for an entry with no body file when
 * GitHub's body isn't empty, since there's no file to write it to. */
export async function takeGithub(
  pagePath: string,
  page: URL,
  body: unknown,
  confirm: Confirm,
  gh: GhRun,
): Promise<Response> {
  const tip = isRecord(body) && typeof body.tip === "string" ? body.tip : null
  if (tip === null) return new Response("bad request", { status: 400 })
  const dir = dirname(pagePath)
  const root = rootFinder()(dir)
  if (!root) return new Response(`${dir} isn't in a jj workspace`, { status: 500 })
  // Not while jjack might write the stack file
  const repo = repoDir(root)
  if (busy.has(repo))
    return new Response("jjack is running or waiting for confirmation in this repo", {
      status: 409,
    })
  busy.add(repo)
  try {
    const { prs } = parseStackFile(await readServable(join(dir, STACK_FILE)))
    const entry = prs.find((e) => e.tip === tip)
    if (!entry) throw new Refused(404, "not a PR in this stack")
    // GitHub's body would be written where the link leads
    await checkBodies(dir, [entry])
    forgetGithub(pagePath)
    const pr = (await readGithub(pagePath, gh))[tip]
    if (!pr) throw new Refused(409, `${tip} has no PR on GitHub`)
    if (!entry.body && pr.body)
      throw new Refused(
        409,
        `${tip} has no body file to write the body of #${pr.number} to: give its entry a body key, then take GitHub's again`,
      )
    const keyed = (await bodyText(entry, dir).catch(() => null))?.source === "key"
    // GitHub's title goes to the title key when the title is read from there,
    // or when there's no body file for a heading
    const inKey = keyed || !entry.body
    const files = [entry.body, inKey && STACK_FILE].filter(Boolean)
    const yes = await confirm(page, {
      heading: "Replace the file's title and body with GitHub's?",
      notes: [
        `GitHub's title and body are written to ${files.join(" and ")}. Edits made here since the last push are lost.`,
      ],
      rows: [{ id: `#${pr.number}`, text: pr.title }],
      more: 0,
      button: "Replace",
    })
    if (yes === null)
      throw new Refused(
        409,
        "Taking GitHub's title and body asks you in ah's window for this page, on the Mac, so it can't be done from here: do it from there (ah tool stack opens it)",
      )
    if (!yes) return Response.json({ done: false, output: "cancelled" })
    if (entry.body) {
      const markdown = (keyed ? pr.body : `# ${pr.title}\n\n${pr.body}`).trimEnd()
      await writeFile(join(dir, entry.body), markdown && `${markdown}\n`)
    }
    if (inKey) await editEntry(dir, tip, (e) => (e.title = pr.title))
    const output = `Took the title and body of #${pr.number} from GitHub`
    return Response.json({ done: true, output })
  } catch (e) {
    const code = e instanceof Refused ? e.status : 500
    return new Response((e as Error).message, { status: code })
  } finally {
    busy.delete(repo)
  }
}
