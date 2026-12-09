/// <reference lib="dom" />

// A stack's page, served as /stack.js on the pages port; the page (file.ts)
// loads it and /stack.css. It draws the page's stack (data.ts, served at
// _ah/stack) newest first, like jj log: each PR's title, its tip, its files
// collapsed under it, and a line per commit that opens to its description
// and files. Commits below a fork that no PR's tip is on get a card of their
// own, shared by the PRs above. A graph down the left joins the commits, like
// jj log's. Each diff stat is a button that has the server open that diff in
// skepsis (skepsis.ts). A PR's Body button opens its body file in a doc page,
// starting the file if there isn't one.
//
// Beside what jj has, the page shows what GitHub has (github.ts, served at
// _ah/stack-github: a PR's link, state, checks, review, and GitHub stack)
// and what jjack says (jjack.ts, served at _ah/stack-status: what `jjack
// submit` would do for each PR, and the problems it would refuse on). Both
// come after the stack, since they're slow. A PR jjack has pushed before,
// whose commit as pushed is still here, has a bar under its newest commits
// marking the ones still to push, each tagged new or changed since then,
// with no tag for one only rebased. A PR that a push would change has a Push
// button on that bar, or one by its Body button before it's on GitHub. Push
// has the server show what `jjack submit --upto` the PR would do in a sheet
// on the page's window, then run it once the user confirms there. jjack's
// output shows on the PR. When the push adds commits to an open PR, a field
// by its button has their message, which the server drafts with a quick
// model call (message.ts) and the user can change. Left blank, jjack picks
// the message: Update, or Merge … when the update is a merge. With more than
// one PR, Push all under the title pushes them all. Land and Sync go through
// the same sheet, and Land syncs once its PRs have landed. Outside ah's
// window on the machine that serves the page, as in a browser tab, on a
// phone, or in a desk's window for a host's page, there's no sheet to
// confirm in, so the page has none of these buttons and no message field.
// A PR whose title or body changed both in the stack file and on GitHub
// since the last push, which jjack won't push, has a choice in place of its
// Push button: push the file's over GitHub's, or take GitHub's into the
// file. The server asks in the same sheet for both. An open PR
// whose title or body differs from the file's has a Diff button, which opens
// the diff from GitHub's to the file's in skepsis: in that choice, or else
// after the note on what a push does with them.
//
// By a PR's tip, when that's a change ID, is its branch, once jjack has
// said: an open PR's head, or the one a push would open it from. A bookmark
// tip goes without, since the bookmark is the branch's name. A new PR whose tip is a change ID gets
// a branch named for its title, often long, so that one is underlined, with
// a Name branch button by it. That opens a field the server drafts a short
// name for (message.ts), which the user can change. Creating the bookmark
// has the server put it on the tip's change and make it the PR's tip in the
// stack file (jjack.ts). It's local and undone with jj, so there's no sheet.
//
// The stack is read again, without a reload, when the server says its data
// changed: on every jj operation, and when the stack file or a body is
// saved. Which sections are open is kept across reloads and redraws, and
// after a reload the last stack is drawn at once while the new one loads.
// Any PR's card folds to one line: its title, its state on GitHub and its
// diff stat. A merged one starts folded, and the user's own choice wins and
// is kept. GitHub's side from the last load is kept too, so neither waits on
// gh after a reload.

import type { Changes, Commit, FileStat, Group, Pr, Shared, Stack } from "./data.ts"
import type { Status, StatusEntry } from "jjack"
import type { GithubPr, GithubPrs } from "./github.ts"
import type { Command } from "./jjack.ts"
import { escapeHtml } from "../escape.ts"
import { openPage } from "../page/open.ts"
import {
  arrangeRows,
  CHECK_ICON,
  COPY_ICON,
  formatMessage,
  isCollapsed,
  nameable,
  tipAndBranch,
} from "./layout.ts"

const threadUrl = (() => {
  const script = document.querySelector<HTMLScriptElement>("script[data-ah-thread]")
  return script?.dataset.ahThread ? new URL(script.dataset.ahThread, location.href) : null
})()

/** POST `body` to the page's route `path` */
const post = (path: string, body: unknown) =>
  fetch(new URL(path, threadUrl!), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

const main = document.querySelector("main")!
/** The page's own title, for a stack file with none */
const pageTitle = document.title

/** Escaped, with `code` in backticks */
const prose = (s: string) => escapeHtml(s).replace(/`([^`]+)`/g, "<code>$1</code>")
/** Hard-wrapped text as paragraphs: lines unwrapped, blank lines kept */
const paras = (s: string, cls: string) =>
  s
    .split(/\n\s*\n/)
    .map((p) => `<p class="${cls}">${prose(p.trim().replace(/\s*\n\s*/g, " "))}</p>`)
    .join("")

const sum = (files: FileStat[], key: "add" | "del") => files.reduce((n, f) => n + f[key], 0)
const counts = (add: number, del: number) =>
  `<span class="add">+${add}</span> <span class="del">−${del}</span>`

/** The diff stat, as a button that opens `diff` in skepsis */
const stat = (files: FileStat[], diff: { rev: string } | { from: string; to: string }) =>
  `<button type="button" class="short mono" data-diff="${escapeHtml(JSON.stringify(diff))}" title="Open in skepsis">${counts(sum(files, "add"), sum(files, "del"))}</button>`

const fileList = (files: FileStat[]) =>
  `<ul class="files mono">${files
    .map(
      (f) =>
        `<li><span>${f.status}</span><span class="path">${escapeHtml(f.path)}</span><span class="n">${counts(f.add, f.del)}</span></li>`,
    )
    .join("")}</ul>`

const read = <T>(storage: Storage, key: string): T | null => {
  try {
    return JSON.parse(storage.getItem(key) ?? "null")
  } catch {
    return null
  }
}
const write = (storage: Storage, key: string, value: unknown) => {
  try {
    storage.setItem(key, JSON.stringify(value))
  } catch {
    /* storage blocked: it's only for reloads */
  }
}

const openKey = `ah-stack-open:${location.pathname}`
const open = new Set(read<string[]>(sessionStorage, openKey) ?? [])
const openAttr = (key: string) =>
  `data-key="${escapeHtml(key)}"${open.has(key) ? " open" : ""}`
document.addEventListener(
  "toggle",
  (e) => {
    const details = e.target as HTMLDetailsElement
    const key = details.dataset?.key
    if (!key) return
    if (details.open) open.add(key)
    else open.delete(key)
    write(sessionStorage, openKey, [...open])
  },
  true,
)

// Lucide's pencil
const PENCIL = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg>`

