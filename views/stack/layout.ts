// What a stack page (client.ts) does with GitHub's and jjack's side once it
// has them: where a PR goes whose tip is gone because it merged, and which
// PRs start collapsed. Kept apart from the page's drawing so it can be
// tested without a DOM.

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
