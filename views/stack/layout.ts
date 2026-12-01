// What a stack page (client.ts) does with GitHub's and jjack's side once it
// has them: where a PR goes whose tip is gone because it merged, which PRs
// start collapsed, and how a PR's branch shows. Kept apart from the page's
// drawing so it can be tested without a DOM.

import type { Pr, Shared } from "./data.ts"
import { escapeHtml } from "../escape.ts"
import type { GithubPr, GithubPrs } from "./github.ts"

/** Merged or closed on GitHub */
export const doneOnGithub = (gh: GithubPr | undefined) => !!gh && gh.state !== "OPEN"

/** The stack's rows, with each PR whose tip is gone but which GitHub has
 * merged or closed, like one whose bookmark a fetch deleted after it merged,
 * moved from the top down among the PRs with no commits of their own, which
 * come last, highest first */
export function arrangeRows(rows: (Pr | Shared)[], github: GithubPrs): (Pr | Shared)[] {
  const isPr = (row: Pr | Shared): row is Pr => "n" in row
  const gone = (row: Pr | Shared) =>
    isPr(row) && row.missing && doneOnGithub(github[row.tip])
  const last = (row: Pr | Shared) =>
    gone(row) || (isPr(row) && !row.missing && !row.commits.length)
  const tail = rows.filter(last) as Pr[]
  return [...rows.filter((row) => !last(row)), ...tail.sort((a, b) => b.n - a.n)]
}

/** Whether a PR is drawn collapsed: as the user last left it, else
 * collapsed once it's merged, here or on GitHub */
export const isCollapsed = (
  choice: boolean | undefined,
  pr: Pr,
  gh: GithubPr | undefined,
) => choice ?? (pr.merged || gh?.state === "MERGED")

/** Whether `pr`'s branch would be named for its title, and can still be
 * named for a bookmark instead: it isn't on GitHub, and its tip is a change
 * ID */
export const nameable = (pr: Pr) => pr.pr === null && pr.tipKind === "change"

/** The PR's tip, and its `branch` once jjack has said: an open PR's head, or
 * the one a push would open it from. A bookmark tip goes without, since its
 * branch is the bookmark's name after jjack's prefix. One named for its
 * title is underlined, since the PR keeps it once it's open. */
export function tipAndBranch(pr: Pr, branch: string | undefined): string {
  const fromTitle = nameable(pr)
  const title = fromTitle
    ? "The branch a push opens this PR from, named for its title. The PR keeps it once it's open."
    : "The PR's branch"
  const shown =
    branch && pr.tipKind !== "bookmark"
      ? ` <span class="branch${fromTitle ? " from-title" : ""}" title="${title}">→ ${escapeHtml(branch)}</span>`
      : ""
  return `<span class="mono">${escapeHtml(pr.tip)}${shown}</span>`
}

// Lucide's copy and check, for copyable commands in jjack messages
export const COPY_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`
export const CHECK_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`

/** A backticked span in a jjack message that looks like a shell command */
const COMMAND = /^(?:jjack|jj|gh|git|ah)\s/

/** A jjack message with backticked spans in monospace, and a copy button
 * beside each command */
export function formatMessage(text: string): string {
  return escapeHtml(text).replace(/`([^`\n]+)`/g, (_, body: string) =>
    COMMAND.test(body)
      ? `<span class="cmd"><code>${body}</code><button type="button" class="copy-cmd" data-copy="${body}" title="Copy command" aria-label="Copy command">${COPY_ICON}</button></span>`
      : `<code>${body}</code>`,
  )
}