const STATES = { draft: "Draft", open: "Open", closed: "Closed", merged: "Merged" }
// A dot for CI, coloured by how the checks stand
const CHECKS = {
  pass: "CI checks passing",
  fail: "CI checks failing",
  pending: "CI checks running",
}
// Lucide's check and x, with the review's word as the tooltip
const REVIEWS: Record<string, [string, string, string]> = {
  APPROVED: ["approved", "good", '<path d="M20 6 9 17l-5-5"/>'],
  CHANGES_REQUESTED: [
    "changes requested",
    "bad",
    '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  ],
}

/** A note on the meta line, `cls` good, bad or warn */
const note = (text: string, cls: string, title = "") =>
  `<span class="gh-note ${cls}"${title ? ` title="${escapeHtml(title)}"` : ""}>${escapeHtml(text)}</span>`

/** The PR's link on GitHub, with its state, and while it's open, its
 * checks and review */
function githubLead(gh: GithubPr): string {
  const state = gh.state === "OPEN" && gh.isDraft ? "draft" : gh.state.toLowerCase()
  const lead = [
    `<a class="gh-pr ${state}" href="${escapeHtml(gh.url)}" target="_blank" rel="noreferrer">#${gh.number} ${STATES[state as keyof typeof STATES]}</a>`,
  ]
  if (gh.state !== "OPEN") return lead.join("")
  if (gh.checks) {
    const title = CHECKS[gh.checks]
    lead.push(
      `<a class="gh-checks ${gh.checks}" href="${escapeHtml(gh.url)}/checks" target="_blank" rel="noreferrer" title="${title}" aria-label="${title}"></a>`,
    )
  }
  const review = REVIEWS[gh.reviewDecision]
  if (review) {
    const [text, cls, icon] = review
    lead.push(
      `<span class="gh-note gh-review ${cls}" title="Review on GitHub: ${text}"><svg viewBox="0 0 24 24" aria-label="${text}">${icon}</svg></span>`,
    )
  }
  return lead.join("")
}

/** How a run of jjack from the page ended: whether it worked, and its
 * output */
type RunResult = { ok: boolean; text: string }

/** What a run from this page does: a jjack command, or taking a PR's title
 * and body from GitHub */
type Action = Command | "take"

/** Runs from this page, by the tip of the PR they were clicked on, or ALL
 * for the buttons under the title: the action while it's out, or how it
 * ended, which shows until the user dismisses it or another is clicked
 * there. One cancelled in the sheet leaves nothing. */
const runs = new Map<string, Action | RunResult>()
const ALL = "*"
const running = (key: string) => typeof runs.get(key) === "string"

/** Whether the page is in ah's window on the machine that serves it, the
 * only place a run can be confirmed, since the server asks in the sheet of
 * a window on its own machine (platform/ask.ts). The query only tells a
 * window from a tab there. A page from another machine, as on a phone or a
 * host's page in a desk's window, is never at a loopback origin, whatever
 * its query says. Anywhere else the page has no run buttons and no message
 * field. */
const canRun =
  (location.hostname === "127.0.0.1" || location.hostname === "localhost") &&
  new URLSearchParams(location.search).get("in") === "window"

/** What jjack says of the PR with `tip`, once it has answered */
const statusOf = (tip: string): StatusEntry | undefined =>
  status?.entries.find((e) => e.tip === tip)

/** Whether a push would do something for `pr`: whether jjack has actions
 * for it, which it has none of for a PR a problem keeps it from planning.
 * Until it answers, whether the PR isn't on GitHub yet or has commits still
 * to push. */
function needsPush(pr: Pr): boolean {
  if (pr.merged) return false
  const entry = statusOf(pr.tip)
  if (entry) return !!entry.actions?.length
  return pr.pr === null ? pr.commits.length > 0 : pr.unpushed > 0
}

const RUNNING = { submit: "Pushing…", land: "Landing…", sync: "Syncing…", take: "Taking…" }

/** A button that runs `command` for `key`, a PR's tip or ALL, disabled
 * while a run for `key` is out, or nothing where runs can't be confirmed.
 * With `overwrite`, a push replaces titles and bodies edited on GitHub with
 * the stack file's. */
function runButton(
  command: Action,
  key: string,
  label: string,
  title: string,
  overwrite = false,
): string {
  if (!canRun) return ""
  const [text, tooltip] =
    runs.get(key) === command
      ? [RUNNING[command], "Waiting for you to confirm in the window's sheet, then running"]
      : [label, `${title}, once you confirm in the window`]
  return `<button type="button" class="push-button" data-run="${command}"${overwrite ? " data-overwrite" : ""} data-for="${escapeHtml(key)}" title="${escapeHtml(tooltip)}"${running(key) ? " disabled" : ""}>${text}</button>`
}

/** The Push button for one PR, which pushes the ones below it too */
const prPushButton = (pr: Pr) =>
  runButton(
    "submit",
    pr.tip,
    pr.pr === null ? "Push and create PR" : "Push",
    `jjack submit stack.json --upto ${pr.tip}: push this PR and the ones below it`,
  )

/** Whether the PRs up to the `n`th are open on GitHub with nothing to
 * push, so jjack land can land them */
const landable = (n: number) =>
  prRows
    .filter((p) => p.n <= n && !p.merged)
    .every((p) => statusOf(p.tip)?.state === "open" && !needsPush(p))

/** How the last run from here for `key` went, if there was one */
function runResult(key: string): string {
  const result = runs.get(key)
  if (!result || typeof result === "string") return ""
  return `<div class="push-log">
      <button type="button" class="dismiss" data-dismiss="${escapeHtml(key)}" title="Dismiss" aria-label="Dismiss">×</button>
      <pre class="push-result ${result.ok ? "ok" : "bad"}">${formatMessage(result.text)}</pre>
    </div>`
}

const problemBlock = (p: Status["problems"][number]) =>
  `<pre class="problem">${formatMessage(p.message)}</pre>`

/** Whether `pr`'s title or body changed both in the stack file and on
 * GitHub since the last push, which jjack won't push */
const choosing = (pr: Pr) =>
  !!status?.problems.some((p) => p.tip === pr.tip && p.code === "text_changed_both")

/** A button that opens the diff of `pr`'s title and body in skepsis, while
 * it's open on GitHub and they differ. The diff is from the older text to
 * the newer: from GitHub's to the file's, or the other way when only
 * GitHub's was edited since the last push. */
function textDiffButton(pr: Pr): string {
  const gh = github[pr.tip]
  if (gh?.state !== "OPEN" || (gh.title === pr.title && gh.body === pr.bodyText)) return ""
  const entry = statusOf(pr.tip)
  const toGithub =
    !!entry?.keptFromGithub && !entry.actions?.some((a) => a.kind === "update_text")
  const sides = toGithub ? "the file's to GitHub's" : "GitHub's to the file's"
  return `<button type="button" class="body-button" data-text-diff="${escapeHtml(pr.tip)}"${toGithub ? " data-to-github" : ""} data-title="Open the diff of the title and body from ${sides} in skepsis">Diff</button>`
}

/** jjack's problems with `pr`, or with the whole file for null. A title or
 * body changed on both sides is drawn as a choice, since it isn't an error. */
const problems = (pr: Pr | null) =>
  (status?.problems ?? [])
    .filter((p) => p.tip === (pr?.tip ?? null))
    .map((p) => (pr && p.code === "text_changed_both" ? textChoice(pr) : problemBlock(p)))
    .join("")

/** For a PR whose title or body changed both in the stack file and on GitHub
 * since the last push: which of them differ, once GitHub's side has loaded,
 * the Diff button, and a button for each side. The file's side is a push,
 * with the message from the push bar's field. GitHub's side is written into
 * the file. */
function textChoice(pr: Pr): string {
  const gh = github[pr.tip]
  const title = !!gh && gh.title !== pr.title
  const body = !!gh && gh.body !== pr.bodyText
  const parts =
    title && body
      ? "title and body were"
      : title
        ? "title was"
        : body
          ? "body was"
          : "title or body was"
  const useFile = runButton(
    "submit",
    pr.tip,
    "Use the file's",
    `jjack submit stack.json --upto ${pr.tip} --overwrite-github: push this PR and the ones below it, replacing titles and bodies edited on GitHub with the file's`,
    true,
  )
  const takeGithub = runButton(
    "take",
    pr.tip,
    "Take GitHub's",
    "Write GitHub's title and body into the file, replacing the ones there",
  )
  return `<div class="text-choice"><span>The ${parts} edited both here and on GitHub since the last push.</span>${textDiffButton(pr)}${useFile}${takeGithub}</div>`
}

/** How a commit still to push differs from what jjack last pushed: new,
 * only rebased, or changed */
function pushKind(c: Commit): "new" | "rebased" | "changed" {
  const r = c.rewrite
  return !r ? "new" : r.add || r.del || r.reworded ? "changed" : "rebased"
}

/** A button that opens an interdiff in skepsis, with its line counts on a
 * segment of their own */
function changedTag(
  diff: { from: string; to: string },
  { add, del, reworded }: Changes,
  title: string,
): string {
  const text = [add || del ? "changed" : "", reworded ? "reworded" : ""]
    .filter(Boolean)
    .join(", ")
  const lines = add || del ? `<span class="mono">${counts(add, del)}</span>` : ""
  const data = escapeHtml(JSON.stringify({ ...diff, interdiff: true }))
  return `<button type="button" class="push-tag changed" data-diff="${data}" data-title="${title}">${text}${lines}</button>`
}

/** A commit's tag for how it differs from what was pushed, with none for
 * one only rebased, since there's nothing in it to look at */
function pushTag(c: Commit): string {
  const kind = pushKind(c)
  if (kind === "new") return '<span class="push-tag" title="Not pushed yet">new</span>'
  if (kind === "rebased") return ""
  const { from, ...changes } = c.rewrite!
  return changedTag({ from, to: c.commit }, changes, "Open what changed in skepsis")
}

/** A PR's tag for how its commits differ from what was pushed, apart from
 * moving onto new parents. A new commit's description makes the interdiff's
 * descriptions differ, so it's only "reworded" when no lines changed. */
function prTag({ from, to, add, del, reworded }: NonNullable<Pr["interdiff"]>): string {
  if (!add && !del && !reworded) return ""
  return changedTag(
    { from, to },
    { add, del, reworded: reworded && !add && !del },
    "Open what changed in the PR since the last push in skepsis",
  )
}

/** The bar's text for `pr`: how many commits to push, and how many are new
 * or changed unless all are new, the rest only rebased; or with none known,
 * what jjack would do */
function toPushText(pr: Pr): string {
  const kinds = pr.commits.slice(0, pr.unpushed).map(pushKind)
  if (!kinds.length)
    return statusOf(pr.tip)?.actions?.some((a) => a.kind === "push")
      ? "↑ changes to push"
      : "↑ to update on GitHub"
  const count = (k: string) => kinds.filter((x) => x === k).length
  if (count("new") === kinds.length) return `↑ ${kinds.length} to push`
  if (count("rebased") === kinds.length) return `↑ ${kinds.length} to push, unchanged`
  const parts = (["new", "changed"] as const)
    .filter((k) => count(k))
    .map((k) => `${count(k)} ${k}`)
  return `↑ ${kinds.length} to push: ${parts.join(", ")}`
}

/** The bar for a PR on GitHub with something to push, or nothing. When its
 * title or body changed on both sides, the choice has the button that pushes,
 * with the message in the bar's field. */
function pushBar(pr: Pr): string {
  if (pr.pr === null || !needsPush(pr)) return ""
  const below = pr.pushed && pr.unpushed < pr.commits.length
  return `<span>${toPushText(pr)}</span>${messageField(pr.n, pr.tip)}${choosing(pr) ? "" : prPushButton(pr)}${below ? '<span class="pushed">pushed ↓</span>' : ""}`
}

/** The stack's PRs as last drawn, for what a push sends */
let prRows: Pr[] = []
/** Drafts of the update message, by what they're drafted from (draftKey),
 * null while asked for */
const drafts = new Map<string, string | null>()
/** What the user typed in a message field, by the same key, so a redraw
 * keeps it, and a new draft for new edits replaces it */
const typed = new Map<string, string>()

/** The message field for a push of the PRs up to the `n`th, by Push
 * button `key`, when the push adds commits to an open PR: blank until a
 * draft comes, which the server asks a model for. Left blank, jjack picks
 * the message: Update, or Merge … when the update is a merge. Nothing, and
 * no draft, where runs can't be confirmed. */
function messageField(n: number, key: string): string {
  if (!canRun) return ""
  const updates = prRows.filter(
    (p) =>
      p.n <= n &&
      p.pr !== null &&
      !p.merged &&
      (p.unpushed > 0 ||
        !!statusOf(p.tip)?.actions?.some((a) => a.kind === "push" || a.kind === "merge")),
  )
  if (!updates.length) return ""
  // Each changed PR's pushed commit and its tip's now, as the server keeps
  // drafts; without any, there's nothing to draft from
  const from = updates
    .filter((p) => p.unpushed)
    .map((p) => `${p.pushed}:${p.commits[0].commit}`)
    .join(" ")
  if (from && !drafts.has(from)) void askDraft(from, key)
  const value = typed.get(from) ?? drafts.get(from) ?? ""
  return `<input type="text" class="push-message" data-message="${escapeHtml(from)}" data-for="${escapeHtml(key)}" value="${escapeHtml(value)}" placeholder="Update" aria-label="Message for the commits that update open PRs" title="Message for the commits that update open PRs. Left blank, it's Update, or Merge … when the update is a merge.">`
}

/** Ask the server for a draft of the message for Push button `key`'s
 * push, made from `from` */
async function askDraft(from: string, key: string) {
  drafts.set(from, null)
  let message = ""
  try {
    const res = await post("push-message", { tip: key === ALL ? null : key })
    if (res.ok) message = ((await res.json()) as { message: string }).message
  } catch {
    // The field stays blank, so jjack picks the message
  }
  drafts.set(from, message)
  redraw()
}

/** The commits, with `bar` under the first `unpushed` of them, the newest,
 * when there is one. Unless those are all new, each says how it differs
 * from what was pushed. */
function commitList(commits: Commit[], unpushed = 0, bar = ""): string {
  const toPush = commits.slice(0, unpushed)
  const tagged = toPush.some((c) => c.rewrite)
  const items = commits.map((c, i) => {
    const [title, ...rest] = c.description.split("\n")
    const body = rest.join("\n").trim()
    const tag = tagged && i < unpushed
    return `<li><details class="commit" ${openAttr(`c-${c.change}`)}>
      <summary>
        <span class="mono cid" title="${c.change} @ ${c.commit.slice(0, 8)}">${escapeHtml(c.short)}</span>
        <span class="title">${escapeHtml(title || "(no description)")}</span>
        ${tag ? pushTag(c) : ""}
        ${stat(c.files, { rev: c.change })}
      </summary>
      <div class="detail">
        ${body ? paras(body, "body") : '<p class="body empty">No description body</p>'}
        ${fileList(c.files)}
      </div>
    </details></li>`
  })
  if (bar) items.splice(unpushed, 0, `<li class="to-push">${bar}</li>`)
  return `<ol class="commits">${items.join("")}</ol>`
}

// Lucide's chevron-right, turned down when the card is open
const CHEVRON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`

/** A PR's Name branch field while it's open, by the PR's tip: what's in it,
 * whether its draft is still coming, whether the bookmark is being created,
 * and why the server refused the last name */
type Naming = { value: string; drafting: boolean; busy: boolean; error: string }
const naming = new Map<string, Naming>()
/** Before the tip, the field's data-for, which a redraw keeps the focus in */
const NAME = "name:"

/** The PR's tip and branch, with the Name branch button or field when the
 * branch is named for the title */
const tipLine = (pr: Pr) =>
  // The branch named for the title is left out while the field is open,
  // since the field is there to replace it
  tipAndBranch(pr, naming.has(pr.tip) ? undefined : statusOf(pr.tip)?.branch) +
  (nameable(pr) ? nameField(pr.tip) : "")

/** The Name branch button, or once clicked, its field and buttons. Only
 * Cancel works until the draft comes. */
function nameField(tip: string): string {
  const state = naming.get(tip)
  const key = escapeHtml(tip)
  if (!state)
    return `<button type="button" class="body-button" data-name-branch="${key}" title="Name this PR's branch with a bookmark on its tip">${PENCIL} Name branch</button>`
  const busy = state.busy ? " disabled" : ""
  const off = state.drafting || state.busy ? " disabled" : ""
  const spinner = state.drafting ? `<span class="spinner" aria-hidden="true"></span>` : ""
  return `<input type="text" class="branch-name mono" data-for="${escapeHtml(NAME + tip)}" value="${escapeHtml(state.value)}" placeholder="${state.drafting ? "Drafting…" : "branch-name"}" aria-label="Bookmark name for this PR's branch"${off}>${spinner}<button type="button" class="body-button" data-create-bookmark="${key}" title="Create the bookmark on this PR's tip and make it the tip in stack.json"${off}>${state.busy ? "Creating…" : "Create bookmark"}</button><button type="button" class="body-button" data-cancel-name="${key}"${busy}>Cancel</button>`
}

/** Why the server refused the last name for the PR with `tip` */
const namingError = (tip: string) => {
  const error = naming.get(tip)?.error
  return error ? `<pre class="problem">${formatMessage(error)}</pre>` : ""
}

/** What submit would do for `pr` that its buttons and bar don't say, and a
 * title or body it would keep as edited on GitHub */
function plannedNote(pr: Pr): string {
  const entry = statusOf(pr.tip)
  const rest = (entry?.actions ?? [])
    .filter((a) => a.kind !== "push" && a.kind !== "open")
    .map((a) => (a.kind === "update_text" ? `${a.text} on GitHub` : a.text))
  if (entry?.keptFromGithub) rest.push(`keep the ${entry.keptFromGithub} edited on GitHub`)
  return rest.length ? note(`jjack submit will ${rest.join(", ")}`, "warn") : ""
}

function prCard(pr: Pr, gh: GithubPr | undefined): string {
  const files = pr.files.length
  // Like a merged PR whose commits left the stack: nothing to unfold
  const empty = !files && !pr.commits.length
  const collapsed = empty || isCollapsed(folds[pr.tip], pr, gh)
  const title = escapeHtml(pr.title || statusOf(pr.tip)?.title || "(no title)")
  // A dot on the graph for its commits, which aren't drawn, or for a merged
  // PR whose commits have left the stack, so it still has its place on the line
  const dot = collapsed ? " dot" : ""
  const fold = empty
    ? ""
    : `<button type="button" class="fold" data-fold="${escapeHtml(pr.tip)}" aria-expanded="${!collapsed}" title="${collapsed ? "Show" : "Fold"} this PR">${CHEVRON}</button>`
  const head = `<div class="pr-head${dot}">
      ${fold}
      <h2><span class="n">${pr.n}.</span> ${title}</h2>
      ${pr.interdiff ? prTag(pr.interdiff) : ""}
      ${pr.diff ? stat(pr.files, pr.diff) : ""}
    </div>`
  const body = pr.body
    ? `<button type="button" class="body-button" data-body="${escapeHtml(pr.tip)}" data-title="Open ${escapeHtml(pr.body)}">${PENCIL} Body</button>`
    : ""
  // Before it's on GitHub, the button goes by Body, with a message field
  // if the push updates open PRs below it
  const fresh =
    pr.pr === null && needsPush(pr) ? messageField(pr.n, pr.tip) + prPushButton(pr) : ""
  const stack = gh?.stack
    ? note(
        `stack #${gh.stack.number}`,
        "",
        `In GitHub stack #${gh.stack.number}, ${gh.stack.position} of ${gh.stack.size} from the bottom, counting merged PRs`,
      )
    : ""
  const merged = pr.merged && !gh ? note("merged", "good") : ""
  const land =
    !pr.merged && landable(pr.n)
      ? runButton(
          "land",
          pr.tip,
          "Land",
          `jjack land stack.json --upto ${pr.tip}: squash-merge this PR and the ones below it, then sync the stack`,
        )
      : ""
  const meta = `<div class="pr-meta">${gh ? githubLead(gh) : ""}${body}${fresh}${land}${tipLine(pr)}${merged}${stack}${plannedNote(pr)}${choosing(pr) ? "" : textDiffButton(pr)}</div>
    ${problems(pr)}${namingError(pr.tip)}${runResult(pr.tip)}`
  const bar = pushBar(pr)
  // Folded, the bar for its commits still to push stands in for them
  if (collapsed)
    return `<section class="pr collapsed">${head}${meta}${bar ? `<div class="to-push">${bar}</div>` : ""}</section>`
  return `<section class="pr">
    ${head}
    ${meta}
    ${
      files
        ? `<details class="more" ${openAttr(`pr-${pr.tip}`)}>
      <summary>${files} file${files === 1 ? "" : "s"}</summary>
      ${fileList(pr.files)}
    </details>`
        : ""
    }
    ${commitList(pr.commits, pr.unpushed, bar)}
  </section>`
}

/** Commits below a fork with no PR's tip on them, so each PR above would
 * include them on GitHub */
function sharedCard(group: Shared): string {
  const { prs } = group
  const named = group.head !== group.commits[0].change
  return `<section class="pr shared">
    <div class="pr-head">
      <h2>${named ? `<span class="mono">${escapeHtml(group.head)}</span>` : "No bookmark"}</h2>
      ${group.diff ? stat(group.files, group.diff) : ""}
    </div>
    <div class="pr-meta">${note(`shared by PRs ${prs.slice(0, -1).join(", ")} and ${prs.at(-1)}`, "warn")}</div>
    ${commitList(group.commits)}
  </section>`
}

/** The buttons for the whole stack: with more than one PR, Push all when
 * any would change and Land all when all can land; and Sync once any has
 * merged on GitHub that the file doesn't say has */
function stackBar(prs: Pr[]): string {
  const live = prs.filter((pr) => !pr.merged)
  const several = live.length > 1
  const buttons = [
    several && live.some(needsPush)
      ? messageField(Infinity, ALL) +
        runButton(
          "submit",
          ALL,
          "Push all",
          "jjack submit stack.json: push every PR in the stack",
        )
      : "",
    several && landable(Infinity)
      ? runButton(
          "land",
          ALL,
          "Land all",
          "jjack land stack.json: squash-merge every PR, bottom first, then sync the stack",
        )
      : "",
    // Merged on GitHub, but not yet in the file
    live.some((pr) => statusOf(pr.tip)?.state === "merged")
      ? runButton(
          "sync",
          ALL,
          "Sync",
          "jjack sync stack.json: abandon the merged changes, rebase the rest onto trunk, and mark those PRs merged",
        )
      : "",
  ].join("")
  return (buttons ? `<div class="stack-actions">${buttons}</div>` : "") + runResult(ALL)
}

// In localStorage, so a new window knows which PRs merged before gh answers
const githubKey = `ah-stack-github:${location.pathname}`
let github = read<GithubPrs>(localStorage, githubKey) ?? {}
/** By tip, whether the user folded the PR (true) or opened it */
const foldsKey = `ah-stack-folds:${location.pathname}`
const folds = read<Record<string, boolean>>(localStorage, foldsKey) ?? {}
let githubError = ""
let status: Status | null = null
let statusError = ""
let drawn = ""

/** Each row's lane in the graph, like jj log's: the lane on its way down to
 * the row, else the first free one. When another lane is already on its way
 * to the row's base, the row joins it just below itself, like jj's ├─╯;
 * otherwise its lane goes on down to its base. Rows with no commits aren't
 * in the graph. */
function graphLanes(rows: Group[]): { lane: number; join: number | null }[] {
  const heads = new Set(rows.filter((r) => r.commits.length).map((r) => r.head))
  /** Per lane, the head it's on its way to, or null when it's free */
  const waiting: (string | null)[] = []
  return rows.map((row) => {
    if (!row.commits.length) return { lane: 0, join: null }
    let lane = waiting.indexOf(row.head)
    if (lane < 0) lane = waiting.includes(null) ? waiting.indexOf(null) : waiting.length
    // Every base below the graph is trunk
    const to = heads.has(row.base) ? row.base : ""
    const join = waiting.indexOf(to)
    waiting[lane] = join < 0 ? to : null
    return { lane, join: join < 0 ? null : join }
  })
}

function draw(stack: Stack, error = "") {
  const title = stack.title || pageTitle
  document.title = title
  const rows = arrangeRows(stack.rows, github)
  const prs = (prRows = rows.filter((r): r is Pr => "n" in r))
  const lanes = graphLanes(rows)
  // Problems with tips no entry has, as after a tip was renamed
  const stray = (status?.problems ?? []).filter(
    (p) => p.tip !== null && !prs.some((pr) => pr.tip === p.tip),
  )
  const html = `
    <h1>${escapeHtml(title)}</h1>
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
    ${githubError ? `<p class="error">GitHub: ${escapeHtml(githubError)}</p>` : ""}
    ${statusError ? `<p class="error">jjack: ${formatMessage(statusError)}</p>` : ""}
    ${problems(null)}${stray.map(problemBlock).join("")}
    <div class="notes">${stack.notes.map((n) => `<p>${prose(n)}</p>`).join("")}</div>
    ${stackBar(prs)}
    ${
      rows.length
        ? `<div class="prs"><svg class="graph"></svg>${rows
            .map((row, i) => {
              const { lane, join } = lanes[i]
              return `<div class="row" style="--lane: ${lane}" data-lane="${lane}"${join === null ? "" : ` data-join="${join}"`}>${"n" in row ? prCard(row, github[row.tip]) : sharedCard(row)}</div>`
            })
            .join(
              "",
            )}<div class="trunk mono">${escapeHtml(rows.findLast((r) => r.commits.length)?.base ?? "")}</div></div>`
        : `<p class="empty">No PRs in stack.json yet</p>`
    }`
  if (html === drawn) return
  // A message field being typed in keeps its focus and caret
  const typing = document.activeElement
  const field = typing instanceof HTMLInputElement ? typing.dataset.for : undefined
  const caret = typing instanceof HTMLInputElement ? typing.selectionStart : null
  main.innerHTML = drawn = html
  if (field !== undefined) {
    const input = main.querySelector<HTMLInputElement>(
      `input[data-for="${CSS.escape(field)}"]`,
    )
    input?.focus()
    input?.setSelectionRange(caret, caret)
  }
  paintButtons()
  drawGraph()
}

/** A lane's x position in the gutter, which matches the row's indent */
const laneX = (lane: number) => 10 + 28 * lane

/** The lines and dots, measured from where the commits are */
function drawGraph() {
  const box = main.querySelector<HTMLElement>(".prs")
  const svg = box?.querySelector("svg.graph")
  if (!box || !svg) return
  const top = box.getBoundingClientRect().top
  const mid = (el: Element) => {
    const r = el.getBoundingClientRect()
    return r.top - top + r.height / 2
  }
  const a = laneX(0)
  const trunkY = mid(box.querySelector(".trunk")!)
  let paths = ""
  const circles: number[][] = []
  /** Per lane, where the line on it so far starts */
  const from: (number | undefined)[] = []
  for (const row of box.querySelectorAll<HTMLElement>(".row")) {
    // A folded card's commits as one dot, by its title
    const ys = [...row.querySelectorAll(".commit > summary, .pr-head.dot")].map(mid)
    if (!ys.length) continue
    const lane = Number(row.dataset.lane)
    const x = laneX(lane)
    if (from[lane] !== undefined) paths += `<path d="M${x} ${from[lane]} V${ys[0]}"/>`
    circles.push(...ys.map((y) => [x, y]))
    from[lane] = row.dataset.join ? undefined : ys[0]
    if (!row.dataset.join) continue
    // Down from its newest commit to a little below its oldest, then across
    // to the lane it joins
    const cardBottom = row.querySelector(".pr")!.getBoundingClientRect().bottom - top
    const join = Math.min(ys.at(-1)! + 24, cardBottom + 8)
    paths += `<path d="M${x} ${ys[0]} V${join - 12} A12 12 0 0 1 ${x - 12} ${join} H${laneX(Number(row.dataset.join))}"/>`
  }
  for (const [lane, y] of from.entries())
    if (y !== undefined) paths += `<path d="M${laneX(lane)} ${y} V${trunkY}"/>`
  const diamond = `<rect x="${a - 4}" y="${trunkY - 4}" width="8" height="8" transform="rotate(45 ${a} ${trunkY})"/>`
  svg.setAttribute("height", String(box.offsetHeight))
  svg.innerHTML =
    paths +
    circles.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="5"/>`).join("") +
    diamond
}
// Opening a section moves everything below it
document.addEventListener("toggle", drawGraph, true)
addEventListener("resize", drawGraph)
void document.fonts?.ready.then(drawGraph)

const BUTTONS = "button[data-diff], button[data-body], button[data-text-diff]"
/** Each button's request while it's out ("busy"), or the error it failed
 * with, by requestKey, so a redraw keeps them */
const requests = new Map<string, string>()
/** A button's data-diff or data-body, or its data-text-diff marked apart
 * from the same PR's Body button */
const requestKey = ({ dataset: d }: HTMLButtonElement) =>
  d.diff ?? d.body ?? `text:${d.textDiff}`

function paintButtons() {
  for (const button of main.querySelectorAll<HTMLButtonElement>(BUTTONS)) {
    const { diff } = button.dataset
    const state = requests.get(requestKey(button))
    button.classList.toggle("busy", state === "busy")
    button.classList.toggle("failed", !!state && state !== "busy")
    button.title =
      state && state !== "busy"
        ? state
        : (button.dataset.title ?? (diff ? "Open in skepsis" : "Open the PR body"))
  }
}

// A diff stat or a PR's Diff button: the server starts skepsis on the diff,
// or shows the one already running. A PR's Body button: the server opens its
// body's doc page. On another device, this tab goes to either.
main.addEventListener("click", async (e) => {
  const button = (e.target as Element).closest<HTMLButtonElement>(BUTTONS)
  if (!button) return
  // In a commit's line, the click shouldn't also open it
  e.preventDefault()
  const { diff, body, textDiff } = button.dataset
  const key = requestKey(button)
  if (!threadUrl || requests.get(key) === "busy") return
  requests.set(key, "busy")
  paintButtons()
  let error = ""
  try {
    await openPage(
      new URL(diff ? "skepsis" : textDiff ? "text-diff" : "pr-body", threadUrl),
      diff
        ? JSON.parse(diff)
        : { tip: body ?? textDiff, toGithub: "toGithub" in button.dataset },
    )
  } catch (e) {
    error = (e as Error).message
  }
  if (error) requests.set(key, error)
  else requests.delete(key)
  paintButtons()
})

// A PR's fold button, whose choice is kept over the default
main.addEventListener("click", (e) => {
  const tip = (e.target as Element).closest<HTMLElement>("button[data-fold]")?.dataset.fold
  const pr = current?.rows.find((r): r is Pr => "n" in r && r.tip === tip)
  if (!tip || !pr) return
  folds[tip] = !isCollapsed(folds[tip], pr, github[tip])
  write(localStorage, foldsKey, folds)
  redraw()
})

// A Push, Land, or Sync button, or a choice of a PR's title and body: the
// server asks the user in a sheet and runs jjack or takes GitHub's if they
// say so. Either writes the stack file or a body file, so the stack redraws
// by itself after.
main.addEventListener("click", async (e) => {
  const button = (e.target as Element).closest<HTMLButtonElement>("button[data-run]")
  const command = button?.dataset.run as Action | undefined
  const overwrite = button?.dataset.overwrite !== undefined
  const key = button?.dataset.for
  if (!command || key === undefined || !threadUrl || running(key)) return
  const message =
    main.querySelector<HTMLInputElement>(`input[data-for="${CSS.escape(key)}"]`)?.value ??
    ""
  runs.set(key, command)
  redraw()
  let result: RunResult | null
  try {
    const res =
      command === "take"
        ? await post("take-github", { tip: key })
        : await post("jjack", {
            command,
            tip: key === ALL ? null : key,
            message: message.trim(),
            overwrite,
          })
    if (res.ok) {
      const { done, output }: { done: boolean; output: string } = await res.json()
      result = done ? { ok: true, text: output } : null
    } else result = { ok: false, text: (await res.text()) || `${res.status}` }
  } catch (e) {
    result = { ok: false, text: String(e) }
  }
  if (result) runs.set(key, result)
  else runs.delete(key)
  redraw()
  void loadRemote()
})

/** Open the Name branch field for the PR with `tip`, disabled until the
 * server's draft comes, then fill it in for the user to change or accept */
async function startNaming(tip: string) {
  const state: Naming = { value: "", drafting: true, busy: false, error: "" }
  naming.set(tip, state)
  redraw()
  let name = ""
  try {
    const res = await post("branch-name", { tip })
    if (res.ok) name = ((await res.json()) as { name: string }).name
  } catch {
    // The field stays empty, for the user to fill in
  }
  state.drafting = false
  state.value = name
  if (naming.get(tip) !== state) return
  redraw()
  const field = main.querySelector<HTMLInputElement>(
    `input[data-for="${CSS.escape(NAME + tip)}"]`,
  )
  field?.focus()
  field?.setSelectionRange(name.length, name.length)
}

/** Have the server create the bookmark in `tip`'s field and make it the
 * PR's tip. Once it has, the field stays busy until the stack comes back
 * with the new tip, whose row has no field. */
async function createBookmark(tip: string) {
  const state = naming.get(tip)
  if (!state || state.busy || !state.value.trim()) return
  state.busy = true
  state.error = ""
  redraw()
  try {
    const res = await post("name-branch", { tip, name: state.value })
    if (res.ok) return void load()
    state.error = (await res.text()) || `${res.status}`
  } catch (e) {
    state.error = String(e)
  }
  state.busy = false
  redraw()
}

// A PR's Name branch button, and its field's buttons
main.addEventListener("click", (e) => {
  const button = (e.target as Element).closest<HTMLButtonElement>("button")
  const { nameBranch, createBookmark: create, cancelName } = button?.dataset ?? {}
  if (nameBranch !== undefined) void startNaming(nameBranch)
  else if (create !== undefined) void createBookmark(create)
  else if (cancelName !== undefined) {
    naming.delete(cancelName)
    redraw()
  }
})

// A message field: what's typed is kept for redraws, and Enter pushes. A
// Name branch field: the same, and Enter creates the bookmark and Escape
// closes it.
main.addEventListener("input", (e) => {
  const input = e.target as HTMLInputElement
  if (input.dataset.message !== undefined) typed.set(input.dataset.message, input.value)
  const key = input.dataset.for
  const state = key?.startsWith(NAME) && naming.get(key.slice(NAME.length))
  if (state) state.value = input.value
})
main.addEventListener("keydown", (e) => {
  const key = e.target instanceof HTMLInputElement ? e.target.dataset.for : undefined
  if (key?.startsWith(NAME)) {
    const tip = key.slice(NAME.length)
    if (e.key === "Enter") void createBookmark(tip)
    else if (e.key === "Escape") {
      naming.delete(tip)
      redraw()
    }
    return
  }
  if (e.key !== "Enter" || key === undefined) return
  main
    .querySelector<HTMLButtonElement>(
      `button[data-run="submit"][data-for="${CSS.escape(key)}"]`,
    )
    ?.click()
})

// A run's log, which the user is done with
main.addEventListener("click", (e) => {
  const key = (e.target as Element).closest<HTMLElement>("button[data-dismiss]")?.dataset
    .dismiss
  if (!key || running(key)) return
  runs.delete(key)
  redraw()
})

// A copy button beside a command in a jjack message
main.addEventListener("click", async (e) => {
  const button = (e.target as Element).closest<HTMLButtonElement>("button[data-copy]")
  const text = button?.dataset.copy
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    button.classList.add("copied")
    button.innerHTML = CHECK_ICON
    button.title = "Copied"
    setTimeout(() => {
      button.classList.remove("copied")
      button.innerHTML = COPY_ICON
      button.title = "Copy command"
    }, 1500)
  } catch {
    button.title = "Couldn't copy"
  }
})

// Named for the shape of Stack, so a tab never draws one from an older ah
const cacheKey = `ah-stack-rows-tip-kind:${location.pathname}`
const cached = read<Stack>(sessionStorage, cacheKey)
let current: Stack | null = cached
let currentError = ""
const redraw = () => draw(current ?? { title: "", notes: [], rows: [] }, currentError)
if (cached) redraw()

async function get<T>(path: string): Promise<T> {
  const res = await fetch(new URL(path, threadUrl!), { cache: "no-store" })
  if (!res.ok) throw new Error(await res.text())
  return (await res.json()) as T
}

/** GitHub's side and jjack's, which nothing here hears change on GitHub,
 * so asked for again now and then while the page is in view. Not jjack's
 * while a run from here is going: halfway through, as after a PR opens but
 * before the stack file has its number, status refuses on the stack. The
 * run asks again when it ends. */
async function loadRemote() {
  const anyRunning = [...runs.keys()].some(running)
  await Promise.all([
    get<GithubPrs>("stack-github").then(
      (prs) => {
        github = prs
        githubError = ""
        write(localStorage, githubKey, github)
      },
      (e: Error) => (githubError = e.message),
    ),
    anyRunning ||
      get<Status>("stack-status").then(
        (s) => {
          status = s
          statusError = ""
        },
        (e: Error) => (statusError = e.message),
      ),
  ])
  redraw()
}

let loading = false
let dirty = false

/** The stack, then GitHub's and jjack's side, which take longer. One load
 * at a time; asks during one make one more. */
async function load() {
  if (loading) {
    dirty = true
    return
  }
  loading = true
  try {
    do {
      dirty = false
      try {
        current = await get<Stack>("stack")
        currentError = ""
        write(sessionStorage, cacheKey, current)
      } catch (e) {
        currentError = (e as Error).message
      }
      redraw()
      await loadRemote()
    } while (dirty)
  } finally {
    loading = false
  }
}

if (threadUrl) {
  void load()
  // The server says when the stack file, a body or the repo's commits change
  document.addEventListener("ah-data", () => void load())
  setInterval(() => {
    if (document.visibilityState === "visible") void loadRemote()
  }, 60_000)
}
